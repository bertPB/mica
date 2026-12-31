import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PcRunResult } from "@mica/protocol";
import { PcFixture } from "./pc-fixture.ts";
import {
	createPcWorktree,
	type PcGit,
	pcFolderNames,
	pcGit,
	type RemovedWorktree,
	removePcWorktree,
	restorePcWorktree,
} from "./worktree.ts";

const folder = "C:/it's a repo";
let pc: PcFixture;
let repo: string;
let git: PcGit;

const shell = (exitCode: number, output: string): PcRunResult => ({
	status: "ok",
	op: "shell",
	exitCode,
	output,
	truncated: false,
	durationMs: 1,
});

const gitIn = (path: string, ...args: string[]) =>
	execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
		encoding: "utf8",
	});
const local = (...args: string[]) => gitIn(repo, ...args);

beforeEach(() => {
	pc = new PcFixture(mkdtempSync(join(tmpdir(), "pc-worktree-")));
	repo = pc.path(folder);
	mkdirSync(repo);
	local("init", "-q", "-b", "main");
	writeFileSync(join(repo, ".gitignore"), "/.worktrees/\nnode_modules/\n.env\n");
	local("add", "-A");
	local("commit", "-qm", "first");
	git = pcGit(pc.run, "C:\\repo");
});
afterEach(() => rmSync(pc.drive, { recursive: true, force: true }));

const create = (name: string, base?: string) =>
	createPcWorktree(git, pcFolderNames(pc.run), folder, base, name);

test("a thread gets a worktree of its own, with a name nothing has yet", async () => {
	expect(await create("fix-totals")).toBe(`${folder}/.worktrees/fix-totals`);
	expect(await create("fix-totals")).toBe(`${folder}/.worktrees/fix-totals-2`);
	mkdirSync(join(repo, ".worktrees/Left-over"));
	expect(await create("left-over")).toBe(`${folder}/.worktrees/left-over-2`);
	expect(local("branch", "--format=%(refname:short)").split("\n")).toEqual([
		"fix-totals",
		"fix-totals-2",
		"left-over",
		"main",
		"",
	]);
	await expect(create("a", "gone")).rejects.toThrow("base branch does not exist: gone");
});

test("a folder without a repository, or a PC without git, has no worktree to make", async () => {
	const names = pcFolderNames(pc.run);
	expect(await createPcWorktree(git, names, "C:/", undefined, "a")).toBeUndefined();
	const without = pcGit(async () => shell(127, ""), "C:\\repo");
	expect(await createPcWorktree(without, async () => [], folder, undefined, "a")).toBeUndefined();
});

test("a PC that does not answer is not taken for a missing branch", async () => {
	const away = pcGit(async () => ({ status: "error", message: "PC disconnected" }), "C:\\repo");
	await expect(createPcWorktree(away, async () => [], folder, undefined, "a")).rejects.toThrow(
		"PC disconnected",
	);
});

/** A worktree with one commit, which is merged. */
async function merged(name: string) {
	const target = (await create(name)) ?? "";
	const path = pc.path(target);
	writeFileSync(join(path, `${name}.txt`), "work");
	gitIn(path, "add", "-A");
	gitIn(path, "commit", "-qm", name);
	local("merge", "-q", name);
	const file = join(path, `${name}.txt`);
	return { target: target.replaceAll("/", "\\"), path, file };
}

test("an archived thread's worktree goes only when nothing in it would be missed", async () => {
	const { target, path, file } = await merged("fix");
	const claim = mock(async () => true);
	const remove = () => removePcWorktree(git, folder, target, undefined, claim);
	const kept = async (put: () => void, undo: () => void) => {
		put();
		expect(await remove()).toBeUndefined();
		undo();
	};
	const env = join(path, ".env");
	await kept(
		() => writeFileSync(env, "SECRET=1"),
		() => rmSync(env),
	);
	await kept(
		() => writeFileSync(join(path, "new.txt"), ""),
		() => rmSync(join(path, "new.txt")),
	);
	const hide = (flag: string) => gitIn(path, "update-index", flag, "fix.txt");
	writeFileSync(file, "only here");
	for (const [flag, undo] of [
		["--skip-worktree", "--no-skip-worktree"],
		["--assume-unchanged", "--no-assume-unchanged"],
	] as const)
		await kept(
			() => hide(flag),
			() => hide(undo),
		);
	writeFileSync(file, "work");
	await kept(
		() => gitIn(path, "commit", "-q", "--allow-empty", "-m", "unmerged"),
		() => gitIn(path, "reset", "-q", "--hard", "HEAD~"),
	);
	expect(claim).not.toHaveBeenCalled();
	claim.mockResolvedValueOnce(false);
	expect(await remove()).toBeUndefined();
	claim.mockImplementationOnce(async () => {
		writeFileSync(join(path, "late.txt"), "");
		return true;
	});
	expect(await remove()).toBeUndefined();
	rmSync(join(path, "late.txt"));
	expect(existsSync(file)).toBe(true);

	mkdirSync(join(path, "node_modules/a"), { recursive: true });
	writeFileSync(join(path, "node_modules/a/index.js"), "");
	const removed = await remove();
	expect(removed).toMatchObject({ branch: "fix", finished: true });
	expect(readdirSync(join(repo, ".worktrees"))).toEqual([]);
	expect(await removePcWorktree(git, folder, folder, undefined, async () => true)).toBeUndefined();
	expect(existsSync(join(repo, ".gitignore"))).toBe(true);

	if (!removed) throw new Error("not removed");
	await restorePcWorktree(git, folder, target, removed);
	expect(gitIn(path, "branch", "--show-current")).toBe("fix\n");
	await remove();
	// A branch that was merged is often deleted before its thread comes back.
	local("branch", "-D", "fix");
	await restorePcWorktree(git, folder, target, removed);
	expect(existsSync(file)).toBe(true);
});

type Cut = [step: string, meanwhile: (run: () => Promise<unknown>, name: string) => unknown];

/** Git on a PC that is gone from its first `step` on. */
const cutOff = ([step, meanwhile]: Cut, name: string) =>
	pcGit(async (operation) => {
		if (operation.op !== "shell" || !operation.command.includes(`'worktree' '${step}'`))
			return pc.run(operation);
		await meanwhile(() => pc.run(operation), name);
		return { status: "error", message: "PC disconnected" };
	}, folder);

/** Deletes a file from the worktree that is on its way out. */
const lose = (file: string) => (_run: unknown, name: string) => {
	const root = join(repo, ".worktrees");
	const leaving = readdirSync(root).find((dir) => dir.startsWith(`${name}.removed-`)) ?? "";
	rmSync(join(root, leaving, file || `${name}.txt`));
};

test("a removal that is cut off can be undone from wherever it got, and finished later", async () => {
	const cuts: Cut[] = [
		["move", () => {}],
		["move", (run) => run()],
		["remove", () => {}],
		["remove", (run) => run()],
		["remove", lose("")],
		["remove", lose(".git")],
	];
	for (const [index, cut] of cuts.entries()) {
		const name = `fix-${index}`;
		const { target, path, file } = await merged(name);
		let kept: RemovedWorktree | undefined;
		const remove = (using: PcGit) =>
			removePcWorktree(using, folder, target, kept, async (removed) => {
				kept = removed;
				return true;
			});
		await expect(remove(cutOff(cut, name))).rejects.toThrow("PC disconnected");
		if (!kept) throw new Error("nothing was kept");
		await restorePcWorktree(git, folder, target, kept);
		expect(existsSync(file)).toBe(true);
		expect(gitIn(path, "status", "-b", "--porcelain")).toBe(`## ${name}\n`);

		kept = undefined;
		await expect(remove(cutOff(cut, name))).rejects.toThrow("PC disconnected");
		expect(await remove(git)).toMatchObject({ branch: name, finished: true });
		expect(readdirSync(join(repo, ".worktrees"))).toEqual([]);
	}
});

test("a worktree git was stopped in before its folder existed can still be restored", async () => {
	const { target, path, file } = await merged("fix");
	const removed = { commit: local("rev-parse", "fix").trim(), branch: "fix" };
	local("worktree", "lock", "--reason", "initializing", path);
	rmSync(path, { recursive: true });
	await restorePcWorktree(git, folder, target, removed);
	expect(existsSync(file)).toBe(true);
	expect(gitIn(path, "branch", "--show-current")).toBe("fix\n");
});

test("a restore that is stopped halfway starts over", async () => {
	const { target, path, file } = await merged("fix");
	const removed = await removePcWorktree(git, folder, target, undefined, async () => true);
	if (!removed) throw new Error("not removed");
	const stopped = cutOff(
		[
			"add",
			async (run) => {
				await run();
				rmSync(file);
				// What git leaves behind when it is killed during a checkout.
				local("worktree", "lock", "--reason", "initializing", path);
			},
		],
		"fix",
	);
	await expect(restorePcWorktree(stopped, folder, target, removed)).rejects.toThrow(
		"PC disconnected",
	);
	// And stopped once more while it cleared that away.
	rmSync(join(path, ".git"));
	await restorePcWorktree(git, folder, target, removed);
	expect(readdirSync(join(repo, ".worktrees"))).toEqual(["fix"]);
	expect(existsSync(file)).toBe(true);
	expect(gitIn(path, "branch", "--show-current")).toBe("fix\n");
	expect(local("worktree", "list", "--porcelain")).not.toContain("locked");
});

test("arguments reach git as they are, whatever quotes they hold", async () => {
	const commands: string[] = [];
	const spy = pcGit(async (operation) => {
		if (operation.op === "shell") commands.push(operation.command);
		return shell(0, "mica:stdout\r\nfine\r\n");
	}, "C:\\repo");
	expect(await spy("C:\\it's", ["a", "b\u2019c"])).toBe("fine\n");
	expect(commands[0]).toContain("& git -C 'C:\\it''s' 'a' 'b\u2019\u2019c'");
});
