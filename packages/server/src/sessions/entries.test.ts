import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEntries } from "./entries.ts";

/*
 * The reader is base Pi's own parser and migration, so what is worth testing is
 * the shapes it meets on this machine: a transcript the host wrote, one omp
 * wrote with a padded title line first, and one being appended to right now.
 */

const line = (object: Record<string, unknown>) => JSON.stringify(object);

const header = line({
	type: "session",
	version: 3,
	id: "01a04000-0000-4000-8000-00000000000b",
	timestamp: "2026-07-01T12:00:00.000Z",
	cwd: "/work/a",
});

const userMessage = line({
	type: "message",
	id: "m0",
	parentId: null,
	timestamp: "2026-07-01T12:00:00.001Z",
	message: { role: "user", content: "hello" },
});

async function transcript(...lines: string[]): Promise<string> {
	const path = join(mkdtempSync(join(tmpdir(), "mica-entries-")), "session.jsonl");
	await writeFile(path, `${lines.join("\n")}\n`);
	return path;
}

describe("reading a transcript's entries", () => {
	test("a transcript the host wrote reads in file order", async () => {
		const entries = await readEntries(await transcript(header, userMessage));
		expect(entries.map((entry) => entry.type)).toEqual(["session", "message"]);
	});

	/*
	 * omp put a fixed-width title line first. Base Pi's own loader rejects the
	 * whole file for it. Here it parses into an entry nothing claims, and is
	 * dropped because it has no id and so cannot sit in the tree.
	 */
	test("an omp title line is dropped rather than rejecting the file", async () => {
		const title = line({
			type: "title",
			v: 1,
			title: "an older conversation",
			updatedAt: "2026-07-01T12:00:00.000Z",
			pad: " ".repeat(32),
		});
		const entries = await readEntries(await transcript(title, header, userMessage));
		expect(entries.map((entry) => entry.type)).toEqual(["session", "message"]);
	});

	test("a torn last line is skipped, and the rest survives", async () => {
		const path = join(mkdtempSync(join(tmpdir(), "mica-entries-")), "session.jsonl");
		await writeFile(path, `${header}\n${userMessage}\n{"type":"message","id":"m1`);
		const entries = await readEntries(path);
		expect(entries.map((entry) => entry.type)).toEqual(["session", "message"]);
	});

	test("one unreadable line does not lose the others", async () => {
		const entries = await readEntries(await transcript(header, "{ not json at all", userMessage));
		expect(entries.map((entry) => entry.type)).toEqual(["session", "message"]);
	});

	test("an entry with no id cannot join the tree", async () => {
		const entries = await readEntries(
			await transcript(header, line({ type: "message", message: { role: "user", content: "x" } })),
		);
		expect(entries).toHaveLength(1);
	});

	test("a missing file is an error the caller can report", async () => {
		await expect(readEntries("/does/not/exist.jsonl")).rejects.toThrow();
	});

	/*
	 * Opening a conversation asks three questions of the same file at once. Each
	 * used to parse it again, which on a large transcript meant three parses
	 * competing on the one loop that serves every other request.
	 */
	test("readers asking at the same moment share one parse", async () => {
		const path = await transcript(header, userMessage);

		const [first, second, third] = await Promise.all([
			readEntries(path),
			readEntries(path),
			readEntries(path),
		]);

		// The same array, so it was parsed once and handed round.
		expect(second).toBe(first);
		expect(third).toBe(first);
	});

	test("nothing is held once the readers have gone", async () => {
		// A retained parse is a retained transcript, which on a large one is
		// hundreds of megabytes pinned for a reader that already finished.
		const path = await transcript(header, userMessage);

		const first = await readEntries(path);
		const later = await readEntries(path);

		expect(later).not.toBe(first);
		expect(later.map((entry) => entry.type)).toEqual(first.map((entry) => entry.type));
	});

	test("an append is never served the read that started before it", async () => {
		const path = await transcript(header, userMessage);
		const before = await readEntries(path);
		expect(before).toHaveLength(2);

		await writeFile(
			path,
			`${[header, userMessage, line({ type: "message", id: "m1", parentId: "m0", timestamp: "2026-07-01T12:00:02.000Z", message: { role: "assistant", content: "hi" } })].join("\n")}\n`,
		);

		expect(await readEntries(path)).toHaveLength(3);
	});
});
