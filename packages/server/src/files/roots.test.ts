import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveReadable, rootsFor } from "./roots.ts";

describe("where a session's files live", () => {
	test("the repo root is the session's working directory", async () => {
		const roots = await rootsFor({ cwd: "/w/repo", path: "/s/proj/2026_abc.jsonl" });
		expect(roots.repo).toBe("/w/repo");
	});

	test("artifacts sit beside the session file, not in the repo", async () => {
		// omp sandboxes local:// outside the working tree so an agent can draft
		// without dirtying it. A panel rooted only on cwd would never reach them.
		const roots = await rootsFor({ cwd: "/w/repo", path: "/s/proj/2026_abc.jsonl" });
		expect(roots.artifacts).toBe(join("/s/proj/2026_abc", "local"));
	});

	test("a root that does not exist keeps its literal path", async () => {
		// The usual state of the artifacts directory: omp creates it the first time an
		// agent writes an artifact, and most sessions never do.
		const roots = await rootsFor({ cwd: "/w/definitely-not-here", path: "/s/x.jsonl" });
		expect(roots.repo).toBe("/w/definitely-not-here");
	});
});

describe("symlinks and absolute paths", () => {
	let base: string;
	let repo: string;

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), "mica-roots-"));
		repo = join(base, "repo");
		await mkdir(join(repo, "src"), { recursive: true });
		await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");

		const outside = join(base, "outside");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "secret.txt"), "shh\n");
		await symlink(join(outside, "secret.txt"), join(repo, "escape.txt"));
		await symlink(join(repo, "src", "a.ts"), join(repo, "inside.txt"));
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
	});

	test("a real file resolves", async () => {
		expect(await resolveReadable(join(repo, "src", "a.ts"))).toBe(join(repo, "src", "a.ts"));
	});

	test("a symlink pointing outside the root resolves", async () => {
		expect(await resolveReadable(join(repo, "escape.txt"))).toBe(
			join(base, "outside", "secret.txt"),
		);
	});

	test("a symlink pointing inside the root is allowed", async () => {
		expect(await resolveReadable(join(repo, "inside.txt"))).toBe(join(repo, "src", "a.ts"));
	});

	test("an absolute path outside the old roots resolves", async () => {
		expect(await resolveReadable(join(base, "outside", "secret.txt"))).toBe(
			join(base, "outside", "secret.txt"),
		);
	});

	test("a file that does not exist is refused as missing", async () => {
		expect(resolveReadable(join(repo, "gone.ts"))).rejects.toThrow(/no file/);
	});
	test("a path that cannot be resolved for another reason is not called missing", async () => {
		const loop = join(repo, "loop");
		await symlink(loop, loop);
		await expect(resolveReadable(loop)).rejects.toMatchObject({ code: "ELOOP" });
	});
	test("a `..` segment is refused before the disk is touched", async () => {
		const traversal = `${repo}/../outside/secret.txt`;
		expect(resolveReadable(traversal)).rejects.toThrow(/absolute and cannot contain/);
	});
});

/**
 * A root reached through a symlink.
 *
 * `rootsFor` canonicalises the working directory, so its tree root and the real path
 * name the same directory.
 */
describe("a root that is itself a symlink", () => {
	let base: string;
	let link: string;
	let real: string;
	let outside: string;

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), "mica-rootlink-"));
		real = join(base, "real", "repo");
		await mkdir(join(real, "src"), { recursive: true });
		await writeFile(join(real, "src", "a.ts"), "export const a = 1;\n");
		link = join(base, "repo-link");
		await symlink(real, link);
		outside = join(base, "outside", "secret.txt");
		await mkdir(join(base, "outside"), { recursive: true });
		await writeFile(outside, "outside\n");
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
	});

	test("a file under it reads, rather than being refused as an escape", async () => {
		const roots = await rootsFor({ cwd: link, path: join(base, "s.jsonl") });
		expect(roots.repo).toBe(real);
		expect(await resolveReadable(join(link, "src", "a.ts"))).toBe(join(real, "src", "a.ts"));
	});

	test("the real path reads too, since both name the same file", async () => {
		const roots = await rootsFor({ cwd: link, path: join(base, "s.jsonl") });
		expect(roots.repo).toBe(real);
		expect(await resolveReadable(join(real, "src", "a.ts"))).toBe(join(real, "src", "a.ts"));
	});

	test("an outside path resolves too", async () => {
		const roots = await rootsFor({ cwd: link, path: join(base, "s.jsonl") });
		expect(roots.repo).toBe(real);
		expect(await resolveReadable(outside)).toBe(outside);
	});
});
