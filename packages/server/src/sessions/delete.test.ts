import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MicaError } from "@mica/protocol";
import { sessionScratchDir } from "../subagents/transcript.ts";
import { deletedSessionsPath, readDeletedSessions } from "../usage/deleted-sessions.ts";
import {
	deleteConversation,
	deleteHelperTranscripts,
	deleteSessionFiles,
	deleteTaskDirectory,
	remainsOf,
} from "./delete.ts";

const roots: string[] = [];

async function sessionsRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "mica-delete-"));
	roots.push(root);
	await mkdir(join(root, "proj"), { recursive: true });
	return root;
}

/** A session file with a companions directory holding a helper and an artifact. */
async function fullSession(
	root: string,
	name: string,
): Promise<{ transcript: string; companions: string }> {
	const transcript = join(root, "proj", `${name}.jsonl`);
	const companions = join(root, "proj", name);
	await writeFile(transcript, '{"type":"message"}\n');
	await mkdir(join(companions, "local"), { recursive: true });
	await writeFile(join(companions, "Helper.jsonl"), '{"type":"message"}\n');
	await writeFile(join(companions, "local", "plan.md"), "# plan\n");
	return { transcript, companions };
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("deleting a conversation records its usage and helper usage", async () => {
	const root = await sessionsRoot();
	const path = join(root, "proj", "main.jsonl");
	const helper = join(root, "proj", "helper.jsonl");
	for (const [file, id] of [
		[path, "main"],
		[helper, "helper"],
	] as const) {
		await writeFile(
			file,
			[
				JSON.stringify({ type: "session", id, cwd: root }),
				JSON.stringify({
					type: "message",
					timestamp: new Date().toISOString(),
					message: {
						provider: "anthropic",
						model: "opus",
						usage: { input: 2, output: 3, cost: { total: 1 } },
					},
				}),
			].join("\n"),
		);
	}
	const usagePath = deletedSessionsPath(root);
	await deleteConversation({
		sessionsRoot: root,
		summary: { path, id: "main", cwd: root, title: "Main" },
		helpers: [helper],
		usagePath,
	});
	expect(existsSync(path)).toBe(false);
	expect(existsSync(helper)).toBe(false);
	expect(
		(await readDeletedSessions(usagePath))
			.flatMap((record) => record.rows)
			.sort((a, b) => a.sessionId.localeCompare(b.sessionId)),
	).toMatchObject([
		{ sessionId: "helper", cost: 1 },
		{ sessionId: "main", title: "Main", cost: 1 },
	]);
});

test("recording failure leaves the transcript and companions intact", async () => {
	const root = await sessionsRoot();
	const path = join(root, "proj", "failure.jsonl");
	await writeFile(
		path,
		[
			JSON.stringify({ type: "session", id: "failure", cwd: root }),
			JSON.stringify({
				type: "message",
				timestamp: new Date().toISOString(),
				message: {
					provider: "anthropic",
					model: "opus",
					usage: { input: 1, output: 1, cost: { total: 1 } },
				},
			}),
		].join("\n"),
	);
	await mkdir(path.slice(0, -6));
	await expect(deleteSessionFiles(root, { path }, root)).rejects.toThrow(
		"could not preserve session usage",
	);
	expect(existsSync(path)).toBe(true);
	expect(existsSync(path.slice(0, -6))).toBe(true);
});

describe("remainsOf", () => {
	test("names the transcript and the directory beside it", async () => {
		const root = await sessionsRoot();
		const remains = remainsOf(root, { path: join(root, "proj", "s1.jsonl") });
		expect(remains.transcript).toBe(join(root, "proj", "s1.jsonl"));
		expect(remains.companions).toBe(join(root, "proj", "s1"));
	});

	test("refuses a path outside the sessions root", async () => {
		const root = await sessionsRoot();
		expect(() => remainsOf(root, { path: "/etc/passwd.jsonl" })).toThrow(MicaError);
		expect(() => remainsOf(root, { path: `${root}-sibling/proj/s1.jsonl` })).toThrow(MicaError);
	});

	test("refuses the sessions root itself", async () => {
		const root = await sessionsRoot();
		// Stripping `.jsonl` from `<root>.jsonl` yields the root, and deleting that
		// recursively would take every session on the machine.
		expect(() => remainsOf(root, { path: `${root}.jsonl` })).toThrow(MicaError);
	});

	test("refuses a path that is not a transcript", async () => {
		const root = await sessionsRoot();
		// Without the extension there is nothing to strip, so "companions" would be
		// the file itself — removed recursively instead of as one file.
		expect(() => remainsOf(root, { path: join(root, "proj") })).toThrow(MicaError);
		expect(() => remainsOf(root, { path: join(root, "proj", "s1.json") })).toThrow(MicaError);
	});
});

describe("deleteSessionFiles", () => {
	test("removes the transcript and everything beside it", async () => {
		const root = await sessionsRoot();
		const { transcript, companions } = await fullSession(root, "s1");

		await deleteSessionFiles(root, { path: transcript });

		expect(existsSync(transcript)).toBe(false);
		expect(existsSync(companions)).toBe(false);
	});

	test("removes a session from any configured root", async () => {
		const root = await sessionsRoot();
		const extraRoot = await sessionsRoot();
		const { transcript, companions } = await fullSession(extraRoot, "legacy");

		await deleteSessionFiles([root, extraRoot], { path: transcript });

		expect(existsSync(transcript)).toBe(false);
		expect(existsSync(companions)).toBe(false);
	});

	test("leaves other sessions in the same project alone", async () => {
		const root = await sessionsRoot();
		const keep = await fullSession(root, "keep");
		const drop = await fullSession(root, "drop");

		await deleteSessionFiles(root, { path: drop.transcript });

		expect(existsSync(keep.transcript)).toBe(true);
		expect(existsSync(join(keep.companions, "local", "plan.md"))).toBe(true);
	});

	test("a session that never delegated has no companions, which is not an error", async () => {
		const root = await sessionsRoot();
		const transcript = join(root, "proj", "bare.jsonl");
		await writeFile(transcript, '{"type":"message"}\n');

		await deleteSessionFiles(root, { path: transcript });

		expect(existsSync(transcript)).toBe(false);
	});

	test("deleting a session that is already gone is not an error", async () => {
		const root = await sessionsRoot();
		await deleteSessionFiles(root, { path: join(root, "proj", "never-existed.jsonl") });
	});

	test("a linked companions directory loses the link, not the target", async () => {
		const root = await sessionsRoot();
		const outside = join(root, "not-a-session");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "keep.txt"), "keep me\n");

		const transcript = join(root, "proj", "linked.jsonl");
		await writeFile(transcript, '{"type":"message"}\n');
		await symlink(outside, join(root, "proj", "linked"));

		await deleteSessionFiles(root, { path: transcript });

		expect(existsSync(join(root, "proj", "linked"))).toBe(false);
		expect(existsSync(join(outside, "keep.txt"))).toBe(true);
	});

	test("refuses before deleting anything when the path is outside the root", async () => {
		const root = await sessionsRoot();
		const { transcript } = await fullSession(root, "s1");

		await expect(
			deleteSessionFiles(join(root, "proj", "s1"), { path: transcript }),
		).rejects.toThrow(MicaError);
		expect(existsSync(transcript)).toBe(true);
	});
});

describe("deleteHelperTranscripts", () => {
	/*
	 * A helper writes a session file of its own and nothing ever removed one. They are
	 * kept out of the sidebar, so leaving them behind leaves litter nobody can find.
	 */
	test("removes each helper and its companions", async () => {
		const root = await sessionsRoot();
		const one = await fullSession(root, "helper-1");
		const two = await fullSession(root, "helper-2");

		const removed = await deleteHelperTranscripts(root, [one.transcript, two.transcript]);

		expect(removed).toEqual({ deleted: 2, kept: 0 });
		expect(existsSync(one.transcript)).toBe(false);
		expect(existsSync(one.companions)).toBe(false);
		expect(existsSync(two.transcript)).toBe(false);
	});

	/*
	 * A helper can sit in a root this server only reads. Refusing the whole delete
	 * over one of those would keep a conversation alive because of a file nobody can
	 * remove, so it is counted and left alone.
	 */
	test("keeps a helper outside the sessions root, and still deletes the rest", async () => {
		const root = await sessionsRoot();
		const readOnly = await sessionsRoot();
		const mine = await fullSession(root, "helper-1");
		const theirs = await fullSession(readOnly, "helper-2");

		const removed = await deleteHelperTranscripts(root, [theirs.transcript, mine.transcript]);

		expect(removed).toEqual({ deleted: 1, kept: 1 });
		expect(existsSync(mine.transcript)).toBe(false);
		expect(existsSync(theirs.transcript)).toBe(true);
	});

	test("a helper that is already gone is not a failure", async () => {
		const root = await sessionsRoot();
		const removed = await deleteHelperTranscripts(root, [join(root, "proj", "never.jsonl")]);
		expect(removed).toEqual({ deleted: 1, kept: 0 });
	});
});

describe("deleteTaskDirectory", () => {
	test("removes the scratch directory, and a missing one is ordinary", async () => {
		const root = await sessionsRoot();
		const scratch = join(root, "scratch", "tasks");
		await mkdir(scratch, { recursive: true });
		await writeFile(join(scratch, "agent-1.output"), '{"isSidechain":true}\n');

		await deleteTaskDirectory(join(root, "scratch"));
		expect(existsSync(join(root, "scratch"))).toBe(false);

		await deleteTaskDirectory(join(root, "never-existed"));
	});
});

describe("deleteConversation", () => {
	/*
	 * The scratch path is built from the conversation's own cwd and id, so a summary
	 * here carries both. `sessionScratchDir` puts it under the temp directory, which
	 * is why these use a cwd nothing else would encode to.
	 */
	const CWD = "/probe-delete-conversation";

	function summaryOf(transcript: string, id: string): { path: string; cwd: string; id: string } {
		return { path: transcript, cwd: CWD, id };
	}

	test("takes the conversation, its helpers and the scratch directory", async () => {
		const root = await sessionsRoot();
		const conversation = await fullSession(root, "s1");
		const helper = await fullSession(root, "helper-1");
		const scratch = sessionScratchDir(CWD, "s1");
		await mkdir(join(scratch, "tasks"), { recursive: true });
		await writeFile(join(scratch, "tasks", "agent-1.output"), '{"isSidechain":true}\n');

		const removed = await deleteConversation({
			sessionsRoot: root,
			summary: summaryOf(conversation.transcript, "s1"),
			helpers: [helper.transcript],
		});

		expect(removed).toEqual({ helpersDeleted: 1, helpersKept: 0, scratchKept: false });
		expect(existsSync(conversation.transcript)).toBe(false);
		expect(existsSync(conversation.companions)).toBe(false);
		expect(existsSync(helper.transcript)).toBe(false);
		expect(existsSync(scratch)).toBe(false);
	});

	test("a conversation with no helpers and no scratch directory deletes cleanly", async () => {
		const root = await sessionsRoot();
		const conversation = await fullSession(root, "s1");

		const removed = await deleteConversation({
			sessionsRoot: root,
			summary: summaryOf(conversation.transcript, "never-existed"),
			helpers: [],
		});

		expect(removed).toEqual({ helpersDeleted: 0, helpersKept: 0, scratchKept: false });
		expect(existsSync(conversation.transcript)).toBe(false);
	});

	/* A refusal on the conversation itself must stop before anything is removed. */
	test("refuses a conversation outside the root without touching its helpers", async () => {
		const root = await sessionsRoot();
		const elsewhere = await sessionsRoot();
		const outside = await fullSession(elsewhere, "s1");
		const helper = await fullSession(root, "helper-1");

		await expect(
			deleteConversation({
				sessionsRoot: root,
				summary: summaryOf(outside.transcript, "s1"),
				helpers: [helper.transcript],
			}),
		).rejects.toThrow(MicaError);
		expect(existsSync(outside.transcript)).toBe(true);
		expect(existsSync(helper.transcript)).toBe(true);
	});

	/*
	 * A header is read off disk, and a file in the sessions root can be written by the
	 * agent itself. An id that cannot name a directory must not stop the conversation
	 * being deleted, and must not be turned into a path either.
	 */
	test("deletes the conversation and keeps the scratch when the id names nowhere", async () => {
		const root = await sessionsRoot();
		const conversation = await fullSession(root, "s1");

		const removed = await deleteConversation({
			sessionsRoot: root,
			summary: summaryOf(conversation.transcript, ".."),
			helpers: [],
		});

		expect(removed.scratchKept).toBe(true);
		expect(existsSync(conversation.transcript)).toBe(false);
	});

	/*
	 * Once the transcript is gone the caller has to be able to announce it. A scratch
	 * directory that will not go is reported, never thrown, or the sidebar keeps a row
	 * for a conversation that is already deleted.
	 */
	test("reports a scratch directory it could not remove rather than failing", async () => {
		const root = await sessionsRoot();
		const conversation = await fullSession(root, "s2");
		const scratch = sessionScratchDir(CWD, "s2");
		await mkdir(scratch, { recursive: true });
		await writeFile(join(scratch, "held.output"), "held\n");
		/* A directory its parent will not let go of. */
		await chmod(join(scratch, ".."), 0o500);

		try {
			const removed = await deleteConversation({
				sessionsRoot: root,
				summary: summaryOf(conversation.transcript, "s2"),
				helpers: [],
			});
			expect(removed.scratchKept).toBe(true);
			expect(existsSync(conversation.transcript)).toBe(false);
		} finally {
			await chmod(join(scratch, ".."), 0o700);
			await rm(scratch, { recursive: true, force: true });
		}
	});
});

test("root deletion removes workflow manifests, journals and scripts", async () => {
	const root = await sessionsRoot();
	const path = join(root, "proj", "workflow-root.jsonl");
	const id = "workflow-root";
	const scratch = sessionScratchDir(root, id);
	await mkdir(scratch, { recursive: true });
	await writeFile(path, JSON.stringify({ type: "session", id, cwd: root }));
	const files = [
		"wf_abcdef.workflow.jsonl",
		"wf_abcdef.workflow.jsonl.recovery.json",
		"wf_abcdef.js",
	];
	for (const file of files) await writeFile(join(scratch, file), "saved");
	await deleteConversation({ sessionsRoot: root, summary: { path, cwd: root, id }, helpers: [] });
	for (const file of files) expect(existsSync(join(scratch, file))).toBe(false);
});
