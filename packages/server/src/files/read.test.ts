import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { headLines, MAX_FILE_LINES, readFileContent, statFileAt } from "./read.ts";

describe("taking the head of a long file", () => {
	test("a short file is returned whole and unmarked", () => {
		expect(headLines("a\nb\nc", 10)).toEqual({ text: "a\nb\nc" });
	});

	test("a long file is cut and says where", () => {
		const long = Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n");
		const result = headLines(long, 5);
		expect(result.truncatedAtLines).toBe(5);
		expect(result.text.split("\n")).toHaveLength(5);
	});

	test("exactly at the limit is not truncation", () => {
		expect(headLines("a\nb\nc", 3).truncatedAtLines).toBeUndefined();
	});

	test("an empty file is not truncation", () => {
		expect(headLines("", 5)).toEqual({ text: "" });
	});
});

describe("reading a file a session can reach", () => {
	let base: string;
	let repo: string;
	let outside: string;
	let outsideFile: string;

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), "mica-read-"));
		repo = join(base, "repo");
		await mkdir(repo, { recursive: true });
		await writeFile(join(repo, "notes.md"), "# hello\n\nsome prose\n");
		await writeFile(
			join(repo, "long.txt"),
			`${Array.from({ length: MAX_FILE_LINES + 50 }, () => "x").join("\n")}\n`,
		);
		// A single line over the byte ceiling: passes a line check, must still be refused.
		await writeFile(join(repo, "huge.min.js"), "a".repeat(3 * 1024 * 1024));
		await writeFile(join(repo, "binary.bin"), new Uint8Array([0, 1, 2, 0, 255, 3]));
		// A 1x1 GIF, so the image path has real bytes to work with.
		await writeFile(
			join(repo, "pixel.gif"),
			Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"),
		);
		outside = await mkdtemp(join(tmpdir(), "mica-read-outside-"));
		outsideFile = join(outside, "outside.txt");
		await writeFile(outsideFile, "outside\n");
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});

	test("text comes back as text", async () => {
		const result = await readFileContent(join(repo, "notes.md"));
		expect(result.kind).toBe("text");
		if (result.kind !== "text") throw new Error("expected text");
		expect(result.content).toContain("some prose");
		expect(result.truncatedAtLines).toBeUndefined();
	});

	test("a long file is truncated and says so", async () => {
		const result = await readFileContent(join(repo, "long.txt"));
		if (result.kind !== "text") throw new Error("expected text");
		expect(result.truncatedAtLines).toBe(MAX_FILE_LINES);
	});

	test("a file over the byte ceiling is never read into memory as text", async () => {
		// One line, so a line check would pass it. 3 MB against a 2 MB ceiling.
		const result = await readFileContent(join(repo, "huge.min.js"));
		expect(result.kind).toBe("binary");
		expect(result.size).toBeGreaterThan(2 * 1024 * 1024);
	});

	test("bytes that are not text are reported as binary, not decoded", async () => {
		const result = await readFileContent(join(repo, "binary.bin"));
		expect(result.kind).toBe("binary");
	});

	test("an image comes back base64 with its type", async () => {
		const result = await readFileContent(join(repo, "pixel.gif"));
		expect(result.kind).toBe("image");
		if (result.kind !== "image") throw new Error("expected image");
		expect(result.mimeType).toBe("image/gif");
		expect(result.base64.length).toBeGreaterThan(0);
	});

	test("a file outside the roots reads", async () => {
		const result = await readFileContent(outsideFile);
		expect(result.kind).toBe("text");
		if (result.kind !== "text") throw new Error("expected text");
		expect(result.content).toContain("outside");
	});

	test("a directory is not a file", async () => {
		expect(readFileContent(repo)).rejects.toThrow(/not a file/);
	});

	/*
	 * A socket stats without complaint and then fails to open with
	 * `ENXIO: no such device or address`, which reached the panel as a raw errno. `/tmp`
	 * is full of them — every running Chromium leaves a SingletonSocket behind.
	 */
	test("a socket is refused with words rather than an errno", async () => {
		const server = Bun.listen({
			unix: join(repo, "test.sock"),
			socket: { data() {} },
		});
		try {
			expect(readFileContent(join(repo, "test.sock"))).rejects.toThrow(/not a regular file/);
		} finally {
			server.stop(true);
		}
	});

	test("a pipe is refused the same way", async () => {
		await Bun.$`mkfifo ${join(repo, "test.fifo")}`.quiet();
		expect(readFileContent(join(repo, "test.fifo"))).rejects.toThrow(/not a regular file/);
	});

	test("stat reports size and mtime without reading anything", async () => {
		const result = await statFileAt(join(repo, "notes.md"));
		expect(result.size).toBeGreaterThan(0);
		expect(result.modifiedAt).toBeGreaterThan(0);
	});

	test("stat reports an outside file too", async () => {
		const result = await statFileAt(outsideFile);
		expect(result.size).toBeGreaterThan(0);
		expect(result.modifiedAt).toBeGreaterThan(0);
	});
});
