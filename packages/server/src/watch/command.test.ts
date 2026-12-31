import { expect, test } from "bun:test";
import { pollCommand } from "./command.ts";

const run = (command: string, everyMs = 1000) =>
	pollCommand({ kind: "command", command, cwd: process.cwd(), everyMs, timeoutMs: 60_000 });

test("returns the last 20 lines of successful output and caps the byte size", async () => {
	expect(await run("seq 1 25")).toEqual({
		status: "passed",
		detail: Array.from({ length: 20 }, (_, i) => i + 6).join("\n"),
	});
	const result = await run("printf '%02500d' 1");
	expect(result.status).toBe("passed");
	expect(Buffer.byteLength(result.detail ?? "")).toBe(2048);
});

test("strips ANSI controls and keeps only the last spinner frame per line", async () => {
	expect(await run("printf 'spin\\r\\033[2K\\033[32mready\\033[0m\\r\\nwait\\rdone\\n'")).toEqual({
		status: "passed",
		detail: "ready\ndone",
	});
});

test("keeps the final spinner frame before a trailing carriage return", async () => {
	expect(await run("printf 'frame 1\\rframe 2\\r'")).toEqual({
		status: "passed",
		detail: "frame 2",
	});
});

test("keeps stderr when a check is pending", async () => {
	expect(await run("printf 'not ready' >&2; exit 1")).toEqual({
		status: "pending",
		detail: "not ready",
	});
});

test("kills a hanging process group and retains its output", async () => {
	expect(await run("printf waiting; sleep 60 & wait", 200)).toEqual({
		status: "pending",
		detail: "waiting",
	});
});

test("a finished check leaves nothing it started running", async () => {
	const marker = `mica-watch-${process.pid}-${Date.now()}`;
	expect((await run(`(exec -a ${marker} sleep 30) >/dev/null 2>&1 & echo ok`)).status).toBe(
		"passed",
	);
	expect(await run(`(exec -a ${marker}-held sleep 30) & echo ok`, 5000)).toEqual({
		status: "passed",
		detail: "ok",
	});
	await Bun.sleep(100);
	expect(Bun.spawnSync(["pgrep", "-f", marker]).exitCode).toBe(1);
});
