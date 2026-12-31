import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MicaError } from "@mica/protocol";
import {
	gitChanges,
	gitCommit,
	gitDiscard,
	gitFetch,
	gitFileDiff,
	gitPublish,
	gitPull,
	gitPush,
	gitStage,
	gitUnstage,
} from "./git-changes.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
	const result = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	return result.stdout;
}

async function makeRepository(
	initialBranch = "main",
): Promise<{ root: string; temporaryRoot: string }> {
	const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-git-"));
	const root = join(temporaryRoot, "repository");
	await git(temporaryRoot, ["init", "-b", initialBranch, root]);
	await git(root, ["config", "user.email", "mica-tests@example.com"]);
	await git(root, ["config", "user.name", "Mica Tests"]);
	return { root, temporaryRoot };
}

async function commitFile(
	root: string,
	name: string,
	content: string,
	message: string,
): Promise<void> {
	await writeFile(join(root, name), content);
	await git(root, ["add", name]);
	await git(root, ["commit", "-m", message]);
}

function invalidCode(error: unknown): string | undefined {
	return error instanceof MicaError ? error.code : undefined;
}

describe("git changes", () => {
	test("returns no_repo for a directory outside git", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-git-no-repo-"));
		try {
			expect(await gitChanges(temporaryRoot)).toEqual({ status: "no_repo", cwd: temporaryRoot });
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("uses repository-root paths for a nested session directory", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "outside.txt", "base\n", "initial");
			const nestedCwd = join(root, "nested");
			await mkdir(nestedCwd);
			await writeFile(join(root, "outside.txt"), "base\nchanged\n");

			const listed = await gitChanges(nestedCwd);
			expect(listed).toEqual({
				status: "repo",
				cwd: nestedCwd,
				repoRoot: root,
				branch: "main",
				head: "branch",
				ahead: 0,
				behind: 0,
				changes: [
					{
						path: "outside.txt",
						side: "unstaged",
						kind: "modified",
						insertions: 1,
						deletions: 0,
						countsUnknown: false,
					},
				],
				truncated: false,
			});

			const diff = await gitFileDiff(nestedCwd, "outside.txt", "unstaged");
			expect(diff.path).toBe("outside.txt");
			expect(diff.diff).toContain("+changed");

			const staged = await gitStage(nestedCwd, ["outside.txt"]);
			expect(staged.status).toBe("repo");
			if (staged.status !== "repo") return;
			expect(staged.changes).toEqual([
				{
					path: "outside.txt",
					side: "staged",
					kind: "modified",
					insertions: 1,
					deletions: 0,
					countsUnknown: false,
				},
			]);

			const committed = await gitCommit(nestedCwd, "nested session commit");
			expect(committed.changes).toEqual({
				status: "repo",
				cwd: nestedCwd,
				repoRoot: root,
				branch: "main",
				head: "branch",
				ahead: 0,
				behind: 0,
				changes: [],
				truncated: false,
			});
			expect(await git(root, ["log", "-1", "--format=%s"])).toBe("nested session commit\n");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("lists staged, unstaged and untracked rows with line counts", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "first.txt", "one\n", "initial");
			await writeFile(join(root, "second.txt"), "two\n");
			await git(root, ["add", "second.txt"]);
			await git(root, ["commit", "-m", "second file"]);
			await writeFile(join(root, "first.txt"), "one\nmore\n");
			await git(root, ["add", "first.txt"]);
			await writeFile(join(root, "second.txt"), "two\nchange\n");
			await writeFile(join(root, "new.txt"), "new\n");

			const result = await gitChanges(root);
			expect(result.status).toBe("repo");
			if (result.status !== "repo") return;
			expect(result.changes).toEqual([
				{
					path: "first.txt",
					side: "staged",
					kind: "modified",
					insertions: 1,
					deletions: 0,
					countsUnknown: false,
				},
				{
					path: "new.txt",
					side: "unstaged",
					kind: "untracked",
					insertions: 0,
					deletions: 0,
					countsUnknown: true,
				},
				{
					path: "second.txt",
					side: "unstaged",
					kind: "modified",
					insertions: 1,
					deletions: 0,
					countsUnknown: false,
				},
			]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("emits separate rows when a file changes in the index and worktree", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "both.txt", "base\n", "initial");
			await writeFile(join(root, "both.txt"), "base\nstaged\n");
			await git(root, ["add", "both.txt"]);
			await writeFile(join(root, "both.txt"), "base\nstaged\nworktree\n");

			const result = await gitChanges(root);
			expect(result.status).toBe("repo");
			if (result.status !== "repo") return;
			expect(result.changes).toEqual([
				{
					path: "both.txt",
					side: "staged",
					kind: "modified",
					insertions: 1,
					deletions: 0,
					countsUnknown: false,
				},
				{
					path: "both.txt",
					side: "unstaged",
					kind: "modified",
					insertions: 1,
					deletions: 0,
					countsUnknown: false,
				},
			]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("reports a staged rename with its old path", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "old.txt", "rename me\n", "initial");
			await git(root, ["mv", "old.txt", "new.txt"]);

			const result = await gitChanges(root);
			expect(result.status).toBe("repo");
			if (result.status !== "repo") return;
			expect(result.changes).toEqual([
				{
					path: "new.txt",
					oldPath: "old.txt",
					side: "staged",
					kind: "renamed",
					insertions: 0,
					deletions: 0,
					countsUnknown: false,
				},
			]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("returns the diff for an untracked file", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await writeFile(join(root, "new.txt"), "added line\n");
			const result = await gitFileDiff(root, "new.txt", "unstaged");
			expect(result.binary).toBe(false);
			expect(result.diff).toContain("+added line");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("reports the initial branch as unborn", async () => {
		const { root, temporaryRoot } = await makeRepository("feature");
		try {
			expect(await gitChanges(root)).toEqual({
				status: "repo",
				cwd: root,
				repoRoot: root,
				branch: "feature",
				head: "unborn",
				ahead: 0,
				behind: 0,
				changes: [],
				truncated: false,
			});
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("treats wildcard paths as literal file names", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "tracked.txt", "base\n", "initial");
			await writeFile(join(root, "first.txt"), "first\n");
			await writeFile(join(root, "second.txt"), "second\n");

			try {
				await gitStage(root, ["*"]);
				throw new Error("expected wildcard path to be rejected");
			} catch (error) {
				expect(invalidCode(error)).toBe("invalid_request");
			}

			const result = await gitChanges(root);
			expect(result.status).toBe("repo");
			if (result.status !== "repo") return;
			expect(result.changes.every((change) => change.side === "unstaged")).toBe(true);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("unstages a new file in an unborn repository", async () => {
		const { root, temporaryRoot } = await makeRepository("feature");
		try {
			await writeFile(join(root, "new.txt"), "new\n");
			await gitStage(root, ["new.txt"]);
			await writeFile(join(root, "new.txt"), "new\nchanged\n");

			const result = await gitUnstage(root, ["new.txt"]);

			expect(result.status).toBe("repo");
			if (result.status !== "repo") return;
			expect(result.changes).toEqual([
				{
					path: "new.txt",
					side: "unstaged",
					kind: "untracked",
					insertions: 0,
					deletions: 0,
					countsUnknown: true,
				},
			]);
			expect(await readFile(join(root, "new.txt"), "utf8")).toBe("new\nchanged\n");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("stages and commits changes, then rejects an empty staged set", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "file.txt", "base\n", "initial");
			await writeFile(join(root, "file.txt"), "changed\n");
			const staged = await gitStage(root, ["file.txt"]);
			expect(staged.status).toBe("repo");
			if (staged.status !== "repo") return;
			expect(staged.changes.some((change) => change.side === "staged")).toBe(true);

			const committed = await gitCommit(root, "land the change");
			expect(committed.commit).toMatch(/^[0-9a-f]{40}$/u);
			expect(committed.changes).toEqual({
				status: "repo",
				cwd: root,
				repoRoot: root,
				branch: "main",
				head: "branch",
				ahead: 0,
				behind: 0,
				changes: [],
				truncated: false,
			});
			expect(await git(root, ["log", "-1", "--format=%s"])).toBe("land the change\n");

			try {
				await gitCommit(root, "nothing here");
				throw new Error("expected gitCommit to reject");
			} catch (error) {
				expect(invalidCode(error)).toBe("invalid_state");
			}
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("refuses a staged-only discard and removes untracked files without touching staged work", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			await commitFile(root, "tracked.txt", "base\n", "initial");
			await commitFile(root, "staged-only.txt", "base\n", "second");
			await writeFile(join(root, "tracked.txt"), "staged\n");
			await writeFile(join(root, "staged-only.txt"), "staged\n");
			await git(root, ["add", "tracked.txt", "staged-only.txt"]);

			try {
				await gitDiscard(root, ["staged-only.txt"]);
				throw new Error("expected gitDiscard to reject");
			} catch (error) {
				expect(invalidCode(error)).toBe("invalid_request");
			}

			await writeFile(join(root, "tracked.txt"), "staged\nworktree\n");
			await writeFile(join(root, "untracked.txt"), "remove me\n");
			const after = await gitDiscard(root, ["untracked.txt"]);
			expect(await stat(join(root, "untracked.txt")).catch(() => undefined)).toBeUndefined();
			expect(after.status).toBe("repo");
			if (after.status !== "repo") return;
			expect(after.changes).toEqual([
				{
					path: "staged-only.txt",
					side: "staged",
					kind: "modified",
					insertions: 1,
					deletions: 1,
					countsUnknown: false,
				},
				{
					path: "tracked.txt",
					side: "staged",
					kind: "modified",
					insertions: 1,
					deletions: 1,
					countsUnknown: false,
				},
				{
					path: "tracked.txt",
					side: "unstaged",
					kind: "modified",
					insertions: 1,
					deletions: 0,
					countsUnknown: false,
				},
			]);
			expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("staged\nworktree\n");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("publishes, pushes, fetches and pulls against a bare remote", async () => {
		const { root, temporaryRoot } = await makeRepository();
		try {
			const remote = join(temporaryRoot, "remote.git");
			await git(temporaryRoot, ["init", "--bare", "-b", "main", remote]);
			await git(root, ["remote", "add", "origin", remote]);
			await commitFile(root, "file.txt", "base\n", "initial");

			const before = await gitChanges(root);
			expect(before.status === "repo" && before.upstream).toBeUndefined();
			try {
				await gitPush(root);
				throw new Error("expected gitPush to reject without an upstream");
			} catch (error) {
				expect(invalidCode(error)).toBe("invalid_state");
			}

			const published = await gitPublish(root);
			expect(published.status === "repo" && published.upstream).toBe("origin/main");
			expect(published.status === "repo" && published.ahead).toBe(0);

			await commitFile(root, "second.txt", "two\n", "second");
			expect(await gitChanges(root)).toMatchObject({ ahead: 1, behind: 0 });
			const pushed = await gitPush(root);
			expect(pushed.rejected).toBe(false);
			expect(pushed.changes).toMatchObject({ ahead: 0, behind: 0 });

			// A second clone moves the remote forward, so the first is behind.
			const other = join(temporaryRoot, "other");
			await git(temporaryRoot, ["clone", "--quiet", remote, other]);
			await git(other, ["config", "user.email", "mica-tests@example.com"]);
			await git(other, ["config", "user.name", "Mica Tests"]);
			await commitFile(other, "third.txt", "three\n", "third");
			await git(other, ["push", "--quiet"]);

			expect(await gitFetch(root)).toMatchObject({ ahead: 0, behind: 1 });

			// A local commit on top makes the push non-fast-forward.
			await commitFile(root, "fourth.txt", "four\n", "fourth");
			const rejected = await gitPush(root);
			expect(rejected.rejected).toBe(true);
			expect(rejected.changes).toMatchObject({ ahead: 1, behind: 1 });

			try {
				await gitPull(root);
				throw new Error("expected a diverged pull to reject");
			} catch (error) {
				expect(invalidCode(error)).toBe("invalid_request");
			}

			await git(root, ["reset", "--quiet", "--hard", "HEAD~1"]);
			expect(await gitPull(root)).toMatchObject({ ahead: 0, behind: 0 });
			expect(await readFile(join(root, "third.txt"), "utf8")).toBe("three\n");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});
});
