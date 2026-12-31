/**
 * One level of a directory the session can reach.
 *
 * One level, never recursive: the tree loads lazily as folders open, which is what
 * keeps a large repo from being walked before anything appears on screen.
 */

import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type FileListing, MicaError } from "@mica/protocol";
import { GitCommandError, runGit } from "../sessions/git-exec.ts";
import { resolveReadable } from "./roots.ts";

/**
 * Never listed.
 *
 * `.git` is a database, not a place anyone browses, and expanding it is thousands of
 * entries of noise. Everything else stays visible — including gitignored files, because
 * an agent writing to a gitignored path is exactly the thing worth catching.
 */
const HIDDEN = new Set([".git"]);

export async function listDirectory(requested: string): Promise<FileListing> {
	const path = await resolveReadable(requested);

	const info = await stat(path);
	if (!info.isDirectory()) {
		throw new MicaError("invalid_request", `not a directory: ${requested}`);
	}

	let raw: Dirent[];
	try {
		raw = await readdir(path, { withFileTypes: true });
	} catch (error) {
		throw new MicaError("internal", `could not read ${requested}`, { cause: error });
	}

	const entries: FileListing["entries"] = [];
	let skipped = 0;

	for (const entry of raw) {
		if (HIDDEN.has(entry.name)) continue;
		const child = join(path, entry.name);
		try {
			// stat rather than the Dirent's own kind, so a symlink is reported as what
			// it points at — which is what opening it will actually give you.
			const childInfo = await stat(child);
			entries.push({
				name: entry.name,
				path: child,
				/*
				 * Three kinds, not two.
				 *
				 * "not a directory" is not the same as "a file": a socket, pipe or device
				 * node stats happily and then fails to open with ENXIO. `/tmp` is full of
				 * them, so calling them files put an unreadable row in the tree that
				 * answered a click with a errno.
				 */
				kind: childInfo.isDirectory() ? "directory" : childInfo.isFile() ? "file" : "other",
				size: childInfo.size,
				modifiedAt: childInfo.mtimeMs,
			});
		} catch {
			// A broken symlink, a race, a permission wall. One entry is not the listing.
			skipped += 1;
		}
	}

	if (entries.length) {
		let output = "";
		try {
			output = await runGit(
				path,
				["check-ignore", "--stdin", "-z"],
				`${entries.map((entry) => entry.name).join("\0")}\0`,
				{ browsing: true },
			);
		} catch (error) {
			// Exit 1 means nothing is ignored. Outside a repository, or anywhere git refuses,
			// the listing still stands, just without the hint.
			if (error instanceof GitCommandError && error.exitCode === 1) output = error.stdout;
		}
		if (output) {
			const ignored = new Set(output.split("\0"));
			for (const entry of entries) entry.ignored = ignored.has(entry.name);
		}
	}

	// Directories first, then by name. Reading a tree is easier when the branches are
	// together, and it is the order every file browser uses.
	entries.sort((a, b) => {
		if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
		return a.name.localeCompare(b.name);
	});

	const parent = dirname(path);
	return {
		path,
		// Absent only at the top of the filesystem, which has no parent path.
		...(parent !== path ? { parent } : {}),
		entries,
		skipped,
	};
}
