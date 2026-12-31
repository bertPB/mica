/**
 * Copies one file between two machines of a project. All of it passes through the server, a few
 * chunks at a time, so its size does not matter to the server's memory or to the commands that
 * share a PC's connection.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { PC_COPY_CHUNK_BYTES, type PcOperation, SERVER_MACHINE } from "@mica/protocol";
import type { HostToolRegistration } from "../agent/runner.ts";
import { pathIsInside } from "../sessions/workspace.ts";
import { failure, format, type MachineOf, type PcPlace, resolvePath } from "./tools.ts";

export const COPY_TOOL_NAME = "copy_file";
/** Chunks under way on each side. More would only wait in front of a command's frames. */
const WINDOW = 4;
const PROGRESS_MS = 1_000;
const MB = 1_000_000;

type Source = { size: number; read(offset: number, length: number): Promise<Buffer> };
type Sink = {
	write(offset: number, data: Buffer): Promise<void>;
	/** Compares what was written, and only then gives it its name. */
	finish(sha256: string): Promise<void>;
};
/** What to do with a file or a copy that is open once the copy has ended, well or not. */
type Closing = (() => unknown)[];

/** The PC went away while it gave the copy its name, so either can be true. */
class UnknownOutcome extends Error {}

async function ask(place: PcPlace, operation: PcOperation, signal: AbortSignal) {
	const result = await place.run(operation, signal);
	if (result.status === "ok") return result;
	signal.throwIfAborted();
	const name = place.target.deviceName;
	if (result.status === "error" && result.unknown) {
		if (operation.op === "copy-finish") throw new UnknownOutcome();
		throw new Error(`The connection to ${name} was lost.`);
	}
	const failed = format(result);
	throw new Error(typeof failed === "string" ? failed : failed.output);
}

async function pcSource(place: PcPlace, path: string, signal: AbortSignal): Promise<Source> {
	const ends = async (offset: number, length: number) => {
		const result = await ask(place, { op: "copy-read", path, offset, length }, signal);
		if (result.op !== "copy-read") throw new Error(`${place.target.deviceName} did not answer.`);
		return result;
	};
	const { size, modified } = await ends(0, 1);
	return {
		size,
		read: async (offset, length) => {
			const chunk = await ends(offset, length);
			const data = Buffer.from(chunk.data, "base64");
			if (chunk.size !== size || chunk.modified !== modified || data.length !== length)
				throw new Error(`${path} changed while it was copied.`);
			return data;
		},
	};
}

async function pcSink(
	place: PcPlace,
	path: string,
	size: number,
	signal: AbortSignal,
	closing: Closing,
): Promise<Sink> {
	const copyId = randomUUID();
	let named = false;
	closing.push(() => (named ? undefined : place.dropCopy(copyId)));
	await ask(place, { op: "copy-open", copyId, path, size }, signal);
	return {
		write: async (offset, data) => {
			const operation = {
				op: "copy-write",
				copyId,
				offset,
				data: data.toString("base64"),
			} as const;
			await ask(place, operation, signal);
		},
		finish: async (sha256) => {
			await ask(place, { op: "copy-finish", copyId, sha256 }, signal);
			named = true;
		},
	};
}

/**
 * A path on the server with every link in it followed, when that is inside one of `roots`. What
 * does not exist yet is taken as written.
 */
async function serverPath(cwd: string | undefined, path: string, roots: string[]) {
	const allowed = await Promise.all(roots.map((root) => realpath(root).catch(() => undefined)));
	const refusal = `On the server only files in ${roots.join(", ")} can be copied.`;
	if (!isAbsolute(path) && !cwd) throw new Error(`${refusal} Give the full path.`);
	let existing = resolve(cwd ?? "/", path);
	const missing: string[] = [];
	for (;;) {
		const real = await realpath(existing).catch(() => undefined);
		if (real !== undefined) {
			existing = real;
			break;
		}
		missing.unshift(basename(existing));
		existing = dirname(existing);
	}
	const found = join(existing, ...missing);
	if (!allowed.some((root) => root !== undefined && root !== found && pathIsInside(root, found)))
		throw new Error(refusal);
	return found;
}

async function serverSource(path: string, closing: Closing): Promise<Source> {
	// A pipe would keep the open waiting for whoever writes to it.
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	closing.push(() => file.close());
	const before = await file.stat();
	if (!before.isFile()) throw new Error(`${path} is not a file. Pack a folder into one first.`);
	return {
		size: before.size,
		read: async (offset, length) => {
			const data = Buffer.allocUnsafe(length);
			const read = await fill(file, data, offset);
			const now = await file.stat();
			if (read !== length || now.size !== before.size || now.mtimeMs !== before.mtimeMs)
				throw new Error(`${path} changed while it was copied.`);
			return data;
		},
	};
}

/** Reads until `data` is full or the file ends. */
async function fill(file: FileHandle, data: Buffer, offset: number): Promise<number> {
	let done = 0;
	while (done < data.length) {
		const { bytesRead } = await file.read(data, done, data.length - done, offset + done);
		if (bytesRead === 0) break;
		done += bytesRead;
	}
	return done;
}

async function serverSink(path: string, signal: AbortSignal, closing: Closing): Promise<Sink> {
	const folder = dirname(path);
	await mkdir(folder, { recursive: true });
	const isUsable = async () => {
		const target = await lstat(path).catch(() => undefined);
		if (target && !target.isFile()) throw new Error(`${path} is not a file. Name the file.`);
		if ((await realpath(folder)) !== folder) throw new Error(`${folder} changed.`);
	};
	await isUsable();
	const partial = join(folder, `.${basename(path).slice(0, 100)}.${randomUUID()}.mica-copy`);
	const file = await open(partial, "wx+");
	closing.push(() => file.close());
	let named = false;
	closing.push(() => (named ? undefined : rm(partial, { force: true })));
	return {
		write: async (offset, data) => {
			let done = 0;
			while (done < data.length)
				done += (await file.write(data, done, data.length - done, offset + done)).bytesWritten;
		},
		finish: async (sha256) => {
			await file.sync();
			const hash = new Bun.CryptoHasher("sha256");
			const data = Buffer.allocUnsafe(PC_COPY_CHUNK_BYTES);
			for (let offset = 0; ; ) {
				signal.throwIfAborted();
				const read = await fill(file, data, offset);
				hash.update(data.subarray(0, read));
				offset += read;
				if (read < data.length) break;
			}
			if (hash.digest("hex") !== sha256)
				throw new Error("What arrived is not the same as the original.");
			await isUsable();
			signal.throwIfAborted();
			await rename(partial, path);
			named = true;
		},
	};
}

async function transfer(
	source: Source,
	sink: Sink,
	signal: AbortSignal,
	progress: (copied: number) => void,
): Promise<void> {
	const hash = new Bun.CryptoHasher("sha256");
	const reads: Promise<Buffer>[] = [];
	const writes: Promise<void>[] = [];
	// One that fails while an earlier one is awaited must not count as unhandled.
	const queue = <T>(waiting: Promise<T>[], next: Promise<T>) => {
		next.catch(() => undefined);
		waiting.push(next);
	};
	try {
		let asked = 0;
		let copied = 0;
		while (copied < source.size) {
			signal.throwIfAborted();
			while (reads.length < WINDOW && asked < source.size) {
				const length = Math.min(PC_COPY_CHUNK_BYTES, source.size - asked);
				queue(reads, source.read(asked, length));
				asked += length;
			}
			const data = (await reads[0]) as Buffer;
			reads.shift();
			hash.update(data);
			if (writes.length >= WINDOW) {
				await writes[0];
				writes.shift();
			}
			queue(writes, sink.write(copied, data));
			copied += data.length;
			progress(copied);
		}
		await Promise.all(writes);
	} finally {
		await Promise.allSettled([...reads, ...writes]);
	}
	await sink.finish(hash.digest("hex"));
}

/**
 * `cwd` is the thread's checkout when that is on the server, and `files` are the folders of the
 * project's files, which always are.
 */
export function copyToolFor(options: {
	machineOf: MachineOf;
	cwd?: string;
	files: string[];
}): HostToolRegistration {
	const { machineOf, cwd, files } = options;
	const roots = [...(cwd ? [cwd] : []), ...files];
	const machine = (side: string) => ({
		type: "string",
		description: `The machine to copy ${side}, by its name under Machines.`,
	});
	const path = {
		type: "string",
		minLength: 1,
		description:
			"Path of the file, absolute or relative to this thread's folder on that machine: its working folder at home, its own work folder elsewhere.",
	};
	const end = async (name: unknown, given: unknown, signal: AbortSignal) => {
		if (typeof name !== "string" || typeof given !== "string" || !given.trim())
			throw new Error("Name both machines and both files.");
		if (/[\\/]$/u.test(given)) throw new Error(`${given} is a folder. Name the file in it.`);
		if (name.trim().toLowerCase() === SERVER_MACHINE)
			return { id: SERVER_MACHINE, name: "the server", path: await serverPath(cwd, given, roots) };
		const place = machineOf(name);
		if (!place) throw new Error(`There is no machine called ${name}.`);
		const resolved = resolvePath(await place.prepare(signal), given);
		if (!resolved) throw new Error(`${given} is not a path on ${place.target.deviceName}.`);
		return { id: place.target.deviceId, name: place.target.deviceName, path: resolved, place };
	};
	return {
		name: COPY_TOOL_NAME,
		label: "Copy file",
		description: `Copy one file from one of the project's machines to another, such as a finished build. The copy is compared with the original before it gets its name, and replaces a file that is there. Pack a folder into one file first. On the server it reaches only ${roots.join(", ")}.`,
		parameters: {
			type: "object",
			properties: {
				fromMachine: machine("from"),
				from: path,
				toMachine: machine("to"),
				to: path,
			},
			required: ["fromMachine", "from", "toMachine", "to"],
			additionalProperties: false,
		},
		execute: async (params, signal, _context, update) => {
			const given = params as Record<string, unknown>;
			const closing: Closing = [];
			try {
				const from = await end(given.fromMachine, given.from, signal);
				const to = await end(given.toMachine, given.to, signal);
				if (from.id === to.id)
					return failure(`Both files are on ${from.name}. Copy it there with a command.`);
				const source = from.place
					? await pcSource(from.place, from.path, signal)
					: await serverSource(from.path, closing);
				const sink = to.place
					? await pcSink(to.place, to.path, source.size, signal, closing)
					: await serverSink(to.path, signal, closing);
				const total = (source.size / MB).toFixed(1);
				let shown = Date.now();
				await transfer(source, sink, signal, (copied) => {
					if (Date.now() - shown < PROGRESS_MS) return;
					shown = Date.now();
					update?.(`${(copied / MB).toFixed(1)} of ${total} MB`);
				});
				return `Copied ${total} MB to ${to.path} on ${to.name}. The content is the same.`;
			} catch (error) {
				if (error instanceof UnknownOutcome)
					return failure(
						"The connection was lost at the very end, so the file may or may not be there. If it is, it is complete. Copy it again to be sure.",
					);
				return failure(
					`Not copied, and nothing was changed there. ${error instanceof Error ? error.message : error}`,
				);
			} finally {
				for (const close of closing) await Promise.resolve(close()).catch(() => undefined);
			}
		},
	};
}
