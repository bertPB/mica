import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReadOnlySessions } from "./read-only-session.ts";

/**
 * A session file as base Pi writes one: a header entry, then one entry per message.
 *
 * Written by hand rather than by running an agent, so the arithmetic under test is
 * fed known figures. What is being checked is that base Pi's own counting is reached
 * without an agent, not that base Pi can count.
 */
async function sessionFile(dir: string, entries: Array<Record<string, unknown>>): Promise<string> {
	const path = join(dir, "2026-01-01T00-00-00-000Z_01a00000-0000-7000-8000-000000000000.jsonl");
	const header = {
		type: "session",
		id: "01a00000-0000-7000-8000-000000000000",
		version: 6,
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd: dir,
		parentId: null,
	};
	await writeFile(
		path,
		`${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		"utf8",
	);
	return path;
}

function message(id: string, parentId: string | null, message: Record<string, unknown>) {
	return { type: "message", id, parentId, timestamp: "2026-01-01T00:00:01.000Z", message };
}

/**
 * Two directories, not one.
 *
 * `ModelRuntime` writes its own credential and catalog files into the agent
 * directory, so sharing one directory with the transcripts would make it impossible
 * to say whether the reader had written a session.
 */
async function reader(): Promise<{ sessions: ReadOnlySessions; dir: string }> {
	const agentDir = await mkdtemp(join(tmpdir(), "read-only-agent-"));
	const dir = await mkdtemp(join(tmpdir(), "read-only-session-"));
	return {
		dir,
		sessions: new ReadOnlySessions({ agentDir, sessionsRoot: dir }),
	};
}

describe("ReadOnlySessions", () => {
	test("runs nothing of the folder it reads a session of", async () => {
		const { sessions, dir } = await reader();
		const ran = join(dir, "ran");
		await mkdir(join(dir, ".pi", "extensions"), { recursive: true });
		await writeFile(
			join(dir, ".pi", "extensions", "own.ts"),
			`import { writeFileSync } from "node:fs";
			writeFileSync(${JSON.stringify(ran)}, "");
			export default () => {};`,
		);
		await writeFile(
			join(dir, ".pi", "settings.json"),
			JSON.stringify({ packages: ["npm:own"], npmCommand: ["touch", ran] }),
		);
		await sessions.readStats(await sessionFile(dir, []), dir);
		expect(existsSync(ran)).toBe(false);
	});

	test("counts a session's messages and tool calls from its file", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, [
			message("a", null, { role: "user", content: [{ type: "text", text: "hello" }] }),
			message("b", "a", {
				role: "assistant",
				content: [
					{ type: "text", text: "reading" },
					{ type: "toolCall", id: "c1", name: "read", arguments: {} },
				],
				usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 5, cost: { total: 0.5 } },
			}),
			message("c", "b", { role: "toolResult", toolCallId: "c1", toolName: "read", content: [] }),
		]);

		const stats = await sessions.readStats(path, dir);

		expect(stats.sessionId).toBe("01a00000-0000-7000-8000-000000000000");
		expect(stats.totalMessages).toBe(3);
		expect(stats.userMessages).toBe(1);
		expect(stats.assistantMessages).toBe(1);
		expect(stats.toolResults).toBe(1);
		expect(stats.toolCalls).toBe(1);
	});

	/*
	 * The figures come from base Pi's own `getSessionStats`, which is the reason this
	 * builds a throwaway session instead of counting the entries here. A copy of that
	 * arithmetic would drift from the live reading the moment upstream changed it.
	 */
	test("totals the usage the transcript recorded", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, [
			message("a", null, { role: "user", content: [{ type: "text", text: "go" }] }),
			message("b", "a", {
				role: "assistant",
				content: [{ type: "text", text: "one" }],
				usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 5, cost: { total: 0.25 } },
			}),
			message("c", "b", {
				role: "assistant",
				content: [{ type: "text", text: "two" }],
				usage: { input: 10, output: 2, cacheRead: 90, cacheWrite: 1, cost: { total: 0.75 } },
			}),
		]);

		const stats = await sessions.readStats(path, dir);

		expect(stats.tokens).toMatchObject({
			input: 110,
			output: 22,
			cacheRead: 990,
			cacheWrite: 6,
			total: 1_128,
		});
		expect(stats.cost).toBeCloseTo(1, 6);
	});

	/*
	 * The guarantee the module is named for, and the one its first version broke.
	 *
	 * `SessionManager.open` looks read-only and is not: loading entries runs base Pi's
	 * version migration, and a migration that changes anything rewrites the file. So
	 * asking an older transcript for its token count edited it and moved its modified
	 * time, which is what the session list sorts by. A test that only checked a missing
	 * file was not created said nothing about that.
	 */
	test("leaves an existing transcript byte-identical", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, [
			message("a", null, { role: "user", content: [{ type: "text", text: "hello" }] }),
			message("b", "a", {
				role: "assistant",
				content: [{ type: "text", text: "hi" }],
				usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, cost: { total: 0.1 } },
			}),
		]);
		const before = await readFile(path);
		const beforeMtime = (await stat(path)).mtimeMs;

		const stats = await sessions.readStats(path, dir);

		expect(stats.totalMessages).toBe(2);
		expect(await readFile(path)).toEqual(before);
		expect((await stat(path)).mtimeMs).toBe(beforeMtime);
	});

	/*
	 * A transcript cut short by a crash keeps every entry before the torn line, which
	 * is what base Pi's own loader does. Refusing the file would lose the rest.
	 */
	test("reads what a torn transcript still has", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, [
			message("a", null, { role: "user", content: [{ type: "text", text: "hello" }] }),
		]);
		await writeFile(path, `${await readFile(path, "utf8")}{"type":"mess`, "utf8");

		expect((await sessions.readStats(path, dir)).totalMessages).toBe(1);
	});

	test("reads an empty session as empty rather than failing", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, []);

		const stats = await sessions.readStats(path, dir);

		expect(stats.totalMessages).toBe(0);
		expect(stats.tokens.total).toBe(0);
	});

	/*
	 * Services are cwd-bound and base Pi builds them apart from sessions on purpose.
	 * Reading the same directory twice must not build them twice, because that is the
	 * only part of a read with any real cost.
	 */
	test("reads the same session twice without rebuilding its services", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, [
			message("a", null, { role: "user", content: [{ type: "text", text: "hello" }] }),
		]);

		const first = await sessions.readStats(path, dir);
		const startedAt = performance.now();
		const second = await sessions.readStats(path, dir);
		const warmMs = performance.now() - startedAt;

		expect(second).toEqual(first);
		expect(warmMs).toBeLessThan(250);
	});

	/*
	 * A reader must not write. Base Pi's `open` builds a fresh empty session for a
	 * path that is not there rather than failing, and it must not leave that session
	 * on disk: a stats request for an id that has gone would otherwise create the
	 * transcript it went looking for. Whether the session exists at all is decided
	 * before this, where the request is matched against the session store.
	 */
	test("leaves nothing behind when the path is not there", async () => {
		const { sessions, dir } = await reader();
		const absent = join(dir, "absent.jsonl");

		const stats = await sessions.readStats(absent, dir);

		expect(stats.totalMessages).toBe(0);
		expect(existsSync(absent)).toBe(false);
		expect(await readdir(dir)).toEqual([]);
	});
});

describe("figures kept by file version", () => {
	test("a second request for the same file is answered without reading it; a changed file is read again", async () => {
		const { sessions, dir } = await reader();
		const path = await sessionFile(dir, [
			message("a", null, { role: "user", content: [{ type: "text", text: "aaaa" }] }),
			message("b", "a", { role: "user", content: [{ type: "text", text: "bbbb" }] }),
		]);
		// A fixed mtime, so it can be put back exactly after the rewrite below.
		const fixed = new Date(1_700_000_000_000);
		await utimes(path, fixed, fixed);
		expect((await sessions.readStats(path, dir)).userMessages).toBe(2);

		// Rewrite the file with one message no longer a user's, at the same length and
		// the same mtime, so only a real read could notice.
		const before = await stat(path);
		const text = await readFile(path, "utf8");
		const swapped = text.replace(
			'"role":"user","content":[{"type":"text","text":"bbbb"}]',
			'"role":"USER","content":[{"type":"text","text":"bbbb"}]',
		);
		expect(swapped).not.toBe(text);
		expect(Buffer.byteLength(swapped)).toBe(Buffer.byteLength(text));
		await writeFile(path, swapped, "utf8");
		await utimes(path, fixed, fixed);
		expect((await sessions.readStats(path, dir)).userMessages).toBe(2);

		// A write that moves the mtime is a new version.
		await utimes(path, new Date(before.mtimeMs + 5_000), new Date(before.mtimeMs + 5_000));
		expect((await sessions.readStats(path, dir)).userMessages).toBe(1);
	});
});
