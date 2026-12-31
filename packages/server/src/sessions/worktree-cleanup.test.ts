import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ApprovalBroker } from "../approvals/broker.ts";
import { AskBroker } from "../asks/broker.ts";
import type { DiagnosticLogger } from "../logging.ts";
import { PlanCoordinator } from "../plan/coordinator.ts";
import type { ServiceManager } from "../services/manager.ts";
import { SessionStore } from "./store.ts";
import { SessionSupervisor } from "./supervisor.ts";
import {
	finishWorktreeDeletion,
	prepareBranchWorkspace,
	removeOwnedWorktreeIfSafe,
	validateWorktreeTarget,
} from "./workspace.ts";

let root: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" });

/** A repository whose checkout hook copies ignored `.env` files into each new worktree. */
beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "mica-worktree-cleanup-")));
	repo = join(root, "repo");
	const hooks = join(root, "hooks");
	await mkdir(join(repo, "app"), { recursive: true });
	await mkdir(hooks);
	git(repo, "init", "-b", "main");
	git(repo, "config", "user.email", "mica-tests@example.com");
	git(repo, "config", "user.name", "Mica Tests");
	git(repo, "config", "commit.gpgsign", "false");
	git(repo, "config", "core.hooksPath", hooks);
	await writeFile(join(repo, ".gitignore"), ".env*\n*.tsbuildinfo\nout/\n.worktrees/\n");
	await writeFile(join(repo, "app", "tracked.txt"), "tracked\n");
	git(repo, "add", ".");
	git(repo, "commit", "-m", "initial");
	await writeFile(join(repo, "app", ".env"), "KEY=main\n");
	await writeFile(
		join(hooks, "post-checkout"),
		`#!/bin/sh\ntop=$(git rev-parse --show-toplevel)\n[ "$top" = "${repo}" ] || cp -p "${repo}/app/.env" "$top/app/.env"\n`,
		{ mode: 0o755 },
	);
});

afterEach(() => rm(root, { recursive: true, force: true }));

const owned = async (branch: string) => ({
	...(await prepareBranchWorkspace(repo, branch)),
	owned: true,
	claimedAt: Date.now(),
});
const free = async () => undefined;
const reasonFor = async (workspace: Awaited<ReturnType<typeof owned>>) => {
	const outcome = await removeOwnedWorktreeIfSafe(workspace, free);
	if (outcome.status === "removed") await outcome.emptied;
	expect(existsSync(workspace.cwd)).toBe(outcome.status === "kept");
	return outcome.status === "kept" ? outcome.reason : outcome.status;
};

describe("what an owned worktree may lose", () => {
	test("copies of the main checkout's ignored files, build caches and ignored directories", async () => {
		const workspace = await owned("copies");
		expect(existsSync(join(workspace.cwd, "app", ".env"))).toBe(true);
		await writeFile(join(workspace.cwd, "app", "tsconfig.tsbuildinfo"), "cache");
		await mkdir(join(workspace.cwd, "out"));
		await writeFile(join(workspace.cwd, "out", "bundle.js"), "built");
		expect(await reasonFor(workspace)).toBe("removed");
	});

	test("a hook's copy that only differs because the main checkout moved on", async () => {
		const workspace = await owned("outdated");
		await writeFile(join(repo, "app", ".env"), "KEY=rotated\n");
		expect(await reasonFor(workspace)).toBe("removed");
	});

	test("not a different file that was given an old modification time", async () => {
		const workspace = await owned("back-dated");
		const file = join(workspace.cwd, "app", ".env");
		await Bun.sleep(20);
		await writeFile(file, "KEY=mine\n");
		await utimes(file, new Date("2026-01-01"), new Date("2026-01-01"));
		expect(await reasonFor(workspace)).toContain("app/.env");
	});

	test("not a submodule's own repository", async () => {
		const workspace = await owned("submodule");
		const inner = join(workspace.cwd, "inner");
		await mkdir(inner);
		git(inner, "init", "-b", "main");
		git(inner, "config", "user.email", "mica-tests@example.com");
		git(inner, "config", "user.name", "Mica Tests");
		git(inner, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "inner");
		git(workspace.cwd, "add", "inner");
		git(workspace.cwd, "commit", "-m", "add inner");
		git(repo, "merge", "submodule");
		expect(await reasonFor(workspace)).toContain("submodules");
	});

	test("not an ignored file written in the worktree, until it matches the main one again", async () => {
		const workspace = await owned("edited");
		const file = join(workspace.cwd, "app", ".env");
		await Bun.sleep(20);
		await writeFile(file, "KEY=mine\n");
		expect(await reasonFor(workspace)).toContain("app/.env");
		expect(await reasonFor(workspace)).toContain("app/.env");
		await writeFile(file, "KEY=main\n");
		expect(await reasonFor(workspace)).toBe("removed");
	});

	test("not ignored files the main checkout lacks, also alone in a directory", async () => {
		const workspace = await owned("only-here");
		await mkdir(join(workspace.cwd, "config"));
		await writeFile(join(workspace.cwd, "config", ".env"), "KEY=only here\n");
		expect(await reasonFor(workspace)).toContain("config/.env");
	});

	test("not a changed, untracked or hidden file", async () => {
		const workspace = await owned("changed");
		const tracked = join(workspace.cwd, "app", "tracked.txt");
		await writeFile(tracked, "changed\n");
		expect(await reasonFor(workspace)).toContain("app/tracked.txt");
		git(workspace.cwd, "update-index", "--skip-worktree", "app/tracked.txt");
		expect(await reasonFor(workspace)).toContain("hides changes to app/tracked.txt");
		git(workspace.cwd, "update-index", "--no-skip-worktree", "app/tracked.txt");
		git(workspace.cwd, "checkout", "--", "app/tracked.txt");
		await writeFile(join(workspace.cwd, "note.txt"), "note");
		expect(await reasonFor(workspace)).toContain("note.txt");
	});

	test("not unpushed commits, a lock, or a nested worktree", async () => {
		const workspace = await owned("work");
		git(workspace.cwd, "commit", "--allow-empty", "-m", "work");
		git(repo, "branch", "local-copy", "work");
		git(workspace.cwd, "branch", "--set-upstream-to", "local-copy");
		expect(await reasonFor(workspace)).toContain("neither merged nor pushed");
		git(repo, "merge", "work");
		git(repo, "worktree", "lock", workspace.cwd);
		expect(await reasonFor(workspace)).toContain("locked");
		git(repo, "worktree", "unlock", workspace.cwd);
		const nested = join(workspace.cwd, "out", "nested");
		git(repo, "worktree", "add", "-b", "nested", nested);
		expect(await reasonFor(workspace)).toContain("another worktree");
		git(repo, "worktree", "remove", "--force", nested);
		expect(await reasonFor(workspace)).toBe("removed");
		expect(git(repo, "branch", "--list", "work")).toBe("");
	});

	test("not a worktree mica does not own", async () => {
		const workspace = await prepareBranchWorkspace(repo, "manual");
		expect(
			await removeOwnedWorktreeIfSafe({ ...workspace, claimedAt: Date.now() }, free),
		).toMatchObject({ status: "kept" });
		expect(existsSync(workspace.cwd)).toBe(true);
	});
});

test("finishes a deletion a restart cut short, but not one git had not let go yet", async () => {
	const { cwd } = await prepareBranchWorkspace(repo, "feature");
	const trash = (name: string) =>
		join(repo, ".worktrees", `.${name}.deleting-${crypto.randomUUID()}`);
	const finished = trash("gone");
	await mkdir(join(finished, "node_modules"), { recursive: true });
	expect(await finishWorktreeDeletion(repo)).toBe(finished);
	expect(existsSync(finished)).toBe(false);
	const unfinished = trash("feature");
	execFileSync("mv", [cwd, unfinished]);
	expect(await finishWorktreeDeletion(repo)).toBeUndefined();
	expect(existsSync(join(unfinished, "app", "tracked.txt"))).toBe(true);
});

describe("cleaning up after archived conversations", () => {
	async function setup() {
		const sessionsRoot = join(root, "sessions");
		const agentDir = join(root, "agent");
		const store = new SessionStore({ sessionsRoot, agentDir });
		const archived = new Set<string>();
		const services: Array<{ name: string; cwd: string; finishedAt?: number }> = [];
		const log: Array<{ event: string; reason?: unknown }> = [];
		const record = (event: string, fields?: Record<string, unknown>) =>
			void (
				event.startsWith("session.workspace.") &&
				log.push({ event: event.slice("session.workspace.".length), reason: fields?.reason })
			);
		const onSessionEvent = () => undefined;
		const supervisor = new SessionSupervisor({
			store,
			agentDir,
			runDir: join(root, "run"),
			archivedSessionIds: () => [...archived],
			services: { list: () => services } as unknown as ServiceManager,
			diagnostics: {
				info: record,
				warn: record,
				debug: () => undefined,
			} as unknown as DiagnosticLogger,
			onSessionEvent,
			onGlobalEvent: () => undefined,
			plan: new PlanCoordinator({ onSessionEvent }),
			asks: new AskBroker({ onSessionEvent }),
			approvals: new ApprovalBroker({ onSessionEvent, hasWatchers: () => true }),
		});
		const conversation = async (id: string, cwd: string, ownsCheckout: boolean) => {
			const path = join(sessionsRoot, "project", `${id}.jsonl`);
			await mkdir(dirname(path), { recursive: true });
			const header = { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd };
			await writeFile(path, `${JSON.stringify(header)}\n`);
			if (ownsCheckout) await store.rememberActiveWorkspace(path, cwd, true);
			return path;
		};
		return { store, supervisor, archived, services, log, conversation };
	}

	test("a worktree kept at archive time goes later, and the reason is logged once", async () => {
		const { store, supervisor, archived, services, log, conversation } = await setup();
		const { cwd } = await prepareBranchWorkspace(repo, "feature");
		const path = await conversation("owner", cwd, true);
		await conversation("guest", cwd, false);
		archived.add("owner");
		await supervisor.cleanupArchivedWorkspace("owner");
		await supervisor.sweepWorkspaces();
		expect(log).toEqual([{ event: "kept", reason: "another conversation uses it" }]);

		archived.add("guest");
		services.push({ name: "dev server", cwd: join(cwd, "app") });
		await supervisor.sweepWorkspaces();
		expect(log.at(-1)?.reason).toBe("the service dev server runs in it");

		services.length = 0;
		git(cwd, "commit", "--allow-empty", "-m", "work");
		await supervisor.sweepWorkspaces();
		expect(log.at(-1)?.reason).toContain("neither merged nor pushed");
		expect(existsSync(cwd)).toBe(true);

		git(repo, "merge", "feature");
		await supervisor.sweepWorkspaces();
		expect(log.at(-1)?.event).toBe("removed");
		expect(existsSync(cwd)).toBe(false);
		expect(await store.readOwnedWorkspace(path)).toBeUndefined();

		for (const id of ["owner", "guest"]) {
			const restored = await store.find(id);
			if (!restored) throw new Error(`${id} is no longer listed`);
			expect(restored).toMatchObject({ cwd, repoRoot: repo });
			expect(await store.prepareActiveCwd(restored, "feature")).toMatchObject({ cwd });
			git(repo, "worktree", "remove", "--force", cwd);
		}
	});

	test("a worktree on a PC is needed by the conversations that work in it there", async () => {
		const { supervisor, archived, conversation } = await setup();
		const place = (deviceId: string, cwd: string) =>
			({ kind: "pc", deviceId, deviceName: "DESK", cwd }) as const;
		for (const [id, target] of [
			["owner", place("desk", "C:\\app\\.worktrees\\fix")],
			["fork", place("desk", "c:\\App\\.worktrees\\fix\\src")],
			["next", place("desk", "C:\\app\\.worktrees\\fix-2")],
			["other", place("laptop", "C:\\app\\.worktrees\\fix-2")],
		] as const) {
			const entry = { type: "custom", customType: "mica-target", id: "t", data: target };
			await appendFile(await conversation(id, root, false), `${JSON.stringify(entry)}\n`);
		}
		const user = (cwd: string, id: string) => supervisor.workspaceUser(place("desk", cwd), id);
		// Archived ones too, because they have no other folder to come back to.
		archived.add("fork");
		expect(await user("C:\\app\\.worktrees\\fix", "owner")).toBe("another conversation uses it");
		expect(await user("C:\\app\\.worktrees\\fix-2", "next")).toBeUndefined();
	});

	test("keeps the worktree while a conversation's checkout cannot be read", async () => {
		const { supervisor, archived, log, conversation } = await setup();
		const { cwd } = await prepareBranchWorkspace(repo, "feature");
		await conversation("owner", cwd, true);
		const other = await conversation("other", repo, false);
		const record = join(other.replace(/\.jsonl$/u, ""), "active-workspace.json");
		await mkdir(dirname(record), { recursive: true });
		await writeFile(record, "{");
		archived.add("owner");
		await supervisor.sweepWorkspaces();
		expect(log).toEqual([{ event: "kept", reason: "not every conversation could be read" }]);
		expect(existsSync(cwd)).toBe(true);
	});

	test("one sweep removes one worktree, and none that is open or not owned", async () => {
		const { supervisor, archived, conversation } = await setup();
		const cwds: Record<string, string> = {};
		for (const name of ["first", "second", "open"]) {
			cwds[name] = (await prepareBranchWorkspace(repo, name)).cwd;
			await conversation(name, cwds[name], true);
		}
		const manual = join(repo, ".worktrees", "manual");
		git(repo, "worktree", "add", "-b", "manual", manual);
		await conversation("manual", manual, true);
		for (const name of ["first", "second", "manual"]) archived.add(name);
		const left = () => ["first", "second"].filter((name) => existsSync(cwds[name] ?? "")).length;
		await supervisor.sweepWorkspaces();
		expect(left()).toBe(1);
		await supervisor.sweepWorkspaces();
		await supervisor.sweepWorkspaces();
		expect(left()).toBe(0);
		expect(existsSync(cwds.open ?? "")).toBe(true);
		expect(existsSync(manual)).toBe(true);
	});

	test("a worktree made by hand where a removed one stood is not owned", async () => {
		const { store, supervisor, archived, conversation } = await setup();
		const { cwd } = await prepareBranchWorkspace(repo, "feature");
		const path = await conversation("owner", cwd, true);
		archived.add("owner");
		git(repo, "worktree", "remove", "--force", cwd);
		await Bun.sleep(20);
		git(repo, "worktree", "add", cwd, "feature");
		await supervisor.sweepWorkspaces();
		expect(existsSync(cwd)).toBe(true);
		expect(await store.readOwnedWorkspace(path)).toBeUndefined();
		expect(await validateWorktreeTarget(repo, cwd)).toMatchObject({ cwd });
	});
});
