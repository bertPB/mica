import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { HostToolResult } from "../agent/runner.ts";
import { looksBinary } from "./read.ts";

export type OperationPreview = {
	status: "available" | "truncated" | "unavailable";
	diff?: string;
	reason?: string;
};

export type PreparedOperation = {
	preview: OperationPreview;
	version: unknown;
	commit: () => Promise<HostToolResult>;
};

const MAX_FILE_BYTES = 1_000_000;
const locks = new Map<string, Promise<void>>();

async function existingAncestor(
	path: string,
): Promise<{ path: string; resolved: string; dev: number; ino: number }> {
	let ancestor = resolve(path);
	for (;;) {
		try {
			const info = await stat(ancestor);
			return { path: ancestor, resolved: await realpath(ancestor), dev: info.dev, ino: info.ino };
		} catch (error) {
			if ((error as { code?: string }).code !== "ENOENT") throw error;
			ancestor = dirname(ancestor);
		}
	}
}

async function resolvedPath(path: string): Promise<string> {
	const ancestor = await existingAncestor(path);
	return resolve(ancestor.resolved, resolve(path).slice(ancestor.path.length).replace(/^\//, ""));
}

async function openRegular(path: string, maxBytes: number) {
	const info = await stat(path);
	if (info.isDirectory()) throw new Error(`${path} is a directory. Preview unavailable.`);
	if (!info.isFile()) throw new Error(`${path} is not a regular file. Preview unavailable.`);
	if (info.size > maxBytes) throw new Error(`${path} is too large to preview safely.`);
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	const opened = await file.stat();
	if (!opened.isFile() || opened.size > maxBytes) {
		await file.close();
		throw new Error(`${path} is not a regular bounded file. Preview unavailable.`);
	}
	return file;
}

export async function fileVersion(path: string): Promise<string> {
	try {
		const file = await openRegular(path, Infinity);
		try {
			const entry = await lstat(path);
			const hash = createHash("sha256");
			for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
			const target = await file.stat();
			return JSON.stringify([
				await realpath(path),
				entry.ino,
				entry.mtimeMs,
				target.dev,
				target.ino,
				target.mtimeMs,
				target.ctimeMs,
				target.size,
				target.mode,
				hash.digest("hex"),
			]);
		} finally {
			await file.close();
		}
	} catch (error) {
		if ((error as { code?: string }).code !== "ENOENT") throw error;
		const ancestor = await existingAncestor(dirname(path));
		return JSON.stringify({ absent: true, target: await resolvedPath(path), ancestor });
	}
}

export async function fileText(
	path: string,
	textOnly = false,
	maxBytes = MAX_FILE_BYTES,
): Promise<string | undefined> {
	try {
		const file = await openRegular(path, maxBytes);
		try {
			const chunks: Buffer[] = [];
			let bytes = 0;
			for await (const chunk of file.createReadStream({ autoClose: false })) {
				bytes += chunk.length;
				if (bytes > maxBytes) throw new Error(`${path} grew too large to preview safely.`);
				chunks.push(chunk);
			}
			const buffer = Buffer.concat(chunks);
			if (textOnly && looksBinary(buffer)) throw new Error("Cannot edit a binary file.");
			return buffer.toString("utf8");
		} finally {
			await file.close();
		}
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function withPathLocks<T>(paths: string[], operation: () => Promise<T>): Promise<T> {
	const keys = [...new Set(await Promise.all(paths.map(resolvedPath)))].sort();
	const releases: Array<() => void> = [];
	try {
		for (const key of keys) {
			const previous = locks.get(key) ?? Promise.resolve();
			const held = Promise.withResolvers<void>();
			locks.set(key, held.promise);
			await previous;
			releases.push(() => {
				held.resolve();
				if (locks.get(key) === held.promise) locks.delete(key);
			});
		}
		return await operation();
	} finally {
		for (const release of releases.reverse()) release();
	}
}

export async function assertFileVersion(path: string, expected: string): Promise<void> {
	if ((await fileVersion(path)) !== expected)
		throw new Error(
			`${path} changed while approval was pending. Submit a fresh operation for a new preview.`,
		);
}

export async function commitFile(
	path: string,
	content: string,
	expected: string,
	create: boolean,
): Promise<void> {
	await assertFileVersion(path, expected);
	const target = await resolvedPath(path);
	await mkdir(dirname(target), { recursive: true });
	if ((await resolvedPath(path)) !== target)
		throw new Error(`${path} changed parent. Submit a fresh operation.`);
	if (create) {
		const approved = JSON.parse(expected) as {
			ancestor: { path: string; resolved: string; dev: number; ino: number };
		};
		const ancestor = await existingAncestor(approved.ancestor.path);
		if (JSON.stringify(ancestor) !== JSON.stringify(approved.ancestor))
			throw new Error(`${path} changed parent. Submit a fresh operation.`);
		await writeFile(target, content, { encoding: "utf8", flag: "wx" });
		return;
	}
	const temporary = join(dirname(target), `.${basename(target)}.mica-${randomUUID()}`);
	try {
		await writeFile(temporary, content, {
			encoding: "utf8",
			flag: "wx",
			mode: (await stat(target)).mode,
		});
		await assertFileVersion(path, expected);
		await rename(temporary, target);
	} finally {
		await rm(temporary, { force: true });
	}
}

export function operationPreview(
	before: string,
	after: string,
	diff: () => string,
): OperationPreview {
	if (before.includes("\0") || after.includes("\0"))
		return { status: "unavailable", reason: "Binary content cannot be previewed." };
	if (
		before.length + after.length > MAX_FILE_BYTES ||
		before.split("\n").length * after.split("\n").length > MAX_FILE_BYTES
	)
		return { status: "unavailable", reason: "Input is too large to preview." };
	const text = diff();
	return text.length > 32_000
		? {
				status: "truncated",
				diff: text.slice(0, 32_000),
				reason: "Diff truncated at 32,000 characters.",
			}
		: { status: "available", diff: text };
}

export function failedPreparation(result: HostToolResult): PreparedOperation {
	return {
		preview: { status: "unavailable", reason: typeof result === "string" ? result : result.output },
		version: null,
		commit: async () => result,
	};
}
