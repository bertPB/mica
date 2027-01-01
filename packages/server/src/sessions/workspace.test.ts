import { describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { type DispatchContext, dispatch } from "../dispatch.ts";
import { SessionStore } from "./store.ts";
import {
	checkoutPullRequest,
	createWorktree,
	deleteBranch,
	deleteWorktree,
	listWorkspace,
	moveMainCheckout,
	prepareBranchWorkspace,
	removeOwnedWorktreeIfSafe,
	validateWorktreeTarget,
} from "./workspace.ts";

const execFileAsync = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" });
	return stdout;
}

async function createRepository(temporaryRoot: string): Promise<string> {
	const repository = join(temporaryRoot, "repository");
	await mkdir(repository, { recursive: true });
	await git(repository, ["init", "-b", "main"]);
	await git(repository, ["config", "user.email", "mica-tests@example.com"]);
	await git(repository, ["config", "core.hooksPath", "/dev/null"]);
	await git(repository, ["config", "user.name", "Mica Tests"]);
	await writeFile(join(repository, "README.md"), "workspace regression\n");
	await git(repository, ["add", "README.md"]);
	await git(repository, ["commit", "-m", "initial commit"]);
	return repository;
}

async function pathExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

test("switches a persisted session without moving the transcript and recovers when a checkout disappears", async () => {
	const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-active-workspace-"));
	const sessionsRoot = join(temporaryRoot, "sessions");
	const store = new SessionStore({ sessionsRoot, readInWorker: true });
	try {
		const repository = await createRepository(temporaryRoot);
		const { cwd: original } = await createWorktree(repository, undefined, "original");
		const active = join(temporaryRoot, "active checkout");
		await git(repository, ["worktree", "add", "-b", "active", active]);
		await mkdir(join(active, "nested"));
		await expect(validateWorktreeTarget(original, join(active, "nested"))).rejects.toThrow();
		const unrelated = join(temporaryRoot, "unrelated");
		await mkdir(unrelated);
		await git(unrelated, ["init", "-b", "main"]);
		await expect(validateWorktreeTarget(original, unrelated)).rejects.toThrow();

		const project = join(sessionsRoot, "project");
		await mkdir(project, { recursive: true });
		const path = join(project, "session.jsonl");
		const transcript = `${JSON.stringify({ type: "session", id: "session", cwd: original, timestamp: "2026-01-01T00:00:00Z" })}\n`;
		await writeFile(path, transcript);
		await store.rememberActiveWorkspace(path, original, true);
		expect(await store.readOwnedWorkspace(path)).toMatchObject({ cwd: original, owned: true });
		const second = join(project, "second.jsonl");
		await store.rememberActiveWorkspace(second, original, true);
		expect(await store.readOwnedWorkspace(second)).toBeUndefined();
		const external = join(project, "external.jsonl");
		await store.rememberActiveWorkspace(external, active, true);
		expect(await store.readOwnedWorkspace(external)).toBeUndefined();
		await store.setActiveCwd(path, await validateWorktreeTarget(original, active));
		expect(await store.readOwnedWorkspace(path)).toBeUndefined();
		await git(repository, ["worktree", "remove", original]);
		expect((await store.list({ cwd: active })).sessions[0]).toMatchObject({
			cwd: active,
			path,
			workspaceOriginCwd: original,
		});
		expect(await readFile(path, "utf8")).toBe(transcript);

		await git(repository, ["worktree", "add", original, "original"]);
		await git(repository, ["worktree", "remove", active]);
		await rename(unrelated, active);
		const missing = (await store.list()).sessions[0];
		if (!missing) throw new Error("session disappeared with its checkout");
		await expect(store.validateActiveCwd(missing, active)).rejects.toThrow();
		await expect(store.validateActiveCwd(missing, original)).resolves.toMatchObject({
			cwd: original,
		});
		expect(missing).toMatchObject({
			cwd: active,
			repoRoot: repository,
			path,
		});
	} finally {
		store.close();
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});

test("prepares explicit branches and recovers a remembered session from a deleted subdirectory", async () => {
	const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-prepare-workspace-"));
	const sessionsRoot = join(temporaryRoot, "sessions");
	const store = new SessionStore({ sessionsRoot, readInWorker: true });
	try {
		const repository = await createRepository(temporaryRoot);
		const original = join(repository, ".worktrees", "original");
		const cwd = join(original, "nested");
		await git(repository, ["worktree", "add", "-b", "original", original]);
		await mkdir(cwd);
		const project = join(sessionsRoot, "project");
		await mkdir(project, { recursive: true });
		const path = join(project, "session.jsonl");
		const transcript = `${JSON.stringify({ type: "session", id: "session", cwd, timestamp: "2026-01-01T00:00:00Z" })}\n`;
		await writeFile(path, transcript);
		await store.rememberActiveWorkspace(path, cwd);
		const session = await store.findByPath(path);
		if (!session) throw new Error("session was not listed");
		expect(session).toMatchObject({ cwd, path, repoRoot: repository });
		await expect(store.validateWorkspaceAttachment(session, cwd)).resolves.toMatchObject({ cwd });
		await expect(store.validateActiveCwd(session, cwd)).rejects.toThrow();

		// The disk got another device number when the computer started again.
		const record = join(path.replace(/\.jsonl$/u, ""), "active-workspace.json");
		const remembered = JSON.parse(await readFile(record, "utf8"));
		remembered.repositoryId = remembered.repositoryId.replace(/^\d+/u, "1");
		await writeFile(record, JSON.stringify(remembered));
		await expect(store.validateWorkspaceAttachment(session, cwd)).resolves.toMatchObject({ cwd });

		await git(repository, ["worktree", "remove", original]);
		await mkdir(cwd, { recursive: true });
		await git(original, ["init", "-b", "unrelated"]);
		await expect(store.validateWorkspaceAttachment(session, cwd)).rejects.toThrow();
		await expect(store.prepareActiveCwd(session, "main")).resolves.toMatchObject({
			cwd: repository,
		});
		await expect(store.prepareActiveCwd(session, "missing")).resolves.toMatchObject({
			owned: true,
		});
		await expect(store.prepareActiveCwd(session, "original")).resolves.toMatchObject({
			cwd: `${original}-2`,
		});

		await git(repository, ["branch", "existing"]);
		const existing = await store.prepareActiveCwd(session, "existing");
		expect(await git(existing.cwd, ["branch", "--show-current"])).toBe("existing\n");
		await git(repository, ["tag", "main"]);
		await git(repository, ["commit", "--allow-empty", "-m", "advance local main"]);
		const prepared = await store.prepareActiveCwd(session, "feature", "main");
		expect(await git(prepared.cwd, ["rev-parse", "HEAD"])).toBe(
			await git(repository, ["rev-parse", "refs/heads/main"]),
		);
		await expect(store.prepareActiveCwd(session, "feature", "main")).resolves.toMatchObject({
			cwd: prepared.cwd,
		});
		await store.setActiveCwd(path, prepared);
		expect(await store.readOwnedWorkspace(path)).toMatchObject(prepared);
		await store.rememberActiveWorkspace(path, repository);
		expect(await store.findByPath(path)).toMatchObject({ cwd: prepared.cwd, path });
		expect(await readFile(path, "utf8")).toBe(transcript);

		await rename(repository, join(temporaryRoot, "moved"));
		await createRepository(temporaryRoot);
		await expect(store.prepareActiveCwd(session, "unexpected", "main")).rejects.toThrow(
			"repository has changed",
		);
		expect(await git(repository, ["branch", "--list", "unexpected"])).toBe("");
	} finally {
		store.close();
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});

describe("listing git workspaces", () => {
	test("omits a missing registered checkout but keeps its local branch", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-"));
		const repository = join(temporaryRoot, "repository");
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await createRepository(temporaryRoot);
			await git(repository, ["branch", "stale"]);
			await git(repository, ["worktree", "add", linkedCheckout, "stale"]);
			await rm(linkedCheckout, { recursive: true, force: true });

			const countedPaths: string[] = [];
			const listing = await listWorkspace(repository, async (cwd) => {
				countedPaths.push(cwd);
				return 0;
			});

			expect(listing.status).toBe("repo");
			if (listing.status !== "repo") return;

			expect(listing.worktrees).toHaveLength(1);
			expect(listing.worktrees[0]?.branch).toBe("main");
			expect(countedPaths).toEqual([repository]);

			expect(listing.branches).toEqual([
				{
					name: "main",
					isDefault: true,
					isCurrent: true,
					dirty: false,
					dirtyCount: 0,
					sessionCount: 0,
					lastCommitAt:
						Number((await git(repository, ["show", "-s", "--format=%ct", "main"])).trim()) * 1000,
					merged: false,
					worktreePath: repository,
				},
				{
					name: "stale",
					isDefault: false,
					isCurrent: false,
					dirty: false,
					dirtyCount: 0,
					sessionCount: 0,
					lastCommitAt:
						Number((await git(repository, ["show", "-s", "--format=%ct", "stale"])).trim()) * 1000,
					merged: true,
				},
			]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("lists checkouts without reading any checkout or session", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-checkouts-"));
		const repository = await createRepository(temporaryRoot);
		const linkedCheckout = join(repository, ".worktrees", "feature");

		try {
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);
			await git(repository, ["branch", "idle"]);
			// Git refuses to report the status of a checkout with a broken index.
			await writeFile(join(repository, ".git", "worktrees", "feature", "index"), "broken");
			await expect(listWorkspace(repository, async () => 0)).rejects.toThrow("index");

			const context = {
				store: {
					list: () => {
						throw new Error("sessions were read");
					},
				},
			} as unknown as DispatchContext;
			const listing = await dispatch(
				{ command: "listWorkspace", cwd: repository, checkoutsOnly: true },
				context,
			);
			expect(listing).toEqual({
				status: "repo",
				cwd: repository,
				repoRoot: repository,
				repositoryId: expect.any(String),
				defaultBranch: "main",
				defaultBase: "main",
				currentBranch: "main",
				branches: [
					{ name: "feature", isDefault: false, isCurrent: false, worktreePath: linkedCheckout },
					{ name: "idle", isDefault: false, isCurrent: false },
					{ name: "main", isDefault: true, isCurrent: true, worktreePath: repository },
				],
				worktrees: [
					{
						name: "main",
						path: repository,
						branch: "main",
						isPrimary: true,
						isCurrent: true,
					},
					{
						name: "feature",
						path: linkedCheckout,
						branch: "feature",
						isPrimary: false,
						isCurrent: false,
					},
				],
			});
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("reports ahead and behind counts from a linked checkout upstream", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-ahead-behind-"));
		const repository = await createRepository(temporaryRoot);
		const remote = join(temporaryRoot, "remote.git");
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await mkdir(remote, { recursive: true });
			await git(remote, ["init", "--bare"]);
			await git(repository, ["remote", "add", "origin", remote]);
			await git(repository, ["push", "-u", "origin", "main"]);
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);
			await git(linkedCheckout, ["push", "-u", "origin", "feature"]);
			await writeFile(join(linkedCheckout, "ahead.txt"), "ahead of upstream\n");
			await git(linkedCheckout, ["add", "ahead.txt"]);
			await git(linkedCheckout, ["commit", "-m", "commit ahead of upstream"]);

			const listing = await listWorkspace(linkedCheckout, async () => 0);
			expect(listing.status).toBe("repo");
			if (listing.status !== "repo") return;

			const feature = listing.worktrees.find((worktree) => worktree.path === linkedCheckout);
			expect(feature).toMatchObject({
				branch: "feature",
				upstream: "origin/feature",
			});
			expect(feature?.ahead).toBeGreaterThan(0);
			expect(feature?.behind).toBe(0);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("counts a session in a nested linked checkout for that checkout only", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-nested-"));
		const repository = await createRepository(temporaryRoot);
		// The layout `createWorktree` uses, so the linked checkout sits under the main one.
		const linkedCheckout = join(repository, ".worktrees", "feature");

		try {
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);

			const listing = await listWorkspace(repository, async (cwd, excluding) => {
				const holdsSession = (root: string): boolean => {
					const path = relative(resolve(root), linkedCheckout);
					return path === "" || (path !== ".." && !path.startsWith(`..${sep}`));
				};
				return holdsSession(cwd) && !excluding.some(holdsSession) ? 1 : 0;
			});
			expect(listing.status).toBe("repo");
			if (listing.status !== "repo") return;

			const main = listing.worktrees.find((worktree) => worktree.path === repository);
			const feature = listing.worktrees.find((worktree) => worktree.path === linkedCheckout);
			expect(main?.sessionCount).toBe(0);
			expect(feature?.sessionCount).toBe(1);
			expect(listing.worktrees.reduce((total, worktree) => total + worktree.sessionCount, 0)).toBe(
				1,
			);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("names one current checkout when the linked one sits inside the main one", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-current-"));
		const repository = await createRepository(temporaryRoot);
		// The layout `createWorktree` uses, so the linked checkout sits under the main one.
		const linkedCheckout = join(repository, ".worktrees", "feature");

		try {
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);

			const fromLinked = await listWorkspace(linkedCheckout, async () => 0);
			expect(fromLinked.status).toBe("repo");
			if (fromLinked.status !== "repo") return;
			expect(fromLinked.currentBranch).toBe("feature");
			expect(
				fromLinked.worktrees
					.filter((worktree) => worktree.isCurrent)
					.map((worktree) => ({
						path: worktree.path,
						branch: worktree.branch,
					})),
			).toEqual([{ path: linkedCheckout, branch: "feature" }]);

			// A subdirectory of the linked checkout still resolves to that checkout.
			const nested = join(linkedCheckout, "deep");
			await mkdir(nested, { recursive: true });
			const fromNested = await listWorkspace(nested, async () => 0);
			expect(fromNested.status).toBe("repo");
			if (fromNested.status !== "repo") return;
			expect(
				fromNested.worktrees
					.filter((worktree) => worktree.isCurrent)
					.map((worktree) => worktree.path),
			).toEqual([linkedCheckout]);

			// From the main checkout only the main checkout is current.
			const fromMain = await listWorkspace(repository, async () => 0);
			expect(fromMain.status).toBe("repo");
			if (fromMain.status !== "repo") return;
			expect(
				fromMain.worktrees
					.filter((worktree) => worktree.isCurrent)
					.map((worktree) => worktree.path),
			).toEqual([repository]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});
});

describe("deleting git worktrees", () => {
	test("deletes a clean linked worktree and its selected local and upstream branches", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-delete-"));
		const repository = await createRepository(temporaryRoot);
		const remote = join(temporaryRoot, "remote.git");
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await mkdir(remote, { recursive: true });
			await git(remote, ["init", "--bare"]);
			await git(repository, ["remote", "add", "origin", remote]);
			await git(repository, ["push", "-u", "origin", "main"]);
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);
			await git(linkedCheckout, ["push", "-u", "origin", "feature"]);

			const listing = await listWorkspace(linkedCheckout, async () => 0);
			expect(listing).toMatchObject({
				status: "repo",
				repoRoot: repository,
				worktrees: [
					{ path: repository, isPrimary: true, ahead: 0, behind: 0 },
					{
						path: linkedCheckout,
						branch: "feature",
						upstream: "origin/feature",
						isPrimary: false,
						ahead: 0,
						behind: 0,
					},
				],
			});

			const result = await deleteWorktree(
				repository,
				linkedCheckout,
				true,
				true,
				false,
				false,
				async () => 0,
			);
			expect(result).toEqual({
				status: "deleted",
				repoRoot: repository,
				worktreePath: linkedCheckout,
				branch: "feature",
				upstream: "origin/feature",
				deletedLocalBranch: true,
				deletedUpstreamBranch: true,
			});
			expect(await pathExists(linkedCheckout)).toBe(false);
			expect((await git(repository, ["branch", "--list", "feature"])).trim()).toBe("");
			expect((await git(repository, ["ls-remote", "--heads", "origin", "feature"])).trim()).toBe(
				"",
			);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("refuses the main, missing, dirty, and session-owned worktrees", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-refuse-"));
		const repository = await createRepository(temporaryRoot);
		const dirtyCheckout = join(temporaryRoot, "dirty-checkout");
		const sessionCheckout = join(temporaryRoot, "session-checkout");

		try {
			await git(repository, ["worktree", "add", "-b", "dirty", dirtyCheckout]);
			await git(repository, ["worktree", "add", "-b", "session", sessionCheckout]);
			await writeFile(join(dirtyCheckout, "dirty.txt"), "not committed\n");

			await expect(
				deleteWorktree(repository, repository, false, false, false, false, async () => 0),
			).rejects.toThrow("main worktree cannot be deleted");
			await expect(
				deleteWorktree(
					repository,
					join(temporaryRoot, "missing"),
					false,
					false,
					false,
					false,
					async () => 0,
				),
			).rejects.toThrow("linked worktree does not exist");
			await expect(
				deleteWorktree(repository, dirtyCheckout, false, false, false, false, async () => 0),
			).rejects.toThrow("uncommitted change");
			await expect(
				deleteWorktree(repository, sessionCheckout, false, false, false, false, async () => 1),
			).rejects.toThrow("contains 1 running session");

			expect(await pathExists(dirtyCheckout)).toBe(true);
			expect(await pathExists(sessionCheckout)).toBe(true);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("force deletes dirty worktrees but refuses session-owned worktrees", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-force-remove-"));
		const repository = await createRepository(temporaryRoot);
		const dirtyCheckout = join(temporaryRoot, "dirty-checkout");
		const sessionCheckout = join(temporaryRoot, "session-checkout");

		try {
			await git(repository, ["worktree", "add", "-b", "dirty", dirtyCheckout]);
			await git(repository, ["worktree", "add", "-b", "session", sessionCheckout]);
			await writeFile(join(dirtyCheckout, "dirty.txt"), "not committed\n");

			const dirtyResult = await deleteWorktree(
				repository,
				dirtyCheckout,
				false,
				false,
				false,
				true,
				async () => 0,
			);
			expect(dirtyResult).toMatchObject({ status: "deleted", worktreePath: dirtyCheckout });
			expect(await pathExists(dirtyCheckout)).toBe(false);

			await expect(
				deleteWorktree(repository, sessionCheckout, false, false, false, true, async () => 1),
			).rejects.toThrow("contains 1 running session");
			expect(await pathExists(sessionCheckout)).toBe(true);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("leaves a locked worktree in place when git refuses to remove it", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-locked-"));
		const repository = await createRepository(temporaryRoot);
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await git(repository, ["worktree", "add", "-b", "locked", linkedCheckout]);
			await git(repository, ["worktree", "lock", linkedCheckout]);

			await expect(
				deleteWorktree(repository, linkedCheckout, false, false, false, true, async () => 0),
			).rejects.toThrow("locked working tree");
			expect(await pathExists(join(linkedCheckout, "README.md"))).toBe(true);
			expect((await readdir(temporaryRoot)).sort()).toEqual(["linked-checkout", "repository"]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("refuses to force-delete a worktree with a nested linked worktree", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-nested-delete-"));
		const repository = await createRepository(temporaryRoot);
		const parentCheckout = join(repository, ".worktrees", "parent");
		const nestedCheckout = join(parentCheckout, ".worktrees", "nested");

		try {
			await git(repository, ["worktree", "add", "-b", "parent", parentCheckout]);
			await git(parentCheckout, ["worktree", "add", "-b", "nested", nestedCheckout]);
			await writeFile(join(nestedCheckout, "nested.txt"), "uncommitted nested work\n");

			await expect(
				deleteWorktree(repository, parentCheckout, false, false, false, true, async () => 0),
			).rejects.toThrow("nested linked worktree");
			expect(await pathExists(parentCheckout)).toBe(true);
			expect(await pathExists(nestedCheckout)).toBe(true);
			expect((await git(repository, ["worktree", "list", "--porcelain"])).trim()).toContain(
				`worktree ${nestedCheckout}`,
			);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});
	test("returns a not-merged outcome before force deleting an unmerged local branch", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-force-"));
		const repository = await createRepository(temporaryRoot);
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);
			await writeFile(join(linkedCheckout, "feature.txt"), "unmerged commit\n");
			await git(linkedCheckout, ["add", "feature.txt"]);
			await git(linkedCheckout, ["commit", "-m", "feature commit"]);

			const refused = await deleteWorktree(
				repository,
				linkedCheckout,
				true,
				false,
				false,
				false,
				async () => 0,
			);
			expect(refused).toEqual({
				status: "not_merged",
				worktreePath: linkedCheckout,
				branch: "feature",
				gitStderr: "error: the branch 'feature' is not fully merged.",
			});
			expect(await pathExists(linkedCheckout)).toBe(true);
			expect((await git(repository, ["worktree", "list", "--porcelain"])).trim()).toContain(
				`worktree ${linkedCheckout}`,
			);
			expect((await git(repository, ["branch", "--list", "feature"])).trim()).not.toBe("");

			const deleted = await deleteWorktree(
				repository,
				linkedCheckout,
				true,
				false,
				true,
				false,
				async () => 0,
			);
			expect(deleted).toEqual({
				status: "deleted",
				repoRoot: repository,
				worktreePath: linkedCheckout,
				branch: "feature",
				deletedLocalBranch: true,
				deletedUpstreamBranch: false,
			});
			expect(await pathExists(linkedCheckout)).toBe(false);
			expect((await git(repository, ["branch", "--list", "feature"])).trim()).toBe("");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("refuses to delete an upstream branch with a different name", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-upstream-"));
		const repository = await createRepository(temporaryRoot);
		const remote = join(temporaryRoot, "remote.git");
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await mkdir(remote, { recursive: true });
			await git(remote, ["init", "--bare"]);
			await git(repository, ["remote", "add", "origin", remote]);
			await git(repository, ["push", "-u", "origin", "main"]);
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);
			await git(linkedCheckout, ["branch", "--set-upstream-to", "origin/main", "feature"]);

			await expect(
				deleteWorktree(repository, linkedCheckout, false, true, false, false, async () => 0),
			).rejects.toThrow("does not match local branch feature");
			expect(await pathExists(linkedCheckout)).toBe(true);
			expect((await git(repository, ["ls-remote", "--heads", "origin", "main"])).trim()).not.toBe(
				"",
			);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("deletes a squash-merged branch whose upstream is gone", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-workspace-gone-upstream-"));
		const repository = await createRepository(temporaryRoot);
		const remote = join(temporaryRoot, "remote.git");
		const linkedCheckout = join(temporaryRoot, "linked-checkout");

		try {
			await mkdir(remote, { recursive: true });
			await git(remote, ["init", "--bare"]);
			await git(repository, ["remote", "add", "origin", remote]);
			await git(repository, ["push", "-u", "origin", "main"]);
			await git(repository, ["worktree", "add", "-b", "feature", linkedCheckout]);
			await writeFile(join(linkedCheckout, "feature.txt"), "squash-merged commit\n");
			await git(linkedCheckout, ["add", "feature.txt"]);
			await git(linkedCheckout, ["commit", "-m", "feature commit"]);
			await git(linkedCheckout, ["push", "-u", "origin", "feature"]);
			/*
			 * The remote branch goes away and the tracking ref is pruned, which is what a
			 * merged pull request leaves behind. The `branch.feature.merge` config entry
			 * stays, so the branch still names an upstream git can no longer resolve.
			 */
			await git(repository, ["push", "origin", "--delete", "feature"]);
			await git(repository, ["remote", "prune", "origin"]);

			const deleted = await deleteWorktree(
				repository,
				linkedCheckout,
				true,
				false,
				false,
				false,
				async () => 0,
			);

			expect(deleted).toEqual({
				status: "deleted",
				repoRoot: repository,
				worktreePath: linkedCheckout,
				branch: "feature",
				// The config entry survives, so the outcome still names the gone upstream.
				upstream: "origin/feature",
				deletedLocalBranch: true,
				deletedUpstreamBranch: false,
			});
			expect(await pathExists(linkedCheckout)).toBe(false);
			expect((await git(repository, ["branch", "--list", "feature"])).trim()).toBe("");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});
});

describe("creating worktrees", () => {
	test("fetches the default base, avoids tracking it, and falls back to the last fetched ref", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-origin-"));
		try {
			const repository = await createRepository(root);
			const origin = join(root, "origin.git");
			await git(root, ["init", "--bare", "-b", "main", origin]);
			await git(repository, ["remote", "add", "origin", origin]);
			await git(repository, ["push", "origin", "main"]);
			await git(repository, ["remote", "set-head", "origin", "main"]);
			await git(repository, ["switch", "-c", "remote-update"]);
			await git(repository, ["commit", "--allow-empty", "-m", "remote update"]);
			const tip = await git(repository, ["rev-parse", "HEAD"]);
			await git(repository, [
				"push",
				origin,
				"HEAD:refs/heads/main",
				"HEAD:refs/heads/pr-head",
				"HEAD:refs/pull/1/head",
			]);
			await git(repository, ["switch", "main"]);
			await mkdir(join(repository, ".worktrees", "feature"), { recursive: true });
			const created = await prepareBranchWorkspace(repository, "feature");
			expect(created).toMatchObject({
				worktree: "feature-2",
				baseRef: "origin/main",
				fetched: true,
				created: true,
			});
			expect(await git(created.cwd, ["rev-parse", "HEAD"])).toBe(tip);
			await expect(git(created.cwd, ["rev-parse", "@{upstream}"])).rejects.toThrow();
			const same = await checkoutPullRequest(repository, 1, undefined, async () => ({
				headRefName: "pr-head",
				isCrossRepository: false,
			}));
			expect(await git(same.cwd, ["rev-parse", "--abbrev-ref", "@{upstream}"])).toBe(
				"origin/pr-head\n",
			);
			await git(same.cwd, ["commit", "--allow-empty", "-m", "pushed but not merged"]);
			await git(same.cwd, ["push", "origin", "pr-head"]);
			const owned = {
				...(await validateWorktreeTarget(repository, same.cwd)),
				owned: true,
				claimedAt: Date.now(),
			};
			await removeOwnedWorktreeIfSafe(owned, async () => undefined);
			expect(await pathExists(same.cwd)).toBe(false);
			expect(await git(repository, ["branch", "--list", "pr-head"])).not.toBe("");
			const local = await git(repository, ["rev-parse", "refs/heads/pr-head"]);
			await git(repository, ["push", origin, "+remote-update:refs/heads/pr-head"]);
			const diverged = await checkoutPullRequest(repository, 1, undefined, async () => ({
				headRefName: "pr-head",
				isCrossRepository: false,
			}));
			expect(await git(diverged.cwd, ["branch", "--show-current"])).toBe("");
			expect(await git(diverged.cwd, ["rev-parse", "HEAD"])).toBe(tip);
			expect(await git(repository, ["rev-parse", "refs/heads/pr-head"])).toBe(local);
			const fork = await checkoutPullRequest(repository, 1, undefined, async () => ({
				headRefName: "main",
				isCrossRepository: true,
			}));
			expect(await git(fork.cwd, ["branch", "--show-current"])).toBe("");
			expect(await git(fork.cwd, ["rev-parse", "HEAD"])).toBe(tip);
			await git(repository, ["remote", "set-url", "origin", join(root, "missing.git")]);
			const fallback = await prepareBranchWorkspace(repository, "fallback");
			expect(fallback).toMatchObject({ baseRef: "origin/main", fetched: false });
			expect(await git(fallback.cwd, ["rev-parse", "HEAD"])).toBe(tip);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("keeps shared or dirty owned checkouts and removes a clean merged checkout", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-owned-"));
		try {
			const repository = await createRepository(root);
			const workspace = {
				...(await prepareBranchWorkspace(repository, "owned")),
				owned: true,
				claimedAt: Date.now(),
			};
			await removeOwnedWorktreeIfSafe(workspace, async () => "in use");
			expect(await pathExists(workspace.cwd)).toBe(true);
			const untracked = join(workspace.cwd, "note.txt");
			await writeFile(untracked, "untracked");
			await removeOwnedWorktreeIfSafe(workspace, async () => undefined);
			expect(await pathExists(untracked)).toBe(true);
			await rm(untracked);
			await writeFile(join(repository, ".git", "info", "exclude"), "secret.txt\ncache/\n");
			const secret = join(workspace.cwd, "secret.txt");
			await writeFile(secret, "ignored file");
			await removeOwnedWorktreeIfSafe(workspace, async () => undefined);
			expect(await pathExists(secret)).toBe(true);
			await rm(secret);
			await mkdir(join(workspace.cwd, "cache"));
			await writeFile(join(workspace.cwd, "cache", "entry"), "ignored directory");
			await removeOwnedWorktreeIfSafe(workspace, async () => undefined);
			expect(await pathExists(workspace.cwd)).toBe(false);
			expect(await git(repository, ["branch", "--list", "owned"])).toBe("");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	test("does not delete an owned branch without a default or after its tip changes", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-merge-gate-"));
		try {
			const repository = await createRepository(root);
			const workspace = {
				...(await prepareBranchWorkspace(repository, "owned")),
				owned: true,
				claimedAt: Date.now(),
			};
			await git(repository, ["branch", "-m", "main", "trunk"]);
			await git(repository, ["switch", "--detach"]);
			await removeOwnedWorktreeIfSafe(workspace, async () => undefined);
			expect(await pathExists(workspace.cwd)).toBe(true);
			await git(repository, ["switch", "trunk"]);
			const outcome = await removeOwnedWorktreeIfSafe(
				workspace,
				async () => undefined,
				async () => {
					await git(workspace.cwd, ["commit", "--allow-empty", "-m", "tip changed"]);
					return undefined;
				},
			);
			expect(outcome.status).toBe("kept");
			expect(await pathExists(workspace.cwd)).toBe(true);
			expect(await git(repository, ["log", "-1", "--format=%s", "refs/heads/owned"])).toBe(
				"tip changed\n",
			);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("lists an unborn repo with dangling origin HEAD without a default", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-unborn-"));
		try {
			await git(root, ["init", "-b", "main"]);
			await git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
			const listed = await listWorkspace(root, async () => 0);
			expect(listed).toMatchObject({ status: "repo", branches: [] });
			expect(listed).not.toHaveProperty("defaultBranch");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("creates a new branch even when the requested branch is already held or is the default", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-new-"));
		try {
			const repository = await createRepository(root);
			const first = await createWorktree(repository, undefined, "main");
			expect(first.branch).toBe("main-2");
			expect((await createWorktree(repository, undefined, "main")).branch).toBe("main-3");
			expect((await prepareBranchWorkspace(repository, "main-2")).cwd).toBe(first.cwd);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("keeps master at the primary checkout without touching a colliding feature checkout", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-master-"));
		try {
			const repository = await createRepository(temporaryRoot);
			await git(repository, ["branch", "master"]);
			const feature = join(repository, ".worktrees", "master");
			await git(repository, ["worktree", "add", "-b", "feature", feature]);
			await git(repository, ["switch", "-c", "primary-feature"]);
			await writeFile(join(repository, "README.md"), "dirty primary\n");
			const error = "the main checkout is on primary-feature; move it to a worktree first";
			await expect(prepareBranchWorkspace(repository, "master")).rejects.toThrow(error);
			await expect(createWorktree(repository, undefined, "master", true)).rejects.toThrow(error);
			expect(await readFile(join(repository, "README.md"), "utf8")).toBe("dirty primary\n");
			expect((await git(repository, ["branch", "--show-current"])).trim()).toBe("primary-feature");
			expect((await prepareBranchWorkspace(repository, "feature")).cwd).toBe(feature);
			expect((await prepareBranchWorkspace(repository, "main")).created).toBe(true);
			expect((await moveMainCheckout(repository)).branch).toBe("primary-feature");
			await git(repository, ["switch", "-c", "another-feature"]);
			await git(repository, ["branch", "-m", "master", "old-master"]);
			await git(repository, ["update-ref", "refs/remotes/origin/old-master", "HEAD"]);
			await git(repository, [
				"symbolic-ref",
				"refs/remotes/origin/HEAD",
				"refs/remotes/origin/old-master",
			]);
			expect((await prepareBranchWorkspace(repository, "master")).worktree).toBe("master-2");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("moves tracked changes but keeps untracked files in the main checkout", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-move-"));
		try {
			const repository = await createRepository(temporaryRoot);
			await git(repository, ["switch", "-c", "primary-feature"]);
			await writeFile(join(repository, "README.md"), "dirty primary\n");
			await git(repository, ["add", "README.md"]);
			await writeFile(join(repository, "note.txt"), "untracked\n");
			expect(await readFile(join(repository, "README.md"), "utf8")).toBe("dirty primary\n");
			expect((await git(repository, ["branch", "--show-current"])).trim()).toBe("primary-feature");
			const moved = await moveMainCheckout(repository);
			expect(moved.stash).toBeUndefined();
			expect(await readFile(join(moved.cwd, "README.md"), "utf8")).toBe("dirty primary\n");
			expect(await git(moved.cwd, ["status", "--porcelain"])).toBe("M  README.md\n");
			expect(await pathExists(join(repository, "note.txt"))).toBe(true);
			expect((await prepareBranchWorkspace(moved.cwd, "main")).cwd).toBe(repository);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("restores tracked changes if an untracked file blocks switching the main checkout", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-rollback-"));
		try {
			const repository = await createRepository(root);
			await git(repository, ["branch", "feature"]);
			await writeFile(join(repository, "note.txt"), "tracked on main");
			await git(repository, ["add", "note.txt"]);
			await git(repository, ["commit", "-m", "track note"]);
			await git(repository, ["switch", "feature"]);
			await writeFile(join(repository, "note.txt"), "untracked on feature");
			await writeFile(join(repository, "README.md"), "feature changes");
			await expect(moveMainCheckout(repository)).rejects.toThrow("note.txt");
			expect(await git(repository, ["branch", "--show-current"])).toBe("feature\n");
			expect(await readFile(join(repository, "README.md"), "utf8")).toBe("feature changes");
			expect(await readFile(join(repository, "note.txt"), "utf8")).toBe("untracked on feature");
			expect(await git(repository, ["stash", "list"])).toBe("");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("returns the stash SHA if changes cannot be popped in the new checkout", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-worktree-stash-"));
		try {
			const repository = await createRepository(root);
			await git(repository, ["switch", "-c", "feature"]);
			await writeFile(join(repository, "README.md"), "stashed changes");
			const hooks = join(root, "hooks");
			await mkdir(hooks);
			await writeFile(
				join(hooks, "post-checkout"),
				"#!/bin/sh\nif [ -f .git ]; then printf conflict > README.md; fi\n",
				{ mode: 0o755 },
			);
			await git(repository, ["config", "core.hooksPath", hooks]);
			const moved = await moveMainCheckout(repository);
			expect(moved.stash).toBe((await git(repository, ["rev-parse", "refs/stash"])).trim());
			expect(await git(repository, ["show", `${moved.stash}:README.md`])).toBe("stashed changes");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("opens a legacy linked checkout by path but not by default branch", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-default-"));
		try {
			const repository = await createRepository(temporaryRoot);
			const legacy = join(temporaryRoot, "legacy");
			await git(repository, ["worktree", "add", "-b", "trunk", legacy]);
			await git(repository, ["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
			await git(repository, [
				"symbolic-ref",
				"refs/remotes/origin/HEAD",
				"refs/remotes/origin/trunk",
			]);
			const error = "the main checkout is on main; move it to a worktree first";
			expect((await validateWorktreeTarget(repository, legacy)).cwd).toBe(legacy);
			await expect(prepareBranchWorkspace(repository, "trunk")).rejects.toThrow(error);
			await expect(createWorktree(repository, undefined, "trunk", true)).rejects.toThrow(error);
			const feature = await prepareBranchWorkspace(repository, "feature", "trunk");
			expect(feature.cwd).toBe(join(repository, ".worktrees", "feature"));
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("puts a worktree made from inside a linked one under the main checkout", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-flat-"));
		const repository = await createRepository(temporaryRoot);
		try {
			const first = await createWorktree(repository, "main", "first");
			expect(first.cwd).toBe(join(repository, ".worktrees", "first"));
			const second = await createWorktree(join(first.cwd), "main", "second");
			expect(second.cwd).toBe(join(repository, ".worktrees", "second"));
			expect(second.repoRoot).toBe(repository);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("flattens a slashed branch name into one directory", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-slash-"));
		const repository = await createRepository(temporaryRoot);
		try {
			const result = await createWorktree(repository, "main", "feature/foo");
			expect(result.cwd).toBe(join(repository, ".worktrees", "feature-foo"));
			expect(result.branch).toBe("feature/foo");
			expect((await git(result.cwd, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe(
				"feature/foo",
			);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("checks out an existing branch without creating one", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-existing-"));
		const repository = await createRepository(temporaryRoot);
		try {
			await git(repository, ["branch", "feat/idle"]);
			const result = await createWorktree(repository, undefined, "feat/idle", true);
			expect(result.cwd).toBe(join(repository, ".worktrees", "feat-idle"));
			expect((await git(result.cwd, ["symbolic-ref", "--short", "HEAD"])).trim()).toBe("feat/idle");
			const branches = (await git(repository, ["branch", "--format=%(refname:short)"]))
				.trim()
				.split("\n")
				.sort();
			expect(branches).toEqual(["feat/idle", "main"]);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("refuses an existing branch that is already checked out", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-worktree-held-"));
		const repository = await createRepository(temporaryRoot);
		try {
			await git(repository, ["switch", "-c", "feature"]);
			await expect(createWorktree(repository, undefined, "feature", true)).rejects.toThrow(
				"already checked out",
			);
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});
});

describe("deleting local branches", () => {
	test("deletes merged branches, returns not_merged, and supports force", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-delete-branch-"));
		const repository = await createRepository(temporaryRoot);
		try {
			await git(repository, ["branch", "merged"]);
			expect(await deleteBranch(repository, "merged", false, false)).toMatchObject({
				status: "deleted",
				branch: "merged",
			});
			await git(repository, ["checkout", "-b", "feature"]);
			await writeFile(join(repository, "feature.txt"), "feature\n");
			await git(repository, ["add", "feature.txt"]);
			await git(repository, ["commit", "-m", "feature"]);
			await git(repository, ["checkout", "main"]);
			const listing = await listWorkspace(repository, async () => 0);
			if (listing.status !== "repo") throw new Error("expected repository");
			expect(listing.branches.find((branch) => branch.name === "feature")?.merged).toBe(false);
			expect(await deleteBranch(repository, "feature", false, false)).toMatchObject({
				status: "not_merged",
				branch: "feature",
			});
			expect(await deleteBranch(repository, "feature", true, false)).toMatchObject({
				status: "deleted",
			});
			expect((await git(repository, ["branch", "--list", "feature"])).trim()).toBe("");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});

	test("protects default and checked-out branches and validates upstream deletion", async () => {
		const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-delete-branch-protected-"));
		const repository = await createRepository(temporaryRoot);
		try {
			await expect(deleteBranch(repository, "main", true, false)).rejects.toThrow("default branch");
			await git(repository, ["worktree", "add", "-b", "held", join(temporaryRoot, "held")]);
			await expect(deleteBranch(repository, "held", true, false)).rejects.toThrow("checked out");
			await git(repository, ["branch", "idle"]);
			await expect(deleteBranch(repository, "idle", true, true)).rejects.toThrow(
				"no remote upstream",
			);
			expect((await git(repository, ["branch", "--list", "idle"])).trim()).toBe("idle");
		} finally {
			await rm(temporaryRoot, { recursive: true, force: true });
		}
	});
});

test("worktree deletion ignores saved sessions but protects live sessions in subdirectories", async () => {
	const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-delete-saved-session-"));
	const repository = await createRepository(temporaryRoot);
	const checkout = join(temporaryRoot, "linked");
	const sessionsRoot = join(temporaryRoot, "sessions");
	const store = new SessionStore({ sessionsRoot });
	const path = join(sessionsRoot, "project", "saved.jsonl");
	const liveSessions = [{ id: "running", cwd: join(checkout, "subdir") }];
	let runningSessionIds = ["running"];
	const detached: string[] = [];
	const context = {
		store,
		supervisor: {
			liveSessions: () => liveSessions,
			isBusy: (id: string) => runningSessionIds.includes(id),
			detach: async (id: string) => {
				detached.push(id);
			},
		},
	} as unknown as DispatchContext;
	const command = {
		command: "deleteWorktree" as const,
		cwd: repository,
		worktreePath: checkout,
		deleteLocalBranch: false,
		deleteUpstreamBranch: false,
		forceDeleteWorktree: false,
		forceDeleteLocalBranch: false,
	};
	try {
		await git(repository, ["worktree", "add", "-b", "saved", checkout]);
		await mkdir(join(sessionsRoot, "project"), { recursive: true });
		await writeFile(
			path,
			`${JSON.stringify({ type: "session", id: "saved", cwd: checkout, timestamp: "2026-01-01T00:00:00Z" })}\n`,
		);
		await expect(dispatch(command, context)).rejects.toThrow("1 running session");
		runningSessionIds = [];
		expect(await dispatch(command, context)).toMatchObject({ status: "deleted" });
		expect(detached).toEqual(["running"]);
		const saved = await store.findByPath(path);
		if (!saved) throw new Error("saved conversation disappeared with its checkout");
		expect(saved).toMatchObject({ id: "saved", cwd: checkout, repoRoot: repository });
		await expect(store.validateActiveCwd(saved, repository)).resolves.toMatchObject({
			cwd: repository,
		});
		expect(await pathExists(checkout)).toBe(false);
	} finally {
		store.close();
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});

test("remote deletion requires commits to be retained outside the branch upstream", async () => {
	const temporaryRoot = await mkdtemp(join(tmpdir(), "mica-remote-unmerged-"));
	const repository = await createRepository(temporaryRoot);
	const checkout = join(temporaryRoot, "feature");
	const remote = join(temporaryRoot, "remote.git");
	try {
		await mkdir(remote);
		await git(remote, ["init", "--bare"]);
		await git(repository, ["remote", "add", "origin", remote]);
		await git(repository, ["worktree", "add", "-b", "feature", checkout]);
		await writeFile(join(checkout, "feature.txt"), "unmerged\n");
		await git(checkout, ["add", "."]);
		await git(checkout, ["commit", "-m", "feature"]);
		await git(checkout, ["push", "-u", "origin", "feature"]);
		expect(
			await deleteWorktree(repository, checkout, true, true, false, false, async () => 0),
		).toMatchObject({ status: "not_merged" });
		expect(await pathExists(checkout)).toBe(true);
		await git(repository, ["worktree", "remove", checkout]);
		expect(await deleteBranch(repository, "feature", false, true)).toMatchObject({
			status: "not_merged",
		});
		expect(await deleteBranch(repository, "feature", true, true)).toMatchObject({
			status: "deleted",
		});
	} finally {
		await rm(temporaryRoot, { recursive: true, force: true });
	}
});
