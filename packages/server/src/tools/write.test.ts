import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EditDetails } from "./edit.ts";
import { executeReadTool } from "./read.ts";
import { SnapshotStore } from "./snapshots.ts";
import { executeWriteTool, prepareWriteTool, writeToolFor } from "./write.ts";

let root: string;
let snapshots: SnapshotStore;

const textOf = (result: string | { output: string; isError?: boolean }): string =>
	typeof result === "string" ? result : result.output;
const failed = (result: string | { output: string; isError?: boolean }): boolean =>
	typeof result !== "string" && result.isError === true;
const detailsOf = (result: string | { output: string; details?: unknown }): EditDetails =>
	typeof result === "string" ? { diff: "", path: "" } : (result.details as EditDetails);

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-write-"));
	snapshots = new SnapshotStore();
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const context = () => ({ sessionId: "s1", snapshots });
const write = (path: string, content: string) =>
	executeWriteTool(root, { path, content }, context());
const read = (path: string) =>
	executeReadTool(root, { path }, Date.now(), { sessionId: "s1", snapshots });

describe("executeWriteTool", () => {
	test("creates a file", async () => {
		const result = await write("new.ts", "export const a = 1;\n");
		expect(failed(result)).toBe(false);
		expect(await readFile(join(root, "new.ts"), "utf8")).toBe("export const a = 1;\n");
		expect(textOf(result)).toContain("created");
	});

	test("creates the directories above it", async () => {
		await write("deep/deeper/new.ts", "x\n");
		expect(await readFile(join(root, "deep/deeper/new.ts"), "utf8")).toBe("x\n");
	});

	/*
	 * The rule this tool exists for. Replacing a file nobody has looked at is how work
	 * disappears with no diff and no warning, which is what base Pi's write allows.
	 */
	test("refuses to replace a file this session has not read", async () => {
		const path = join(root, "existing.ts");
		await writeFile(path, "precious\n");
		const result = await write("existing.ts", "gone\n");
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("has not been read");
		expect(await readFile(path, "utf8")).toBe("precious\n");
	});

	test("names edit as the likelier answer", async () => {
		await writeFile(join(root, "existing.ts"), "precious\n");
		expect(textOf(await write("existing.ts", "gone\n"))).toContain("`edit`");
	});

	test("replaces it once it has been read", async () => {
		const path = join(root, "existing.ts");
		await writeFile(path, "before\n");
		await read(path);
		const result = await write("existing.ts", "after\n");
		expect(failed(result)).toBe(false);
		expect(await readFile(path, "utf8")).toBe("after\n");
		expect(textOf(result)).toContain("replaced");
	});

	test("refuses when the file moved on disk since that read", async () => {
		const path = join(root, "existing.ts");
		await writeFile(path, "before\n");
		await read(path);
		await writeFile(path, "somebody else\n");
		const result = await write("existing.ts", "after\n");
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("changed on disk");
		expect(await readFile(path, "utf8")).toBe("somebody else\n");
	});

	test("reports the path and line count without a tag", async () => {
		const result = await write("new.ts", "one\ntwo\n");
		expect(textOf(result)).toBe("new.ts created (2 lines)");
	});

	test("hands the client a diff, for a new file and for a replacement", async () => {
		const created = detailsOf(await write("new.ts", "one\n"));
		expect(created.diff).toContain("+one");
		await read(join(root, "new.ts"));
		const replaced = detailsOf(await write("new.ts", "two\n"));
		expect(replaced.diff).toContain("-one");
		expect(replaced.diff).toContain("+two");
	});

	test("refuses a directory", async () => {
		const result = await write(".", "x");
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("is a directory");
	});

	test("asks for what it needs rather than guessing", async () => {
		expect(textOf(await executeWriteTool(root, { path: "a.ts" }, context()))).toContain(
			"needs `content`",
		);
		expect(textOf(await executeWriteTool(root, { content: "x" }, context()))).toContain(
			"needs a `path`",
		);
	});

	/* The tool the agent could not find, because base Pi's had nothing to say. */
	test("carries the snippet that makes it findable", () => {
		const snippet = writeToolFor("/work", context()).promptSnippet ?? "";
		expect(snippet).toContain("only way to make a file");
		expect(snippet).toContain("`edit`");
	});
});

test("write preview equals committed diff for creation and replacement", async () => {
	for (const content of ["one\ntwo\n", "ONE\nTWO\n"]) {
		const prepared = await prepareWriteTool(root, { path: "a.ts", content }, context());
		expect(prepared.preview.status).toBe("available");
		expect(detailsOf(await prepared.commit()).diff).toBe(prepared.preview.diff ?? "");
	}
});

test("new-file approval cannot overwrite an intervening creation", async () => {
	const prepared = await prepareWriteTool(root, { path: "a.ts", content: "agent" }, context());
	expect(snapshots.get("s1", join(root, "a.ts"))).toBeUndefined();
	await writeFile(join(root, "a.ts"), "person");
	const result = await prepared.commit();
	expect(failed(result)).toBe(true);
	expect(textOf(result)).toContain("fresh operation");
	expect(await readFile(join(root, "a.ts"), "utf8")).toBe("person");
});

test("binary and oversized previews are unavailable, large diffs are truncated", async () => {
	for (const [content, status] of [
		["binary\0data", "unavailable"],
		["x".repeat(1_000_001), "unavailable"],
		["x".repeat(40_000), "truncated"],
	] as const) {
		const prepared = await prepareWriteTool(root, { path: "a.ts", content }, context());
		expect(prepared.preview.status).toBe(status);
		expect(prepared.preview.reason).toBeTruthy();
		expect(prepared.preview.diff?.length ?? 0).toBeLessThanOrEqual(32_000);
		expect(snapshots.get("s1", join(root, "a.ts"))).toBeUndefined();
	}
});

test("replacement approval refuses intervening work even after another read", async () => {
	await writeFile(join(root, "a.ts"), "original\n");
	await read("a.ts");
	const prepared = await prepareWriteTool(root, { path: "a.ts", content: "agent\n" }, context());
	await writeFile(join(root, "a.ts"), "person\n");
	await read("a.ts");
	expect(failed(await prepared.commit())).toBe(true);
	expect(await readFile(join(root, "a.ts"), "utf8")).toBe("person\n");
});
