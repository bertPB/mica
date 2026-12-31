/**
 * Walking a project the way git sees it.
 *
 * Both `grep` and `glob` need the same thing: every file under a root, without the
 * dependencies and build output that git already knows to skip. The rules and the
 * walk live here so the two tools cannot drift apart on which files exist.
 */
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import ignore, { type Ignore } from "ignore";

/** Directories visited before a walk gives up, so a huge tree cannot hang a turn. */
export const MAX_DIRECTORIES = 20_000;

/**
 * The gitignore rules in force at a point in the tree.
 *
 * Rules are relative to the directory holding the file that declared them, so each
 * one is kept with its own base and tested against a path relative to that base.
 * That is what git does, and it is why a nested `.gitignore` can exempt a file its
 * parent excluded.
 */
type IgnoreGate = { base: string; rules: Ignore };

async function gateFor(directory: string, inherited: IgnoreGate[]): Promise<IgnoreGate[]> {
	try {
		const text = await Bun.file(join(directory, ".gitignore")).text();
		return [...inherited, { base: directory, rules: ignore().add(text) }];
	} catch {
		return inherited;
	}
}

function isIgnored(gates: IgnoreGate[], path: string, isDirectory: boolean): boolean {
	for (const gate of gates) {
		const rel = relative(gate.base, path);
		if (rel.length === 0 || rel.startsWith("..")) continue;
		// A directory has to be offered with a trailing slash or `build/` will not match.
		if (gate.rules.ignores(isDirectory ? `${rel}/` : rel)) return true;
	}
	return false;
}

export type WalkOptions = {
	respectGitignore: boolean;
	/** Shared across roots, so one budget covers the whole request. */
	budget: { directories: number };
	/** Called for every file found. The directory budget is what bounds the walk. */
	onFile: (path: string) => Promise<void> | void;
	/**
	 * Called for every directory found, before it is descended into.
	 *
	 * `glob` needs this: a pattern can name a directory, and a walk that only ever
	 * reported files could not match one however long it ran.
	 */
	onDirectory?: (path: string) => Promise<void> | void;
};

/**
 * Walk one root, in a stable order.
 *
 * Directories are read breadth-first by name, so two runs of the same request
 * answer the same way. Without that, paging with `skip` would be meaningless.
 */
export async function walkTree(root: string, options: WalkOptions): Promise<void> {
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(root);
	} catch {
		return;
	}

	if (info.isFile()) {
		await options.onFile(root);
		return;
	}
	if (!info.isDirectory()) return;

	const queue: { directory: string; gates: IgnoreGate[] }[] = [
		{ directory: root, gates: options.respectGitignore ? await gateFor(root, []) : [] },
	];
	while (queue.length > 0) {
		const current = queue.shift();
		if (current === undefined) break;
		if (options.budget.directories <= 0) return;
		options.budget.directories -= 1;

		let entries: Dirent[];
		try {
			entries = (await readdir(current.directory, { withFileTypes: true })) as Dirent[];
		} catch {
			continue;
		}
		entries.sort((left, right) => left.name.localeCompare(right.name));

		for (const entry of entries) {
			// `.git` is never interesting and is enormous. It is skipped whatever the rules say.
			if (entry.name === ".git") continue;
			const path = join(current.directory, entry.name);
			const directory = entry.isDirectory();
			if (options.respectGitignore && isIgnored(current.gates, path, directory)) continue;
			if (directory) {
				await options.onDirectory?.(path);
				queue.push({
					directory: path,
					gates: options.respectGitignore ? await gateFor(path, current.gates) : [],
				});
				continue;
			}
			if (!entry.isFile()) continue;
			await options.onFile(path);
		}
	}
}

/** Split a `path` argument, which may name several roots at once. */
export function rootsFrom(pathArgument: string | undefined, cwd: string): string[] {
	if (pathArgument === undefined || pathArgument.trim().length === 0) return [cwd];
	return pathArgument
		.split(";")
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.map((part) => resolve(cwd, part));
}
