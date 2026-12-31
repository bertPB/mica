import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { TurnUsageRecord } from "@mica/protocol";
import { type DispatchContext, dispatch } from "../dispatch.ts";
import { previewRevert, type RevertTarget, revertTurn } from "./revert.ts";
import { captureWorktree } from "./worktree-snapshot.ts";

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

function recordWith(checkpoint?: TurnUsageRecord["checkpoint"]): TurnUsageRecord {
	return {
		turnId: "t1",
		sessionId: "s1",
		cwd: root,
		startedAt: 1,
		endedAt: 2,
		...(checkpoint ? { checkpoint } : {}),
	};
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-revert-"));
	await git("init", "-q", ".");
	await writeFile(join(root, "app.ts"), "before\n");
	await writeFile(join(root, "doomed.ts"), "doomed\n");
	await git("add", "-A");
	await git("commit", "-qm", "base");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("previewRevert", () => {
	test("lists what the turn changed, and how", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");
		await writeFile(join(root, "added.ts"), "new\n");
		await rm(join(root, "doomed.ts"));

		const preview = await previewRevert(recordWith({ before }), { cwd: root });
		expect(preview.available).toBe(true);
		expect(preview.files.map((file) => `${file.status} ${file.path}`).sort()).toEqual([
			"added added.ts",
			"deleted doomed.ts",
			"modified app.ts",
		]);
	});

	/*
	 * The one thing a person has to see. A file touched after the turn finished is
	 * work the agent did not do, and reverting throws it away.
	 */
	test("marks a file that changed after the turn finished", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "the turn wrote this\n");
		const after = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "and then I did\n");

		const preview = await previewRevert(recordWith({ before, after }), { cwd: root });
		expect(preview.files).toEqual([{ path: "app.ts", status: "modified", changedSince: true }]);
	});

	test("leaves the flag off for a file only the turn touched", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "the turn wrote this\n");
		const after = (await captureWorktree(root)) ?? "";

		const preview = await previewRevert(recordWith({ before, after }), { cwd: root });
		expect(preview.files[0]?.changedSince).toBe(false);
	});

	test("says a turn with no checkpoint cannot be reverted", async () => {
		const preview = await previewRevert(recordWith(), { cwd: root });
		expect(preview.available).toBe(false);
		expect(preview.reason ?? "").toContain("git repository");
	});

	test("only promises to rewind the conversation when it can", async () => {
		const before = (await captureWorktree(root)) ?? "";
		const withoutAnchor = await previewRevert(recordWith({ before }), { cwd: root });
		expect(withoutAnchor.rewindsConversation).toBe(false);

		const target: RevertTarget = {
			cwd: root,
			branch: async () => ({ cancelled: false, text: "" }),
		};
		const withAnchor = await previewRevert(recordWith({ before, anchor: "e1" }), target);
		expect(withAnchor.rewindsConversation).toBe(true);
	});
});

describe("revertTurn", () => {
	test("puts the files back and rewinds the conversation", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");
		await writeFile(join(root, "added.ts"), "new\n");
		await rm(join(root, "doomed.ts"));

		const rewound: string[] = [];
		const result = await revertTurn(recordWith({ before, anchor: "e1" }), {
			cwd: root,
			branch: async (entryId) => {
				rewound.push(entryId);
				return { cancelled: false, text: "the question" };
			},
		});
		if ("error" in result) throw new Error(result.error);

		expect(await readFile(join(root, "app.ts"), "utf8")).toBe("before\n");
		expect(await readFile(join(root, "doomed.ts"), "utf8")).toBe("doomed\n");
		expect(await readFile(join(root, "added.ts"), "utf8").catch(() => "gone")).toBe("gone");
		expect(rewound).toEqual(["e1"]);
		expect(result.conversationRewound).toBe(true);
	});

	/*
	 * The opposite of what this used to assert. Reverting took a snapshot of the
	 * directory first and handed back its id so the revert could be undone, and nothing
	 * ever used it: every revert paid for a capture that was thrown away. Reverting
	 * exists to make the work go, and branching is the verb for keeping it.
	 */
	test("keeps nothing to undo itself with", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");

		const result = await revertTurn(recordWith({ before }), { cwd: root });
		if ("error" in result) throw new Error(result.error);

		expect(Object.keys(result)).not.toContain("undoCapture");
	});

	test("restores only the files it was given", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");
		await writeFile(join(root, "mine.ts"), "my own work\n");

		const result = await revertTurn(recordWith({ before }), { cwd: root }, { paths: ["app.ts"] });
		if ("error" in result) throw new Error(result.error);
		expect(await readFile(join(root, "app.ts"), "utf8")).toBe("before\n");
		expect(await readFile(join(root, "mine.ts"), "utf8")).toBe("my own work\n");
	});

	test("leaves the conversation alone when asked to", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");
		let rewound = false;
		const result = await revertTurn(
			recordWith({ before, anchor: "e1" }),
			{
				cwd: root,
				branch: async () => {
					rewound = true;
					return { cancelled: false, text: "" };
				},
			},
			{ filesOnly: true },
		);
		if ("error" in result) throw new Error(result.error);
		expect(rewound).toBe(false);
		expect(result.conversationRewound).toBe(false);
	});

	/*
	 * A refusal is not a rewind. The child says no while a turn is still running, and
	 * the files have already been put back by then, so calling it rewound would leave
	 * the transcript describing work that no longer exists.
	 */
	test("does not claim a rewind the child refused", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");

		const result = await revertTurn(recordWith({ before, anchor: "e1" }), {
			cwd: root,
			branch: async () => ({ cancelled: true, text: "" }),
		});
		if ("error" in result) throw new Error(result.error);

		expect(result.conversationRewound).toBe(false);
		expect(await readFile(join(root, "app.ts"), "utf8")).toBe("before\n");
	});

	test("hands back the question the child returned", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");

		const result = await revertTurn(recordWith({ before, anchor: "e1" }), {
			cwd: root,
			branch: async () => ({ cancelled: false, text: "what was asked" }),
		});
		if ("error" in result) throw new Error(result.error);

		expect(result.promptText).toBe("what was asked");
	});

	/*
	 * Files first on purpose. If the rewind fails the files are already back, and
	 * saying so is more use than an error that hides what did happen.
	 */
	test("keeps the restored files when the rewind fails", async () => {
		const before = (await captureWorktree(root)) ?? "";
		await writeFile(join(root, "app.ts"), "after\n");

		const result = await revertTurn(recordWith({ before, anchor: "e1" }), {
			cwd: root,
			branch: async () => {
				throw new Error("session gone");
			},
		});
		if ("error" in result) throw new Error(result.error);
		expect(result.conversationRewound).toBe(false);
		expect(await readFile(join(root, "app.ts"), "utf8")).toBe("before\n");
	});

	test("refuses a turn with no checkpoint", async () => {
		const result = await revertTurn(recordWith(), { cwd: root });
		expect("error" in result && result.error).toContain("nothing to put back");
	});
});

describe("revert dispatch", () => {
	const preview = { command: "previewRevert", sessionId: "s1", turnId: "t1" } as const;
	const apply = { ...preview, command: "revertTurn" } as const;

	test("validates after a queued switch and does not restore or rewind either checkout", async () => {
		const checkout = join(root, "other");
		await git("worktree", "add", "--detach", checkout);
		const record = recordWith({ before: (await captureWorktree(root)) ?? "", anchor: "e1" });
		await writeFile(join(root, "app.ts"), "after\n");
		let cwd = root;
		let attaches = 0;
		let finishSwitch!: () => void;
		const switched = new Promise<void>((resolve) => {
			finishSwitch = () => {
				cwd = checkout;
				resolve();
			};
		});
		const ctx = {
			store: { find: async () => ({ cwd }) },
			turnUsage: { read: async () => [record] },
			supervisor: {
				get: () => null,
				attach: async () => {
					attaches += 1;
				},
				withSessionOperation: <T>(_id: string, run: () => Promise<T>) => switched.then(run),
			},
		} as unknown as DispatchContext;
		const applying = dispatch(apply, ctx);
		finishSwitch();
		await expect(applying).rejects.toMatchObject({
			code: "invalid_request",
			message: expect.stringContaining("different checkout"),
		});
		await expect(dispatch(preview, ctx)).resolves.toMatchObject({
			available: false,
			files: [],
			rewindsConversation: false,
			reason: expect.stringContaining("different checkout"),
		});
		expect(await readFile(join(root, "app.ts"), "utf8")).toBe("after\n");
		expect(await readFile(join(checkout, "app.ts"), "utf8")).toBe("before\n");
		expect(attaches).toBe(0);
	});

	test("allows a recorded subdirectory and a symlink to the same checkout", async () => {
		const subdir = join(root, "subdir");
		const alias = join(root, "alias");
		await mkdir(subdir);
		await symlink(root, alias);
		const path = join(subdir, "app.ts");
		await writeFile(path, "before\n");
		const record = {
			...recordWith({ before: (await captureWorktree(subdir)) ?? "", anchor: "e1" }),
			cwd: subdir,
		};
		await writeFile(path, "after\n");
		let operations = 0;
		const ctx = {
			turnUsage: { read: async () => [record] },
			supervisor: {
				get: () => ({ cwd: alias, branch: async () => ({ cancelled: false, text: "prompt" }) }),
				assertCommandAllowed: () => {},
				touch: () => {},
				withSessionOperation: <T>(_id: string, run: () => Promise<T>) => {
					expect(++operations).toBe(1);
					return run();
				},
			},
		} as unknown as DispatchContext;

		await expect(dispatch(preview, ctx)).resolves.toMatchObject({ available: true });
		await expect(dispatch(apply, ctx)).resolves.toMatchObject({ conversationRewound: true });
		expect(operations).toBe(1);
		expect(await readFile(path, "utf8")).toBe("before\n");
	});
});
