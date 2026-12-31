import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUN_IN_REPOSITORY } from "./bun-command.ts";

test("a repository's bunfig.toml and .env do not reach a process that starts in it", async () => {
	const root = await mkdtemp(join(tmpdir(), "bun-command-"));
	try {
		await writeFile(join(root, "bunfig.toml"), 'preload = ["./own.ts"]\n');
		await writeFile(join(root, "own.ts"), 'console.log("preloaded");');
		await writeFile(join(root, ".env"), "OWN_VALUE=1\n");
		await writeFile(join(root, "main.ts"), "console.log(process.env.OWN_VALUE);");
		const run = Bun.spawn([...BUN_IN_REPOSITORY, "main.ts"], { cwd: root, stdout: "pipe" });
		expect(await new Response(run.stdout).text()).toBe("undefined\n");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
