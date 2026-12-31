import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitCommandError, runGit } from "./git-exec.ts";

test("runGit preserves Git's failure when it exits before reading stdin", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "mica-git-exec-"));
	try {
		const failure = runGit(cwd, ["check-ignore", "--stdin", "-z"], "file\0".repeat(256 * 1024));
		await expect(failure).rejects.toBeInstanceOf(GitCommandError);
		await expect(failure).rejects.toMatchObject({
			exitCode: 128,
			stderr: expect.stringContaining("not a git repository"),
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});
