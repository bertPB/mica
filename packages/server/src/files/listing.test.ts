import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listDirectory } from "./listing.ts";
import { searchFiles } from "./search.ts";

describe("listing one directory level", () => {
	let base: string;
	let repo: string;
	let artifacts: string;
	let outside: string;

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), "mica-listing-"));
		repo = join(base, "repo");
		await mkdir(join(repo, "src"), { recursive: true });
		await mkdir(join(repo, ".git"), { recursive: true });
		await writeFile(join(repo, "README.md"), "# hi\n");
		await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");
		artifacts = join(base, "artifacts");
		await mkdir(artifacts, { recursive: true });
		await writeFile(join(artifacts, "plan.md"), "# plan\n");
		outside = await mkdtemp(join(tmpdir(), "mica-listing-outside-"));
		await mkdir(join(outside, "nested"), { recursive: true });
		await writeFile(join(outside, "outside.txt"), "outside\n");
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});

	test("files and directories both appear, with their sizes", async () => {
		const listing = await listDirectory(repo);
		const names = listing.entries.map((entry) => entry.name).sort();
		expect(names).toContain("README.md");
		expect(names).toContain("src");
		const readme = listing.entries.find((entry) => entry.name === "README.md");
		expect(readme?.kind).toBe("file");
		expect(readme?.size).toBeGreaterThan(0);
	});

	test("directories sort before files, then by name", async () => {
		const listing = await listDirectory(repo);
		const kinds = listing.entries.map((entry) => entry.kind);
		expect(kinds.indexOf("directory")).toBeLessThan(kinds.lastIndexOf("file"));
	});

	test(".git is hidden, because nobody browses it", async () => {
		const listing = await listDirectory(repo);
		expect(listing.entries.some((entry) => entry.name === ".git")).toBe(false);
	});

	test("a directory reports its parent", async () => {
		expect((await listDirectory(repo)).parent).toBe(base);
	});

	test("a subdirectory reports its parent", async () => {
		expect((await listDirectory(join(repo, "src"))).parent).toBe(repo);
	});

	test("the artifacts root lists too", async () => {
		const listing = await listDirectory(artifacts);
		expect(listing.entries.map((entry) => entry.name)).toEqual(["plan.md"]);
	});

	test("a socket is listed as neither a file nor a directory", async () => {
		// Shown, because it is there — but not as something that can be opened.
		await Bun.$`mkfifo ${join(repo, "listed.fifo")}`.quiet();
		const listing = await listDirectory(repo);
		expect(listing.entries.find((entry) => entry.name === "listed.fifo")?.kind).toBe("other");
	});

	test("a directory outside the roots lists", async () => {
		const listing = await listDirectory(outside);
		expect(listing.entries.map((entry) => entry.name)).toEqual(["nested", "outside.txt"]);
	});

	test("looking into a folder runs no command its files name", async () => {
		const folder = join(repo, "looks-like-a-repository");
		const ran = join(base, "ran");
		await Bun.$`git init -q --bare ${folder}`;
		await writeFile(
			join(folder, "config"),
			`[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "touch ${ran}; false"\n`,
		);
		expect((await listDirectory(folder)).entries.map((entry) => entry.name)).toContain("config");
		expect((await searchFiles(folder, "config")).paths).toContain("config");
		expect(await Bun.file(ran).exists()).toBe(false);
	});

	test("a directory that does not exist is refused as missing", async () => {
		expect(listDirectory(join(repo, "nope"))).rejects.toThrow(/no file|not a directory/);
	});

	test("a file is not a directory", async () => {
		expect(listDirectory(join(repo, "README.md"))).rejects.toThrow(/not a directory/);
	});
});
