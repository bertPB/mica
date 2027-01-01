import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockState, StateInUse } from "./state-lock.ts";

const directory = mkdtempSync(join(tmpdir(), "mica-lock-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("a second process is refused until the first one is gone, however it ends", async () => {
	const program = `
		const { lockState } = await import(${JSON.stringify(join(import.meta.dir, "state-lock.ts"))});
		globalThis.unlock = lockState(${JSON.stringify(directory)});
		console.log("locked");
		setInterval(() => {}, 1000);`;
	const first = Bun.spawn([process.execPath, "-e", program], { stdout: "pipe" });
	await first.stdout.getReader().read();
	expect(() => lockState(directory)).toThrow(StateInUse);

	first.kill("SIGKILL");
	await first.exited;
	const unlock = lockState(directory);
	unlock();
	lockState(directory)();
}, 15_000);
