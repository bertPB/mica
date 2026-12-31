import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readContextEntries } from "./transcript-index.ts";

/*
 * Reading only what will be shown has to answer exactly like reading the file.
 *
 * These cover the decisions the walk makes: the boundary a compaction sets, a
 * branch chosen by leaf, an id that sits past the prefix, and the two cases that
 * must give up and let the file be read whole.
 */

const roots: string[] = [];

function messageEntry(id: string, parentId: string | null, text: string, padding = 0) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-08-05T00:00:00.000Z",
		message: {
			role: "user",
			content: [{ type: "text", text: padding > 0 ? `${text}${"x".repeat(padding)}` : text }],
			timestamp: 1,
		},
	};
}

function header(version = 3) {
	return {
		type: "session",
		version,
		id: "01a04000-0000-4000-8000-00000000000a",
		timestamp: "2026-08-05T00:00:00.000Z",
		cwd: "/work",
	};
}

function compaction(id: string, parentId: string, firstKeptEntryId: string) {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: "2026-08-05T00:00:05.000Z",
		summary: "summary",
		firstKeptEntryId,
		tokensBefore: 100,
	};
}

async function writeSession(entries: unknown[]): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "mica-index-"));
	roots.push(root);
	const path = join(root, "session.jsonl");
	await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return path;
}

/**
 * Enough archived entries that context is a small share of the file.
 *
 * Below that share the reader gives up and lets the file be read whole, which is
 * the right answer for a short conversation and the wrong shape for these tests.
 */
function archived(count: number): { entries: unknown[]; lastId: string } {
	const entries: unknown[] = [];
	for (let index = 0; index < count; index += 1) {
		entries.push(messageEntry(`old-${index}`, index === 0 ? null : `old-${index - 1}`, "archived"));
	}
	return { entries, lastId: `old-${count - 1}` };
}

/** The chosen entries, in the order they sit in the file, header aside. */
const idsOf = (entries: { type?: string; id?: string }[] | undefined) =>
	(entries ?? [])
		.filter((entry) => entry.type !== "session")
		.map((entry) => entry.id)
		.filter((id): id is string => id !== undefined);

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("reading only the entries that will be shown", () => {
	test("keeps the compaction, what it kept, and everything after it", async () => {
		const old = archived(30);
		const path = await writeSession([
			header(),
			...old.entries,
			messageEntry("kept", old.lastId, "kept"),
			compaction("compact-1", "kept", "kept"),
			messageEntry("after", "compact-1", "after"),
		]);

		const entries = await readContextEntries(path);

		expect(idsOf(entries)).toEqual(["kept", "compact-1", "after"]);
		// The header travels with the subset, or the version reads as 1 and the
		// version 1 migration would rewrite every id from array order.
		expect(entries?.some((entry) => entry.type === "session")).toBe(true);
	});

	test("a compaction carrying a large archive is still placed by its boundary", async () => {
		/*
		 * Mica's snapcompact method keeps the archive's source text on the entry:
		 * hundreds of kilobytes, holding conversation that itself quotes JSON. The
		 * boundary must still be read from the entry's own field, not from a lookalike
		 * inside the archive, and wherever the writer put the field.
		 */
		const old = archived(30);
		const archive = `{"firstKeptEntryId":"old-0"} ${"archived conversation ".repeat(20_000)}`;
		const path = await writeSession([
			header(),
			...old.entries,
			messageEntry("kept", old.lastId, "kept"),
			{
				type: "compaction",
				id: "compact-1",
				parentId: "kept",
				timestamp: "2026-08-05T00:00:05.000Z",
				summary: "resume",
				details: { mica: { method: "snapcompact", version: 1, archive: { text: archive } } },
				firstKeptEntryId: "kept",
				tokensBefore: 100,
			},
			messageEntry("after", "compact-1", "after"),
		]);

		const entries = await readContextEntries(path);

		expect(idsOf(entries)).toEqual(["kept", "compact-1", "after"]);
		const entry = entries?.find((candidate) => candidate.id === "compact-1") as
			| { details?: { mica?: { archive?: { text?: string } } } }
			| undefined;
		expect(entry?.details?.mica?.archive?.text).toBe(archive);
	});

	test("an entry whose id sits past the prefix is still placed", async () => {
		// A `custom_message` can carry its id well past the bytes the walk reads,
		// so that line has to be parsed rather than guessed at or dropped.
		const late = {
			type: "custom_message",
			customType: "note",
			content: "y".repeat(4096),
			id: "late",
			parentId: "compact-1",
			timestamp: "2026-08-05T00:00:06.000Z",
		};
		const old = archived(30);
		const path = await writeSession([
			header(),
			...old.entries,
			messageEntry("kept", old.lastId, "kept"),
			compaction("compact-1", "kept", "kept"),
			late,
			messageEntry("after", "late", "after"),
		]);

		expect(idsOf(await readContextEntries(path))).toEqual(["kept", "compact-1", "late", "after"]);
	});

	test("follows the branch the leaf names", async () => {
		const old = archived(30);
		const path = await writeSession([
			header(),
			...old.entries,
			messageEntry("kept", old.lastId, "kept"),
			compaction("compact-1", "kept", "kept"),
			messageEntry("branch-a", "compact-1", "a"),
			messageEntry("branch-b", "compact-1", "b"),
		]);

		expect(idsOf(await readContextEntries(path, "branch-a"))).toEqual([
			"kept",
			"compact-1",
			"branch-a",
		]);
		expect(idsOf(await readContextEntries(path, "branch-b"))).toEqual([
			"kept",
			"compact-1",
			"branch-b",
		]);
	});

	test("gives up on a transcript with no ids to place", async () => {
		// Version 1 has no ids until the migration invents them from array order, so
		// there is nothing to index and the caller must read the file whole.
		const path = await writeSession([
			header(1),
			{ type: "message", message: { role: "user", content: "no id here", timestamp: 1 } },
		]);

		expect(await readContextEntries(path)).toBeUndefined();
	});

	test("gives up when nearly the whole file is in context", async () => {
		// Never compacted, so context is the whole branch. Slicing it back together
		// line by line costs more than parsing the file once.
		const entries: unknown[] = [header()];
		for (let index = 0; index < 40; index += 1) {
			entries.push(messageEntry(`m${index}`, index === 0 ? null : `m${index - 1}`, "kept"));
		}
		const path = await writeSession(entries);

		expect(await readContextEntries(path)).toBeUndefined();
	});
});

/*
 * An entry is free to carry an object with an `id` of its own, and the walk used
 * to take whichever `"id":` came first in the line. The web-search extension
 * writes `{"type":"custom","customType":…,"data":{"id":"mtwp…"},"id":"d1af…"}`,
 * putting a foreign id 59 bytes in. The stub then carried an id no child names
 * as its parent, the branch broke there, and everything before it was dropped:
 * a conversation that had been running for a minute came back as three messages
 * and read as an empty session.
 *
 * A miss was always handled — the caller parses that one line — but a confident
 * wrong answer never reached the fallback. Only a short entry is affected: a
 * longer one pushes `parentId` past the prefix, which trips the fallback and
 * hides the bug.
 */
describe("an entry whose payload has an id of its own", () => {
	function customEntry(id: string, parentId: string, nestedId: string) {
		return {
			type: "custom",
			customType: "web-search-results",
			data: { id: nestedId, type: "fetch", timestamp: 1789115560635 },
			id,
			parentId,
			timestamp: "2026-08-05T00:00:06.000Z",
		};
	}

	test("keeps the branch whole across it", async () => {
		const path = await writeSession([
			header(),
			messageEntry("m1", null, "first"),
			messageEntry("m2", "m1", "second"),
			customEntry("c1", "m2", "mtwp7lq3cm5j1y"),
			messageEntry("m3", "c1", "third"),
			messageEntry("m4", "m3", "fourth"),
		]);

		const entries = await readContextEntries(path);
		// Everything is in context here, so the walk hands the file back to be read
		// whole. What matters is that it did not decide the branch was two entries.
		const ids =
			entries === undefined
				? undefined
				: entries
						.filter((entry) => (entry as { type?: string }).type !== "session")
						.map((entry) => (entry as { id?: string }).id);
		if (ids !== undefined) expect(ids).toEqual(["m1", "m2", "c1", "m3", "m4"]);
		else expect(entries).toBeUndefined();
	});

	test("the entry is placed by its own id, not its payload's", async () => {
		// A compaction puts most of this file out of context, so the walk commits to
		// an answer rather than handing the file back — and that answer has to have
		// followed the branch through the custom entry to get here.
		const entries = await readContextEntries(
			await writeSession([
				header(),
				messageEntry("m1", null, "dropped", 4_000),
				messageEntry("m2", "m1", "dropped too", 4_000),
				messageEntry("m2b", "m2", "dropped as well", 4_000),
				messageEntry("m2c", "m2b", "and this", 4_000),
				messageEntry("m2d", "m2c", "and this too", 4_000),
				messageEntry("m2e", "m2d", "still dropped", 4_000),
				compaction("k1", "m2e", "m3"),
				messageEntry("m3", "k1", "kept"),
				// After the boundary, so the walk has to follow the branch through it.
				customEntry("c1", "m3", "mtwp7lq3cm5j1y"),
				messageEntry("m4", "c1", "kept too"),
			]),
		);

		expect(entries).toBeDefined();
		// The session header always rides along; the branch is what is under test.
		const ids = (entries ?? [])
			.filter((entry) => (entry as { type?: string }).type !== "session")
			.map((entry) => (entry as { id?: string }).id);
		expect(ids).toEqual(["k1", "m3", "c1", "m4"]);
	});
});
