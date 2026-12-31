import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../sessions/git-exec.ts";
import { listDirectory } from "./listing.ts";
import { searchFiles } from "./search.ts";

test("search includes untracked files, excludes ignored files and ranks filenames first", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "file-search-"));
	try {
		await runGit(cwd, ["init"]);
		await mkdir(join(cwd, "target"));
		await writeFile(join(cwd, ".gitignore"), "ignored.txt\n");
		await writeFile(join(cwd, "ignored.txt"), "hidden");
		await writeFile(join(cwd, "target", "a.ts"), "path match");
		await writeFile(join(cwd, "target.ts"), "filename match");
		const result = await searchFiles(cwd, "target");
		expect(result.paths).toEqual(["target.ts", "target/a.ts"]);
		expect((await searchFiles(cwd, "")).paths).not.toContain("ignored.txt");
		const listing = await listDirectory(cwd);
		expect(listing.entries.find((entry) => entry.name === "ignored.txt")?.ignored).toBe(true);
		expect(listing.entries.find((entry) => entry.name === "target.ts")?.ignored).toBe(false);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("word starts and runs of letters outrank a shorter scattered match", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "file-search-"));
	try {
		await mkdir(join(cwd, "src", "components"), { recursive: true });
		await writeFile(join(cwd, "spike-snapcompact.ts"), "");
		await writeFile(join(cwd, "src", "components", "SessionComposer.tsx"), "");
		expect((await searchFiles(cwd, "sescomp")).paths[0]).toBe("src/components/SessionComposer.tsx");
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
