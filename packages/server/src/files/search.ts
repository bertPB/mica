import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { SearchFilesResult } from "@mica/protocol";
import { GitCommandError, requireDirectory, runGit } from "../sessions/git-exec.ts";
import { resolveReadable } from "./roots.ts";

const cache = new Map<string, { expires: number; paths: string[] }>();

/**
 * Outside a repository there is no ignore list, so hidden directories (caches, tool
 * state) are skipped, and the walk goes breadth-first so one deep tree cannot spend
 * the whole cap before the folder's own files are reached.
 */
async function walk(cwd: string): Promise<string[]> {
	const paths: string[] = [];
	const queue = [""];
	for (let next = 0; next < queue.length && paths.length < 20000; next++) {
		const prefix = queue[next] as string;
		const entries = await readdir(join(cwd, prefix), { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isFile()) paths.push(path);
			else if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules")
				queue.push(path);
		}
	}
	return paths;
}

/** The files git knows below `cwd`, or undefined when git does not take it for a repository. */
async function repositoryFiles(cwd: string): Promise<string[] | undefined> {
	try {
		const args = ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
		return (await runGit(cwd, args, undefined, { browsing: true })).split("\0").filter(Boolean);
	} catch (error) {
		if (error instanceof GitCommandError && error.exitCode === 128) return undefined;
		throw error;
	}
}

/**
 * How well `query` matches `value` as an in-order subsequence, or -1 when it does not.
 * Letters at the start of a word and letters that run on from the previous match score,
 * so "sescomp" ranks SessionComposer above spike-snapcompact.
 */
function score(value: string, query: string): number {
	let index = 0;
	let total = 0;
	let previous = -2;
	for (let at = 0; at < value.length && index < query.length; at++) {
		const character = value[at] as string;
		if (character.toLowerCase() !== query[index]) continue;
		const before = value[at - 1];
		if (
			before === undefined ||
			"/-_. ".includes(before) ||
			(before === before.toLowerCase() && character !== character.toLowerCase())
		)
			total += 3;
		if (at === previous + 1) total += 2;
		previous = at;
		index++;
	}
	return index === query.length ? total : -1;
}

export async function searchFiles(
	cwd: string,
	query: string,
	limit = 50,
): Promise<SearchFilesResult> {
	const path = await requireDirectory(await resolveReadable(cwd));
	let cached = cache.get(path);
	if (!cached || cached.expires < Date.now()) {
		const paths = (await repositoryFiles(path)) ?? (await walk(path));
		cached = { paths: [...new Set(paths)], expires: Date.now() + 3000 };
		cache.set(path, cached);
	}
	const needle = query.toLowerCase();
	return {
		paths: cached.paths
			.map((file) => ({ file, name: score(basename(file), needle), whole: score(file, needle) }))
			.filter((entry) => entry.whole >= 0)
			.sort(
				(a, b) =>
					b.name - a.name ||
					b.whole - a.whole ||
					a.file.length - b.file.length ||
					a.file.localeCompare(b.file),
			)
			.map((entry) => entry.file)
			.slice(0, limit),
	};
}
