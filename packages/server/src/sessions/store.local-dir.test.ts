import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "./store.ts";

test("sessionLocalDir resolves the listed transcript and rejects unknown ids", async () => {
	const root = await mkdtemp(join(tmpdir(), "session-local-"));
	const store = new SessionStore({ sessionsRoot: root });
	try {
		await mkdir(join(root, "project"));
		await writeFile(
			join(root, "project", "session.jsonl"),
			`${JSON.stringify({
				type: "session",
				version: 3,
				id: "known",
				timestamp: new Date().toISOString(),
				cwd: root,
			})}\n`,
		);
		expect(await store.sessionLocalDir("known")).toBe(join(root, "project", "session", "local"));
		await expect(store.sessionLocalDir("../unknown")).rejects.toThrow("Session not found");
	} finally {
		store.close();
		await rm(root, { recursive: true, force: true });
	}
});
