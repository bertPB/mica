import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { countMessagesIn, SessionScans, scanSession } from "./message-count.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

const line = (object: Record<string, unknown>) => `${JSON.stringify(object)}\n`;
const message = (role: string, text = "hi") =>
	line({ type: "message", id: "m", message: { role, content: [{ type: "text", text }] } });
const named = (name: unknown) => line({ type: "session_info", id: "s", name });

test("experience uses the last valid custom marker and leaves legacy metadata absent", () => {
	const marker = (experience: unknown) =>
		line({ type: "custom", customType: "mica-experience", data: { experience } });
	expect(scanSession(bytes(message("user"))).experience).toBeUndefined();
	expect(scanSession(bytes(marker("chat") + marker("invalid"))).experience).toBe("chat");
	expect(scanSession(bytes(marker("chat") + marker("code"))).experience).toBe("code");
	expect(scanSession(bytes(marker("chat") + '{"type":"custom","customType":')).experience).toBe(
		"chat",
	);
});
describe("counting a session's messages", () => {
	test("every role counts, because every one is a message", () => {
		const file = message("user") + message("assistant") + message("toolResult");
		expect(countMessagesIn(bytes(file))).toBe(3);
	});

	test("the other entry types do not", () => {
		// omp writes tool_execution_start, title changes, session metadata and more
		// into the same file.
		const file =
			message("user") +
			line({ type: "custom", customType: "tool_execution_start" }) +
			line({ type: "session" }) +
			line({ type: "title_change" }) +
			message("assistant");
		expect(countMessagesIn(bytes(file))).toBe(2);
	});

	/**
	 * The reason this is a prefix check rather than a substring search.
	 *
	 * A message quoting a session file — which any agent working on this project does —
	 * carries the marker inside its own content. Searching for it overstated a real
	 * store by 483 messages.
	 */
	test("a message that quotes the marker is still one message", () => {
		const file = message("assistant", 'the file holds {"type":"message","id":"m"} per line');
		expect(countMessagesIn(bytes(file))).toBe(1);
	});

	test("blank lines and an empty file are not messages", () => {
		expect(countMessagesIn(bytes(""))).toBe(0);
		expect(countMessagesIn(bytes("\n\n\n"))).toBe(0);
	});

	/*
	 * A file being appended to can be read mid-write, and a transcript is only
	 * ever appended to, so the last line is the only one that can be torn. Cut
	 * before the marker is the easy case. Cut after it is the one that matters,
	 * because a prefix check alone counts an entry that is not there yet.
	 */
	test("a torn last line is not counted, wherever the tear falls", () => {
		expect(countMessagesIn(bytes(`${message("user")}{"type":"mess`))).toBe(1);
		expect(countMessagesIn(bytes(`${message("user")}{"type":"message","id":"partial`))).toBe(1);
		expect(
			countMessagesIn(bytes(`${message("user")}{"type":"message","message":{"role":"user"`)),
		).toBe(1);
	});

	/*
	 * Only the last line gets that scrutiny. A torn line in the middle would mean
	 * a corrupt file rather than one being written, and parsing every line to
	 * find out costs a second per large store where this costs nothing.
	 */
	test("a complete last line without a newline is still counted", () => {
		expect(countMessagesIn(bytes(message("user") + message("assistant").trimEnd()))).toBe(2);
	});
});

describe("picking up the name a session was given", () => {
	test("a session with no name entry has none", () => {
		expect(scanSession(bytes(message("user"))).name).toBeUndefined();
	});

	test("the name is read from the entry", () => {
		expect(scanSession(bytes(message("user") + named("what we decided"))).name).toBe(
			"what we decided",
		);
	});

	/*
	 * Base Pi appends rather than rewriting, so a session renamed twice holds two
	 * entries and the later one is the current name.
	 */
	test("the newest name wins", () => {
		expect(scanSession(bytes(named("first") + message("user") + named("second"))).name).toBe(
			"second",
		);
	});

	test("an empty or missing name is not a name", () => {
		expect(scanSession(bytes(named("   "))).name).toBeUndefined();
		expect(scanSession(bytes(named(undefined))).name).toBeUndefined();
		expect(scanSession(bytes(named(42))).name).toBeUndefined();
	});

	/*
	 * A name is free text, so it can contain the message marker. Counting must not
	 * be fooled by it, and the name must survive intact.
	 */
	test("a name that quotes the message marker breaks neither", () => {
		const scan = scanSession(bytes(message("user") + named('a session about {"type":"message"')));
		expect(scan.messages).toBe(1);
		expect(scan.name).toBe('a session about {"type":"message"');
	});

	test("a truncated name entry is ignored", () => {
		expect(
			scanSession(bytes(`${message("user")}{"type":"session_info","name":"cut`)).name,
		).toBeUndefined();
	});

	/*
	 * A rename to nothing is still a rename. Base Pi keeps the current name in
	 * the newest `session_info` entry, so an entry naming nothing clears what an
	 * earlier one said. Reading the earlier name back leaves a title on a
	 * conversation somebody deliberately un-named.
	 */
	test("an empty name clears the name an earlier entry gave", () => {
		expect(
			scanSession(bytes(named("first") + message("user") + named("   "))).name,
		).toBeUndefined();
		expect(scanSession(bytes(named("first") + named(""))).name).toBeUndefined();
	});

	/*
	 * An entry carrying no name at all is not a rename to nothing. It says
	 * nothing about the name, so what was already known stands.
	 */
	test("an entry with no name field leaves an earlier name alone", () => {
		expect(scanSession(bytes(named("kept") + line({ type: "session_info", id: "s" }))).name).toBe(
			"kept",
		);
	});

	test("a torn last entry does not clear a name either", () => {
		expect(scanSession(bytes(`${named("kept")}{"type":"session_info","name":"cut`)).name).toBe(
			"kept",
		);
	});
});

const header = (fields: Record<string, unknown> = {}) =>
	line({
		type: "session",
		version: 3,
		id: "01a0-abc",
		timestamp: "2026-09-03T21:50:32.543Z",
		cwd: "/work/thing",
		...fields,
	});

describe("what a listing needs, from the same pass", () => {
	test("the header gives the id, the directory and the time it started", () => {
		const scan = scanSession(bytes(header() + message("user")));
		expect(scan.header).toEqual({
			id: "01a0-abc",
			cwd: "/work/thing",
			created: Date.parse("2026-09-03T21:50:32.543Z"),
		});
	});

	test("a fork records where it came from", () => {
		const scan = scanSession(bytes(header({ parentSession: "/sessions/older.jsonl" })));
		expect(scan.header?.parentSessionPath).toBe("/sessions/older.jsonl");
	});

	test("a header behind omp's title line is still found", () => {
		// A conversation from before the move begins with the title slot, so the
		// header is the second line and a first-line-only reader would miss it.
		const scan = scanSession(bytes(line({ type: "title", title: "old work" }) + header()));
		expect(scan.header?.id).toBe("01a0-abc");
		expect(scan.name).toBe("old work");
	});

	test("a name written later wins over omp's title line", () => {
		// Base Pi records a rename by appending, so the entry is the later action.
		const file = line({ type: "title", title: "old work" }) + header() + named("renamed since");
		expect(scanSession(bytes(file)).name).toBe("renamed since");
	});

	test("a file with no header is not a transcript", () => {
		// The scan cache file and an editor's leftovers live in the same directory.
		expect(scanSession(bytes(line({ hello: "world" }))).header).toBeUndefined();
	});

	test("an unreadable timestamp still leaves a usable header", () => {
		const scan = scanSession(bytes(header({ timestamp: "not a date" })));
		expect(scan.header).toMatchObject({ id: "01a0-abc", created: 0 });
	});

	test("a header missing its directory is not one", () => {
		expect(scanSession(bytes(line({ type: "session", id: "x" }))).header).toBeUndefined();
	});

	test("the first thing the user said becomes the preview", () => {
		const file = header() + message("user", "why is it slow") + message("assistant", "reasons");
		expect(scanSession(bytes(file)).firstMessage).toBe("why is it slow");
	});

	test("the preview skips what the agent said and what carries no text", () => {
		const file =
			header() +
			line({ type: "message", id: "m", message: { role: "assistant", content: [] } }) +
			line({
				type: "message",
				id: "m",
				message: { role: "user", content: [{ type: "image", data: "x" }] },
			}) +
			message("user", "the actual question");
		expect(scanSession(bytes(file)).firstMessage).toBe("the actual question");
	});

	test("counting still works when everything else is present", () => {
		const file =
			line({ type: "title", title: "old" }) +
			header() +
			message("user") +
			message("assistant") +
			named("renamed");
		expect(scanSession(bytes(file))).toMatchObject({ messages: 2, name: "renamed" });
	});

	/*
	 * Telling a helper's own transcript from a conversation somebody forked. Base Pi
	 * writes a parent in the header for both, so the parent alone says nothing. The
	 * subagents extension names a helper before it has said anything, and a person
	 * renames a conversation they have read.
	 */
	test("a name given before the first message is marked as machine-given", () => {
		const helper = header({ parentSession: "/store/parent.jsonl" }) + named("general-purpose#a1");
		expect(scanSession(bytes(helper + message("user", "do the work")))).toMatchObject({
			namedAtBirth: true,
			name: "general-purpose#a1",
		});
	});

	test("a rename after the conversation started is not", () => {
		const forked = header({ parentSession: "/store/parent.jsonl" }) + message("user", "carry on");
		const scan = scanSession(bytes(forked + named("my branch")));
		expect(scan.namedAtBirth).toBeUndefined();
		expect(scan.name).toBe("my branch");
	});
});

function counting(files: Record<string, string>, cachePath?: string) {
	let reads = 0;
	const counts = new SessionScans({
		read: async (path) => {
			reads += 1;
			const body = files[path];
			if (body === undefined) throw new Error("no such file");
			return bytes(body);
		},
		...(cachePath !== undefined ? { cachePath } : {}),
	});
	return { counts, reads: () => reads };
}

describe("not re-reading a file that has not changed", () => {
	const two = message("user") + message("assistant");

	test("the first ask reads, the second does not", async () => {
		const { counts, reads } = counting({ "/s/a.jsonl": two });
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		expect(reads()).toBe(1);
	});

	test("a session that grew is read again", async () => {
		const files = { "/s/a.jsonl": two };
		const { counts, reads } = counting(files);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);

		files["/s/a.jsonl"] = two + message("user");
		expect((await counts.of("/s/a.jsonl", 150, 9))?.messages).toBe(3);
		expect(reads()).toBe(2);
	});

	test("a rewritten file of the same size is read again", async () => {
		// A branch rewinds and rewrites; the size can land back where it was.
		const files = { "/s/a.jsonl": two };
		const { counts } = counting(files);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);

		files["/s/a.jsonl"] = message("user");
		expect((await counts.of("/s/a.jsonl", 100, 6))?.messages).toBe(1);
	});

	test("an unreadable file keeps the count it had", async () => {
		const files: Record<string, string> = { "/s/a.jsonl": two };
		const { counts } = counting(files);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);

		delete files["/s/a.jsonl"];
		// Not zero: one failed read is not evidence the conversation is empty.
		expect((await counts.of("/s/a.jsonl", 120, 9))?.messages).toBe(2);
	});

	test("a file never read answers nothing, so a listing can leave it out", async () => {
		// There is no count to fall back on. Claiming zero would put an empty
		// conversation in the sidebar for a file that may not be a transcript.
		const { counts } = counting({});
		expect(await counts.of("/s/missing.jsonl", 100, 5)).toBeUndefined();
		expect(counts.size).toBe(0);
	});

	test("sessions are counted separately", async () => {
		const { counts } = counting({ "/s/a.jsonl": two, "/s/b.jsonl": message("user") });
		expect((await counts.of("/s/a.jsonl", 1, 1))?.messages).toBe(2);
		expect((await counts.of("/s/b.jsonl", 1, 1))?.messages).toBe(1);
		expect(counts.size).toBe(2);
	});
});

/*
 * Held in memory alone, the first listing after every start read every
 * transcript: 1128 MB across 254 conversations on one real store, 7.6 seconds
 * from cold disk. The point of writing it down is that a start reads kilobytes.
 */
describe("remembering across a restart", () => {
	const two = message("user") + message("assistant");

	async function cacheFile(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "mica-scan-cache-"));
		return join(dir, "nested", "session-scans.json");
	}

	test("a second run reads the file instead of the transcript", async () => {
		const path = await cacheFile();
		const files = { "/s/a.jsonl": two };

		const first = counting(files, path);
		expect((await first.counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		await first.counts.persist(["/s/a.jsonl"]);
		expect(first.reads()).toBe(1);

		const second = counting(files, path);
		expect((await second.counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		expect(second.reads()).toBe(0);
	});
	test("experience survives the persistent scan cache", async () => {
		const path = await cacheFile();
		const files = {
			"/s/chat.jsonl":
				two + line({ type: "custom", customType: "mica-experience", data: { experience: "chat" } }),
		};
		const first = counting(files, path);
		await first.counts.of("/s/chat.jsonl", 100, 5);
		await first.counts.persist(["/s/chat.jsonl"]);
		const second = counting(files, path);
		expect((await second.counts.of("/s/chat.jsonl", 100, 5))?.experience).toBe("chat");
		expect(second.reads()).toBe(0);
	});

	test("a name is remembered too", async () => {
		const path = await cacheFile();
		const body = two + line({ type: "session_info", id: "s", name: "what we decided" });
		const first = counting({ "/s/a.jsonl": body }, path);
		await first.counts.of("/s/a.jsonl", 100, 5);
		await first.counts.persist(["/s/a.jsonl"]);

		const second = counting({ "/s/a.jsonl": body }, path);
		expect((await second.counts.of("/s/a.jsonl", 100, 5))?.name).toBe("what we decided");
		expect(second.reads()).toBe(0);
	});

	test("a transcript that changed since is read again", async () => {
		const path = await cacheFile();
		const files = { "/s/a.jsonl": two };
		const first = counting(files, path);
		await first.counts.of("/s/a.jsonl", 100, 5);
		await first.counts.persist(["/s/a.jsonl"]);

		files["/s/a.jsonl"] = two + message("user");
		const second = counting(files, path);
		// A different size and mtime, so what was written down says nothing.
		expect((await second.counts.of("/s/a.jsonl", 150, 9))?.messages).toBe(3);
		expect(second.reads()).toBe(1);
	});

	test("a conversation left out of the listing is dropped from the file", async () => {
		const path = await cacheFile();
		const files = { "/s/a.jsonl": two, "/s/b.jsonl": message("user") };
		const first = counting(files, path);
		await first.counts.of("/s/a.jsonl", 100, 5);
		await first.counts.of("/s/b.jsonl", 50, 5);
		await first.counts.persist(["/s/a.jsonl", "/s/b.jsonl"]);
		expect(first.counts.size).toBe(2);

		// b.jsonl has been deleted, so the next full listing does not name it.
		await first.counts.persist(["/s/a.jsonl"]);
		expect(first.counts.size).toBe(1);

		const second = counting(files, path);
		await second.counts.of("/s/a.jsonl", 100, 5);
		expect(second.counts.size).toBe(1);
		expect(second.reads()).toBe(0);
	});

	test("a file from a future version is ignored rather than misread", async () => {
		const path = await cacheFile();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(
			path,
			JSON.stringify({
				version: 99,
				entries: { "/s/a.jsonl": { size: 100, modifiedAt: 5, messages: 4_000 } },
			}),
		);

		const { counts, reads } = counting({ "/s/a.jsonl": two }, path);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		expect(reads()).toBe(1);
	});

	test("nonsense in the file is ignored rather than thrown", async () => {
		const path = await cacheFile();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, "{ this is not json");

		const { counts } = counting({ "/s/a.jsonl": two }, path);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
	});

	test("an entry missing its numbers is skipped", async () => {
		const path = await cacheFile();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(
			path,
			JSON.stringify({
				version: 1,
				entries: { "/s/a.jsonl": { size: "big", modifiedAt: 5, messages: 9 } },
			}),
		);

		const { counts, reads } = counting({ "/s/a.jsonl": two }, path);
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		expect(reads()).toBe(1);
	});

	test("no path configured writes nothing and still works", async () => {
		const { counts } = counting({ "/s/a.jsonl": two });
		expect((await counts.of("/s/a.jsonl", 100, 5))?.messages).toBe(2);
		await expect(counts.persist(["/s/a.jsonl"])).resolves.toBeUndefined();
	});
});

test("strict scans reject read failures but preserve tolerant fallback and gone files", async () => {
	let failure: Error | undefined;
	const scans = new SessionScans({
		read: async () => {
			if (failure) throw failure;
			return bytes(header() + message("user"));
		},
	});
	failure = Object.assign(new Error("unreadable"), { code: "EACCES" });
	await expect(scans.of("cold", 1, 1, true)).rejects.toThrow("unreadable");
	expect(await scans.of("cold", 1, 1)).toBeUndefined();
	failure = undefined;
	const held = await scans.of("warm", 1, 1);
	failure = Object.assign(new Error("unreadable"), { code: "EACCES" });
	await expect(scans.of("warm", 2, 2, true)).rejects.toThrow("unreadable");
	expect(await scans.of("warm", 2, 2)).toEqual(held);
	failure = Object.assign(new Error("gone"), { code: "ENOENT" });
	expect(await scans.of("gone", 1, 1, true)).toBeUndefined();
	expect(await scans.of("warm", 2, 2, true)).toEqual(held);
});
