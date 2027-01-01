import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "./store.ts";

const original = process.env.MICA_WORKSPACE_MOUNT;
afterEach(() => {
	if (original === undefined) delete process.env.MICA_WORKSPACE_MOUNT;
	else process.env.MICA_WORKSPACE_MOUNT = original;
});

test("without a path, the mounted workspace is listed, or else the home directory", async () => {
	const root = await mkdtemp(join(tmpdir(), "first-folder-"));
	const store = new SessionStore({ sessionsRoot: root });
	const workspace = join(root, "workspace");
	const other = join(root, "other");
	try {
		await mkdir(workspace);
		await mkdir(other);

		process.env.MICA_WORKSPACE_MOUNT = workspace;
		expect((await store.listDirectories()).path).toBe(workspace);
		expect((await store.listDirectories(other)).path).toBe(other);

		process.env.MICA_WORKSPACE_MOUNT = join(root, "missing");
		expect((await store.listDirectories()).path).toBe(homedir());

		delete process.env.MICA_WORKSPACE_MOUNT;
		expect((await store.listDirectories()).path).toBe(homedir());
	} finally {
		store.close();
		await rm(root, { recursive: true, force: true });
	}
});
