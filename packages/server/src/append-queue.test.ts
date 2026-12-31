import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appended, appendInOrder } from "./append-queue.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "mica-append-"));
	roots.push(root);
	return root;
}

const LINES = Array.from({ length: 500 }, (_, i) => `line ${i}\n`);

describe("appendInOrder", () => {
	test("keeps call order, also for lines that arrive while a write is running", async () => {
		const path = join(await scratch(), "log");
		for (const [i, line] of LINES.entries()) {
			appendInOrder(path, line);
			if (i % 50 === 0) await Bun.sleep(1);
		}
		await appended(path);
		expect(await Bun.file(path).text()).toBe(LINES.join(""));
	});

	test("drops the oldest waiting text and says so when the disk cannot keep up", async () => {
		const path = join(await scratch(), "log");
		for (const line of LINES) appendInOrder(path, line, { maxWaitingBytes: 100 });
		await appended(path);
		const text = await Bun.file(path).text();
		expect(text).toMatch(/^\n\[mica: \d+ bytes dropped here, the disk was too slow\]\n/);
		expect(text).toEndWith("line 498\nline 499\n");
		expect(text.length).toBeLessThan(200);
	});

	test("reports a failed write and carries on once the file can be written", async () => {
		const path = join(await scratch(), "log");
		await mkdir(path);
		const errors: unknown[] = [];
		const onError = (error: unknown) => errors.push(error);
		appendInOrder(path, "lost\n", { onError });
		await appended(path);
		expect(errors).toHaveLength(1);
		await rm(path, { recursive: true });
		appendInOrder(path, "kept\n", { onError });
		await appended(path);
		expect(await Bun.file(path).text()).toBe("kept\n");
	});

	// Each ending happens once in the same tick as the last lines and once with a write under way.
	const endings = {
		"a normal exit": ["process.exit(0)", 0],
		SIGTERM: ['process.kill(process.pid, "SIGTERM")', 0],
		"an uncaught error": ['throw new Error("fatal")', 1],
		"an unhandled rejection": ['Promise.reject(new Error("fatal"))', 1],
	} as const;
	for (const [name, [end, exitCode]] of Object.entries(endings))
		for (const during of ["before the write starts", "during a write"])
			test(`writes every line once on ${name} ${during}`, async () => {
				const path = join(await scratch(), "new", "log");
				const child = Bun.spawn(
					[
						process.execPath,
						"-e",
						`import { appendInOrder } from ${JSON.stringify(join(import.meta.dir, "append-queue.ts"))};
						process.on("SIGTERM", () => process.exit(0));
						setInterval(() => {}, 1000);
						const line = (i) => appendInOrder(${JSON.stringify(path)}, "line " + i + "\\n");
						for (let i = 0; i < 250; i++) line(i);
						${during === "during a write" ? "await new Promise(setImmediate);" : ""}
						for (let i = 250; i < 500; i++) line(i);
						${end};`,
					],
					{ stdout: "ignore", stderr: "ignore" },
				);
				expect(await child.exited).toBe(exitCode);
				expect(await Bun.file(path).text()).toBe(LINES.join(""));
			});
});
