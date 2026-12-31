import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findRepo, mainCheckoutFrom, RepoLookup } from "./repo.ts";

describe("reading a worktree's .git file", () => {
	test("the main checkout and the worktree name are both recovered", () => {
		expect(
			mainCheckoutFrom("gitdir: /home/you/Projects/openchamber/.git/worktrees/oh-my-pi-5af145"),
		).toEqual({ root: "/home/you/Projects/openchamber", worktree: "oh-my-pi-5af145" });
	});

	test("trailing whitespace and a newline do not matter", () => {
		expect(mainCheckoutFrom("gitdir: /r/.git/worktrees/w\n")?.root).toBe("/r");
	});

	test("a submodule is not a worktree", () => {
		// Same file form, different relationship: a submodule is its own repository,
		// not another view of one, so it must not be folded into the parent.
		expect(mainCheckoutFrom("gitdir: /r/.git/modules/vendor/thing")).toBeNull();
	});

	test("anything that is not a gitdir line is refused", () => {
		expect(mainCheckoutFrom("")).toBeNull();
		expect(mainCheckoutFrom("ref: refs/heads/main")).toBeNull();
		expect(mainCheckoutFrom("gitdir:")).toBeNull();
	});
});

describe("finding the repository a directory sits in", () => {
	let root: string;

	test("a normal checkout is its own root, from any depth", async () => {
		root = await mkdtemp(join(tmpdir(), "mica-repo-"));
		const repo = join(root, "project");
		await mkdir(join(repo, ".git"), { recursive: true });
		await mkdir(join(repo, "src", "deep"), { recursive: true });

		expect((await findRepo(repo))?.root).toBe(repo);
		// A session started in a subdirectory belongs to the repo, not to itself.
		expect((await findRepo(join(repo, "src", "deep")))?.root).toBe(repo);
		expect((await findRepo(repo))?.worktree).toBeUndefined();

		await rm(root, { recursive: true, force: true });
	});

	test("a worktree resolves to the main checkout it belongs to", async () => {
		root = await mkdtemp(join(tmpdir(), "mica-repo-"));
		const main = join(root, "project");
		await mkdir(join(main, ".git", "worktrees", "feature"), { recursive: true });

		const worktree = join(root, "feature-checkout");
		await mkdir(worktree, { recursive: true });
		await writeFile(
			join(worktree, ".git"),
			`gitdir: ${join(main, ".git", "worktrees", "feature")}\n`,
		);

		const found = await findRepo(worktree);
		expect(found?.root).toBe(main);
		expect(found?.worktree).toBe("feature");

		await rm(root, { recursive: true, force: true });
	});

	test("a directory in no repository at all reports nothing", async () => {
		root = await mkdtemp(join(tmpdir(), "mica-norepo-"));
		// tmpdir is not inside a checkout; walking up must terminate rather than hang.
		expect(await findRepo(root)).toBeNull();
		await rm(root, { recursive: true, force: true });
	});

	test("an empty path is not a directory to search", async () => {
		expect(await findRepo("")).toBeNull();
	});
});

describe("remembering lookups", () => {
	test("a directory is walked once", async () => {
		let calls = 0;
		const lookup = new RepoLookup(async () => {
			calls += 1;
			return { root: "/r" };
		});
		expect((await lookup.of("/r/a"))?.root).toBe("/r");
		expect((await lookup.of("/r/a"))?.root).toBe("/r");
		expect(calls).toBe(1);
	});

	test("a directory in no repository is remembered too", async () => {
		// It will not become one, and re-walking to the filesystem root for every
		// session on every refresh is the cost this exists to avoid.
		let calls = 0;
		const lookup = new RepoLookup(async () => {
			calls += 1;
			return null;
		});
		expect(await lookup.of("/elsewhere")).toBeNull();
		expect(await lookup.of("/elsewhere")).toBeNull();
		expect(calls).toBe(1);
	});
});
