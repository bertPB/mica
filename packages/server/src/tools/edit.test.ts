import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeEditTool, prepareEditTool } from "./edit.ts";
import { executeGrepTool } from "./grep.ts";
import { executeReadTool } from "./read.ts";
import { SnapshotStore } from "./snapshots.ts";

let root: string;
let file: string;
let context: { sessionId: string; snapshots: SnapshotStore };
const input = (...edits: { oldText: string; newText: string }[]) => ({ path: "a", edits });
const edit = (...edits: { oldText: string; newText: string }[]) =>
	executeEditTool(root, input(...edits), context);
const see = (path = "a") => executeReadTool(root, { path }, Date.now(), context);

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-edit-"));
	file = join(root, "a");
	context = { sessionId: "s1", snapshots: new SnapshotStore() };
	await writeFile(file, "one\ntwo\nthree\n");
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

test("replaces disjoint text and accepts unrelated changes since the read", async () => {
	await see();
	await writeFile(file, "zero\none\ntwo\nthree\n");
	expect(
		await edit({ oldText: "one", newText: "ONE" }, { oldText: "three", newText: "THREE" }),
	).toMatchObject({ output: "Edited a: replaced 2 block(s).", details: { path: "a" } });
	expect(await readFile(file, "utf8")).toBe("zero\nONE\ntwo\nTHREE\n");
});

test.each([
	[[{ oldText: "missing", newText: "x" }], /could not find/i],
	[[{ oldText: "two", newText: "x" }], /multiple|occurrence/i],
	[
		[
			{ oldText: "one\ntwo", newText: "x" },
			{ oldText: "one", newText: "y" },
		],
		/overlap/i,
	],
] as const)("refuses an ambiguous or missing replacement %#", async (edits, error) => {
	const before = "one\ntwo\nthree\ntwo\n";
	await writeFile(file, before);
	await see();
	expect(await edit(...edits)).toMatchObject({
		isError: true,
		output: expect.stringMatching(error),
	});
	expect(await readFile(file, "utf8")).toBe(before);
});

test("matches trailing whitespace fuzzily and preserves BOM and CRLF", async () => {
	await writeFile(file, "\uFEFFone  \r\ntwo\r\nthree\r\n");
	await see("a:raw");
	expect(await edit({ oldText: "one\ntwo", newText: "ONE\nTWO" })).toMatchObject({
		output: "Edited a: replaced 1 block(s).",
	});
	expect(await readFile(file, "utf8")).toBe("\uFEFFONE\r\nTWO\r\nthree\r\n");
});

test("refuses an unseen file but accepts it after grep", async () => {
	const change = { oldText: "two", newText: "TWO" };
	expect(await edit(change)).toEqual({ output: "Read a before editing it.", isError: true });
	await executeGrepTool(root, { path: "a", pattern: "two" }, context);
	expect(await edit(change)).toMatchObject({ output: "Edited a: replaced 1 block(s)." });
});

test("accepts a file seen through a streamed range", async () => {
	await writeFile(file, `one\n${"x".repeat(2 * 1024 * 1024)}\n`);
	await see("a:1");
	expect(await edit({ oldText: "one", newText: "ONE" })).toMatchObject({
		output: "Edited a: replaced 1 block(s).",
	});
	expect((await readFile(file, "utf8")).startsWith("ONE\n")).toBe(true);
});

test("refuses an edit when the file changes during approval", async () => {
	await see();
	const prepared = await prepareEditTool(root, input({ oldText: "one", newText: "ONE" }), context);
	await writeFile(file, "one\ntwo\nthree\nfour\n");
	expect(await prepared.commit()).toMatchObject({
		isError: true,
		output: expect.stringContaining("changed while approval was pending"),
	});
});
