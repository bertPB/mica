import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeReadTool, readToolFor, splitSelector } from "./read.ts";
import { SnapshotStore } from "./snapshots.ts";

let root: string;

const textOf = (result: string | { output: string; isError?: boolean }): string =>
	typeof result === "string" ? result : result.output;
const failed = (result: string | { output: string; isError?: boolean }): boolean =>
	typeof result === "string" ? false : result.isError === true;

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-read-"));
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(join(root, "README.md"), "# title\n\nprose\n");
	await writeFile(
		join(root, "src", "long.ts"),
		`${Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n")}\n`,
	);
	await writeFile(join(root, "binary.bin"), new Uint8Array([0x41, 0x00, 0x42, 0x00]));
	await writeFile(
		join(root, "huge.txt"),
		`${Array.from({ length: 2_500 }, (_, index) => `row ${index + 1}`).join("\n")}\n`,
	);
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("splitting a selector off a path", () => {
	test("reads the shapes a person or a model would write", () => {
		expect(splitSelector("a.ts:50-200").selector.ranges).toEqual([{ from: 50, to: 200 }]);
		expect(splitSelector("a.ts:50+3").selector.ranges).toEqual([{ from: 50, to: 52 }]);
		expect(splitSelector("a.ts:400-").selector.ranges).toEqual([
			{ from: 400, to: Number.POSITIVE_INFINITY },
		]);
		expect(splitSelector("a.ts:7").selector.ranges).toEqual([{ from: 7, to: 7 }]);
		expect(splitSelector("a.ts:10-20,90-100").selector.ranges).toEqual([
			{ from: 10, to: 20 },
			{ from: 90, to: 100 },
		]);
		expect(splitSelector("a.ts:raw:2-4")).toMatchObject({
			path: "a.ts",
			selector: { raw: true, ranges: [{ from: 2, to: 4 }] },
		});
	});

	/*
	 * A selector is only a selector if it parses as one. A Windows path and a file
	 * whose name contains a colon both have to survive being read.
	 */
	test("leaves a colon that is part of the path alone", () => {
		expect(splitSelector("C:\\src\\x.ts").path).toBe("C:\\src\\x.ts");
		expect(splitSelector("notes:draft.md").path).toBe("notes:draft.md");
		expect(splitSelector("a.ts:0").path).toBe("a.ts:0");
		expect(splitSelector("a.ts:9-4").path).toBe("a.ts:9-4");
	});
});

describe("reading a directory", () => {
	/*
	 * The whole reason this tool exists. Base Pi's read throws `EISDIR` here, and a
	 * model that does not know that tries again, and again.
	 */
	test("lists it rather than failing", async () => {
		const result = await executeReadTool(root, { path: "." });
		expect(failed(result)).toBe(false);
		const text = textOf(result);
		expect(text).toContain("directory");
		expect(text).toContain("src/");
		expect(text).toContain("README.md");
	});

	test("a trailing slash is the same directory", async () => {
		const result = await executeReadTool(root, { path: "./" });
		expect(failed(result)).toBe(false);
		expect(textOf(result)).toContain("README.md");
	});
});

describe("reading a file", () => {
	test("comes back numbered, from the top", async () => {
		const result = await executeReadTool(root, { path: "README.md" });
		const text = textOf(result);
		expect(text).toContain("1\t# title");
		expect(text).toContain("3\tprose");
		/* Every line is present, so nothing invites a second read. */
		expect(text).not.toContain("Showing");
	});

	test("a range returns only that range, numbered where it really is", async () => {
		const result = await executeReadTool(root, { path: "src/long.ts:10-12" });
		const text = textOf(result);
		expect(text).toContain("10\tline 10");
		expect(text).toContain("12\tline 12");
		expect(text).not.toContain("13\tline 13");
		expect(text).not.toContain("9\tline 9");
		expect(text.match(/^\s*1[0-2]\t.*$/gm)?.map((row) => row.trim())).toEqual([
			"10\tline 10",
			"11\tline 11",
			"12\tline 12",
		]);
	});

	test("two ranges are separated rather than run together", async () => {
		const result = await executeReadTool(root, { path: "src/long.ts:2-3,20-21" });
		const text = textOf(result);
		expect(text).toContain("2\tline 2");
		expect(text).toContain("21\tline 21");
		expect(text).toContain("...");
		expect(text).not.toContain("10\tline 10");
	});

	test("raw is the text itself, with no numbers", async () => {
		const result = await executeReadTool(root, { path: "src/long.ts:raw:1-2" });
		expect(textOf(result)).toBe("line 1\nline 2");
	});

	/*
	 * A long file must not arrive whole, and the model has to be told how to see the
	 * rest rather than left to guess or to read it again from the top.
	 */
	test("a long file comes back as a window that says how to read on", async () => {
		const result = await executeReadTool(root, { path: "huge.txt" });
		const text = textOf(result);
		expect(failed(result)).toBe(false);
		expect(text).toContain("2500 lines");
		expect(text).toContain("   1\trow 1");
		expect(text).toContain("2000\trow 2000");
		expect(text).not.toContain("2001\trow 2001");
		expect(text).toContain("Showing 2000 of 2500 lines");
		expect(text).toContain(":2001");
	});

	test("streams a range from a large file with context before the range", async () => {
		const suffix = "anchor\r\n}\r\n\r\nneedle\r\n";
		await writeFile(join(root, "large-range.txt"), `${"x".repeat(2 * 1024 * 1024)}\n${suffix}`);
		await writeFile(join(root, "small-range.txt"), `x\n${suffix}`);
		const range = async (path: string) =>
			textOf(await executeReadTool(root, { path: `${path}:3-5` }));
		expect((await range("large-range.txt")).split("\n").slice(1, 4)).toEqual(
			(await range("small-range.txt")).split("\n").slice(1, 4),
		);
	});

	test("returns a PNG as an image block", async () => {
		const data =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
		await writeFile(join(root, "pixel.png"), Buffer.from(data, "base64"));
		const result = await executeReadTool(root, { path: "pixel.png" });
		expect(result).toHaveProperty("images", [{ type: "image", mimeType: "image/png", data }]);
	});

	test("a range past the end is empty rather than an error", async () => {
		const result = await executeReadTool(root, { path: "src/long.ts:500-600" });
		expect(failed(result)).toBe(false);
		expect(textOf(result)).toContain("40 lines");
	});
});

describe("what it refuses", () => {
	/*
	 * A selector only counts as one if it parses, so `Desktop:0-2` is read as a file
	 * whose name has a colon in it. A real session wrote exactly that, asking for a
	 * range starting at line 0, and was told the path did not exist. It then guessed
	 * at the path eight more times.
	 */
	test("a range it cannot read is named as the problem, not the path", async () => {
		const result = await executeReadTool(root, { path: "src:0-2" });
		expect(failed(result)).toBe(true);
		const text = textOf(result);
		expect(text).toContain("not a range this understands");
		expect(text).toContain("Lines start at 1");
	});

	test("a range on a directory says ranges are for files", async () => {
		const result = await executeReadTool(root, { path: "src:1-2" });
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("only applies to a file");
	});

	test("a missing path says so plainly", async () => {
		const result = await executeReadTool(root, { path: "nope.txt" });
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("No such file or directory");
	});

	test("binary content is named, not dumped", async () => {
		const result = await executeReadTool(root, { path: "binary.bin" });
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("not text");
	});

	test("a call with no path is refused", async () => {
		const result = await executeReadTool(root, {});
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("needs a `path`");
	});
});

describe("what the model is told about the tool", () => {
	/*
	 * Base Pi's system prompt lists every tool by its promptSnippet, and its own line
	 * for bash reads "Execute bash commands (ls, grep, find, etc.)". A model asked
	 * what is in a folder followed that and shelled out. This is the counter, and it
	 * has to survive into the definition or the model never hears it.
	 */
	test("carries a snippet that points directory listing here, not at bash", () => {
		const tool = readToolFor("/work");
		expect(tool.promptSnippet).toBeDefined();
		expect(tool.promptSnippet ?? "").toContain("list a directory");
		expect(tool.promptSnippet ?? "").toContain("`ls`");
	});

	test("reads relative to the calling subagent's cwd, such as its worktree", async () => {
		const tool = readToolFor("/nowhere");
		const result = await tool.execute({ path: "README.md" }, new AbortController().signal, {
			cwd: root,
		});
		expect(textOf(result)).toContain("1\t# title");
	});
});

describe("a file that is not there", () => {
	/*
	 * None of our tools create a file, so a dead end here is where a model goes
	 * looking for something else to edit. One real session answered it by editing
	 * `.bashrc`, which existed, instead of the file it had been asked to create.
	 */
	test("says how to create it", async () => {
		const result = await executeReadTool(root, { path: join(root, "absent.ts") });
		expect(textOf(result)).toContain("No such file or directory");
		expect(textOf(result)).toContain("`write`");
	});
});

describe("read snapshots", () => {
	test("returns numbered rows and remembers the file for write", async () => {
		const snapshots = new SnapshotStore();
		const path = join(root, "anchored.ts");
		await writeFile(path, "one\ntwo\n");
		const output = textOf(
			await executeReadTool(root, { path }, Date.now(), { sessionId: "s1", snapshots }),
		);
		expect(output).toStartWith(`[${path}] (2 lines)\n`);
		expect(output).toContain("1\tone");
		expect(snapshots.get("s1", path)?.text).toBe("one\ntwo\n");
	});

	test("remembers the whole file, not the window that was shown", async () => {
		const snapshots = new SnapshotStore();
		const path = join(root, "windowed.ts");
		const whole = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n");
		await writeFile(path, whole);
		await executeReadTool(root, { path: `${path}:1-5` }, Date.now(), {
			sessionId: "s1",
			snapshots,
		});
		expect(snapshots.get("s1", path)?.text).toContain("line 40");
	});

	test("leaves the header alone when nothing is recording", async () => {
		const path = join(root, "plain.ts");
		await writeFile(path, "one\n");
		const output = textOf(await executeReadTool(root, { path }));
		expect(output).toStartWith(`[${path}] (1 line)\n`);
	});
});
