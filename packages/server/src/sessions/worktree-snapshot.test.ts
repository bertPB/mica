import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	captureWorktree,
	changesSince,
	MAX_CAPTURED_UNTRACKED_BYTES,
	restoreWorktree,
} from "./worktree-snapshot.ts";

const execFileAsync = promisify(execFile);

let root: string;

async function git(...args: string[]): Promise<void> {
	await execFileAsync("git", ["-C", root, ...args], {
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@t",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@t",
		},
	});
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-capture-test-"));
	await git("init", "-q", ".");
	await writeFile(join(root, ".gitignore"), "ignored/\n");
	await writeFile(join(root, "keep.ts"), "keep\n");
	await writeFile(join(root, "change.ts"), "before\n");
	await writeFile(join(root, "doomed.ts"), "doomed\n");
	await git("add", "-A");
	await git("commit", "-qm", "base");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("captureWorktree", () => {
	test("answers with a tree, and the same one when nothing moved", async () => {
		const first = await captureWorktree(root);
		expect(first).toMatch(/^[0-9a-f]{40}$/);
		expect(await captureWorktree(root)).toBe(first ?? "");
	});

	test("changes when a file does", async () => {
		const before = await captureWorktree(root);
		await writeFile(join(root, "change.ts"), "after\n");
		expect(await captureWorktree(root)).not.toBe(before ?? "");
	});

	test("skips a giant untracked file but keeps small new ones", async () => {
		const before = await captureWorktree(root);
		await writeFile(join(root, "core.1"), "");
		await truncate(join(root, "core.1"), MAX_CAPTURED_UNTRACKED_BYTES + 1);
		expect(await captureWorktree(root)).toBe(before ?? "");
		await writeFile(join(root, "fresh.ts"), "new\n");
		const changes = await changesSince(root, before ?? "");
		expect(changes).toEqual([{ path: "fresh.ts", status: "added" }]);
	});

	test("captures the whole repository from a subdirectory", async () => {
		await mkdir(join(root, "sub"));
		await writeFile(join(root, "top.ts"), "top\n");
		expect(await captureWorktree(join(root, "sub"))).toBe((await captureWorktree(root)) ?? "");
	});

	/* The one case an undo cannot be offered for, and it has to be recognisable. */
	test("answers with nothing outside a repository", async () => {
		const plain = await mkdtemp(join(tmpdir(), "mica-norepo-"));
		try {
			expect(await captureWorktree(plain)).toBeUndefined();
		} finally {
			await rm(plain, { recursive: true, force: true });
		}
	});

	test("sees a file git does not track yet", async () => {
		const before = await captureWorktree(root);
		await writeFile(join(root, "untracked.ts"), "new\n");
		expect(await captureWorktree(root)).not.toBe(before ?? "");
	});

	/* Skipping ignored files is what keeps a capture fast; it is also a real limit. */
	test("does not see a file git is told to ignore", async () => {
		const before = await captureWorktree(root);
		await mkdir(join(root, "ignored"), { recursive: true });
		await writeFile(join(root, "ignored", "build.js"), "output\n");
		expect(await captureWorktree(root)).toBe(before ?? "");
	});
});

describe("changesSince", () => {
	test("names what a turn did, and how", async () => {
		const capture = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "change.ts"), "after\n");
		await writeFile(join(root, "created.ts"), "new\n");
		await rm(join(root, "doomed.ts"));

		const changes = await changesSince(root, capture);
		expect(changes.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
			{ path: "change.ts", status: "modified" },
			{ path: "created.ts", status: "added" },
			{ path: "doomed.ts", status: "deleted" },
		]);
	});

	test("says nothing changed when nothing did", async () => {
		const capture = (await captureWorktree(root)) ?? "";
		expect(await changesSince(root, capture)).toEqual([]);
	});

	test("leaves the working directory alone while looking", async () => {
		const capture = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "change.ts"), "after\n");
		await changesSince(root, capture);
		expect(await readFile(join(root, "change.ts"), "utf8")).toBe("after\n");
	});
});

describe("restoreWorktree", () => {
	test("puts back exactly what was there", async () => {
		const capture = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "change.ts"), "after\n");
		await writeFile(join(root, "created.ts"), "new\n");
		await rm(join(root, "doomed.ts"));

		const restored = await restoreWorktree(root, capture);
		expect(restored).toHaveLength(3);
		expect(await readFile(join(root, "change.ts"), "utf8")).toBe("before\n");
		expect(await readFile(join(root, "doomed.ts"), "utf8")).toBe("doomed\n");
		expect(await readFile(join(root, "created.ts"), "utf8").catch(() => "gone")).toBe("gone");
		// The capture is the definition of done: the tree has to match it again.
		expect(await captureWorktree(root)).toBe(capture);
	});

	test("brings a file back into a directory the turn deleted", async () => {
		await mkdir(join(root, "nested"), { recursive: true });
		await writeFile(join(root, "nested", "deep.ts"), "deep\n");
		const capture = (await captureWorktree(root)) ?? "";
		await rm(join(root, "nested"), { recursive: true });

		await restoreWorktree(root, capture);
		expect(await readFile(join(root, "nested", "deep.ts"), "utf8")).toBe("deep\n");
	});

	test("restores only the files it was asked for", async () => {
		const capture = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "change.ts"), "after\n");
		await writeFile(join(root, "keep.ts"), "edited by hand\n");

		await restoreWorktree(root, capture, ["change.ts"]);
		expect(await readFile(join(root, "change.ts"), "utf8")).toBe("before\n");
		// Left alone, which is what makes a preview worth showing before a restore.
		expect(await readFile(join(root, "keep.ts"), "utf8")).toBe("edited by hand\n");
	});

	test("touches nothing when the turn changed nothing", async () => {
		const capture = (await captureWorktree(root)) ?? "";
		expect(await restoreWorktree(root, capture)).toEqual([]);
	});

	test("keeps bytes exactly, including a file with no trailing newline", async () => {
		await writeFile(join(root, "exact.bin"), Buffer.from([0x00, 0x01, 0xff, 0x0a, 0x41]));
		await writeFile(join(root, "nonewline.ts"), "no newline at end");
		const capture = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "exact.bin"), "clobbered");
		await writeFile(join(root, "nonewline.ts"), "clobbered");

		await restoreWorktree(root, capture);
		expect([...(await readFile(join(root, "exact.bin")))]).toEqual([0x00, 0x01, 0xff, 0x0a, 0x41]);
		expect(await readFile(join(root, "nonewline.ts"), "utf8")).toBe("no newline at end");
	});
});
