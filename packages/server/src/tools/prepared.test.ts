import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareEditTool } from "./edit.ts";
import { fileText, fileVersion } from "./prepared.ts";
import { SnapshotStore } from "./snapshots.ts";
import { prepareWriteTool } from "./write.ts";

let root: string;
let snapshots: SnapshotStore;
const failed = (result: string | { isError?: boolean }) =>
	typeof result !== "string" && result.isError === true;

beforeEach(async () => {
	root = await fs.mkdtemp(join(tmpdir(), "mica-prepared-"));
	snapshots = new SnapshotStore();
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

test("concurrent edit and write commits share a resolved-path lock", async () => {
	const path = join(root, "file");
	await fs.writeFile(path, "before\n");
	const context = { sessionId: "s1", snapshots };
	const alias = join(root, "alias");
	await fs.symlink(path, alias);
	snapshots.remember("s1", alias, "before\n");
	snapshots.noteSeen("s1", path);
	const edit = await prepareEditTool(
		root,
		{ path: "file", edits: [{ oldText: "before", newText: "edited" }] },
		context,
	);
	const write = await prepareWriteTool(root, { path: "alias", content: "written\n" }, context);
	const results = await Promise.all([edit.commit(), write.commit()]);
	expect(results.filter(failed)).toHaveLength(1);
	expect(await fs.readFile(path, "utf8")).toBe(failed(results[0]) ? "written\n" : "edited\n");
});

test("an external write during staging is refused before rename", async () => {
	const path = join(root, "file");
	await fs.writeFile(path, "before\n");
	snapshots.remember("s1", path, "before\n");
	const prepared = await prepareWriteTool(
		root,
		{ path: "file", content: "agent\n" },
		{ sessionId: "s1", snapshots },
	);
	const original = fs.writeFile;
	const staged = spyOn(fs, "writeFile").mockImplementation(async (...args) => {
		await original(...args);
		if (String(args[0]).includes(".mica-")) await original(path, "external\n");
	});
	try {
		const result = await prepared.commit();
		expect(failed(result)).toBe(true);
		expect(typeof result === "string" ? result : result.output).toContain("fresh operation");
		expect(await fs.readFile(path, "utf8")).toBe("external\n");
		expect(await fs.readdir(root)).toEqual(["file"]);
	} finally {
		staged.mockRestore();
	}
});

test("absent destination fingerprints bind a symlinked parent", async () => {
	const first = join(root, "first");
	const second = join(root, "second");
	const alias = join(root, "alias");
	await fs.mkdir(first);
	await fs.mkdir(second);
	await fs.symlink(first, alias, "dir");
	const path = join(alias, "missing", "file");
	const before = await fileVersion(path);
	const prepared = await prepareWriteTool(
		root,
		{ path, content: "agent" },
		{ sessionId: "s1", snapshots },
	);
	await fs.unlink(alias);
	await fs.symlink(second, alias, "dir");
	expect(await fileVersion(path)).not.toBe(before);
	expect(failed(await prepared.commit())).toBe(true);
	expect(await fs.readdir(first)).toEqual([]);
	expect(await fs.readdir(second)).toEqual([]);
});

test("oversized writes are refused without buffering, fingerprints stream", async () => {
	const path = join(root, "large");
	const data = "x".repeat(2_000_000);
	await fs.writeFile(path, data);
	const fingerprint = await fileVersion(path);
	expect(fingerprint).toContain(createHash("sha256").update(data).digest("hex"));
	await expect(fileText(path)).rejects.toThrow("too large");
	const write = await prepareWriteTool(
		root,
		{ path, content: "small" },
		{ sessionId: "s1", snapshots },
	);
	expect(write.preview.status).toBe("unavailable");
	expect(write.preview.reason).toContain("too large");
	expect(failed(await write.commit())).toBe(true);
	expect((await fs.stat(path)).size).toBe(data.length);
});

test.skipIf(process.platform !== "linux")(
	"FIFO and device inputs are refused without opening a blocking reader",
	async () => {
		const fifo = join(root, "fifo");
		expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
		for (const path of [fifo, "/dev/zero"]) {
			const prepared = await prepareWriteTool(
				root,
				{ path, content: "agent" },
				{ sessionId: "s1", snapshots },
			);
			expect(prepared.preview.status).toBe("unavailable");
			expect(prepared.preview.reason).toContain("not a regular file");
			expect(failed(await prepared.commit())).toBe(true);
		}
	},
);
