/**
 * Capturing what a directory looked like, so a turn can be undone.
 *
 * A turn can change a file through our `edit` and `write`, through `bash`, through a
 * helper agent that never sees our tools, through an MCP server, or through a
 * terminal somebody typed in. Recording what our own tools did would therefore miss
 * most of it. The filesystem is the only place that knows everything, so that is
 * what is captured.
 *
 * Git does this already and does it well. Writing a tree from a throwaway index
 * records the whole working directory as a normal git tree, without touching the
 * real index, the stash, the branch, or anything you can see. Unchanged files cost
 * nothing because their blobs already exist. On this repository a capture takes
 * about 160 ms.
 *
 * What it does not cover, and neither does anything else here: a directory that is
 * not a git repository, and files git is told to ignore. Both are deliberate. An
 * undo that silently covered a quarter of a turn would be worse than no undo.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { repositoryRoot, runGit } from "./git-exec.ts";

const execFileAsync = promisify(execFile);

/** Enough for a large tree listing; a capture returns only a hash. */
const MAX_BUFFER = 64 * 1024 * 1024;

/*
 * Untracked files above this are left out of a capture. A 6.4 GB core dump beside a
 * repository made every prompt wait 65 s while git hashed it; an undo that cannot
 * bring back a stray giant file is the lesser loss.
 */
// ponytail: fixed cap; make it a setting if someone needs large untracked files undoable.
export const MAX_CAPTURED_UNTRACKED_BYTES = 50 * 1024 * 1024;

export type WorktreeChangeStatus = "added" | "modified" | "deleted";
export type WorktreeChange = { path: string; status: WorktreeChangeStatus };

/**
 * Run git with an index of our own.
 *
 * The index file has to live outside the working directory. Kept inside, `add -A`
 * captures the index file itself, which shows up as a change on the next comparison.
 */
function gitWithIndex(
	cwd: string,
	indexPath: string,
	args: string[],
	input?: string,
): Promise<string> {
	return runGit(cwd, args, input, {
		maxBuffer: MAX_BUFFER,
		env: { ...process.env, GIT_INDEX_FILE: indexPath },
	});
}

/*
 * Start from the real index: its stat cache is what lets git skip rehashing every
 * unchanged tracked file. A missing index (a fresh repository) just starts empty.
 */
async function seedIndex(cwd: string, indexPath: string): Promise<void> {
	const { stdout } = await execFileAsync(
		"git",
		["-C", cwd, "rev-parse", "--path-format=absolute", "--git-path", "index"],
		{ encoding: "utf8" },
	);
	await copyFile(stdout.trim(), indexPath).catch(() => undefined);
}

async function capturableUntracked(cwd: string, indexPath: string): Promise<string[]> {
	const listed = await gitWithIndex(cwd, indexPath, [
		"ls-files",
		"-z",
		"--others",
		"--exclude-standard",
	]);
	const paths = listed.split("\0").filter((path) => path.length > 0);
	const sizes = await Promise.all(
		paths.map((path) =>
			lstat(join(cwd, path)).then(
				(info) => info.size,
				() => 0,
			),
		),
	);
	return paths.filter((_, index) => (sizes[index] ?? 0) <= MAX_CAPTURED_UNTRACKED_BYTES);
}

function scratchIndexPath(): string {
	return join(tmpdir(), `mica-capture-${randomUUID()}`);
}

/**
 * Record the working directory as it stands.
 *
 * Answers `undefined` when this is not a git repository, which is the one case an
 * undo cannot be offered for.
 */
export async function captureWorktree(cwd: string): Promise<string | undefined> {
	const root = await repositoryRoot(cwd);
	if (root === null) return undefined;
	const indexPath = scratchIndexPath();
	try {
		await seedIndex(root, indexPath);
		await gitWithIndex(root, indexPath, ["add", "-u"]);
		const untracked = await capturableUntracked(root, indexPath);
		if (untracked.length > 0) {
			await gitWithIndex(
				root,
				indexPath,
				["add", "--pathspec-from-file=-", "--pathspec-file-nul"],
				`${untracked.join("\0")}\0`,
			);
		}
		return (await gitWithIndex(root, indexPath, ["write-tree"])).trim();
	} catch {
		return undefined;
	} finally {
		await rm(indexPath, { force: true });
	}
}

function parseNameStatus(output: string): WorktreeChange[] {
	const changes: WorktreeChange[] = [];
	for (const line of output.split("\n")) {
		if (line.trim().length === 0) continue;
		const [letter, ...rest] = line.split("\t");
		const path = rest.join("\t");
		if (path.length === 0 || letter === undefined) continue;
		/*
		 * Read against the capture: `A` is a file that exists now and did not then, so
		 * undoing it means deleting it. `D` is the other way about.
		 */
		if (letter.startsWith("A")) changes.push({ path, status: "added" });
		else if (letter.startsWith("D")) changes.push({ path, status: "deleted" });
		else changes.push({ path, status: "modified" });
	}
	return changes;
}

/** What has changed in the working directory since a capture. */
export async function changesSince(cwd: string, capture: string): Promise<WorktreeChange[]> {
	const now = await captureWorktree(cwd);
	if (now === undefined || now === capture) return [];
	const indexPath = scratchIndexPath();
	try {
		// Renames are reported as a delete and an add, which is what a restore needs.
		const output = await gitWithIndex(cwd, indexPath, [
			"diff",
			"--name-status",
			"--no-renames",
			capture,
			now,
		]);
		return parseNameStatus(output);
	} catch {
		return [];
	} finally {
		await rm(indexPath, { force: true });
	}
}

/** Read one file out of a capture. */
async function blobAt(cwd: string, capture: string, path: string): Promise<Buffer> {
	const result = await execFileAsync("git", ["-C", cwd, "cat-file", "blob", `${capture}:${path}`], {
		encoding: "buffer",
		maxBuffer: MAX_BUFFER,
	});
	return result.stdout;
}

/**
 * Put the working directory back to a capture.
 *
 * Only the files that differ are touched, so a restore is proportional to what the
 * turn changed rather than to the size of the project. Returns what it did, which is
 * what the caller reports.
 */
export async function restoreWorktree(
	cwd: string,
	capture: string,
	only?: readonly string[],
): Promise<WorktreeChange[]> {
	const wanted = only === undefined ? undefined : new Set(only);
	const changes = (await changesSince(cwd, capture)).filter(
		(change) => wanted === undefined || wanted.has(change.path),
	);

	for (const change of changes) {
		const full = join(cwd, change.path);
		if (change.status === "added") {
			await rm(full, { force: true });
			continue;
		}
		// A file can come back into a directory the turn removed.
		await mkdir(dirname(full), { recursive: true });
		await writeFile(full, await blobAt(cwd, capture, change.path));
	}
	return changes;
}
