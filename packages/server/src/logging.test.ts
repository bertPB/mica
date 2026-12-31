import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appended } from "./append-queue.ts";
import {
	createDiagnosticLogger,
	createFileSink,
	fanOut,
	parseDiagnosticLogLevel,
	redactDiagnosticText,
	selectOverlappingCommands,
	watchEventLoop,
} from "./logging.ts";

describe("diagnostic log levels", () => {
	test("info keeps important records and drops debug records", () => {
		const lines: string[] = [];
		const logger = createDiagnosticLogger({
			level: "info",
			write: (line) => lines.push(line),
			now: () => Date.parse("2026-09-01T12:00:00.000Z"),
		});

		logger.debug("debug.record");
		logger.info("info.record", { sessionId: "session-1" });
		logger.error("error.record", { errorCode: "agent_unavailable" });

		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0] ?? "{}")).toEqual({
			sessionId: "session-1",
			timestamp: "2026-09-01T12:00:00.000Z",
			level: "info",
			event: "info.record",
		});
		expect(logger.enabled("debug")).toBe(false);
		expect(logger.enabled("warn")).toBe(true);
	});

	test("invalid levels use info and debug enables all records", () => {
		expect(parseDiagnosticLogLevel("DEBUG")).toBe("debug");
		expect(parseDiagnosticLogLevel("not-a-level")).toBe("info");

		const logger = createDiagnosticLogger({ level: "debug", write: () => undefined });
		expect(logger.enabled("error")).toBe(true);
		expect(logger.enabled("debug")).toBe(true);
	});
});

describe("diagnostic field safety", () => {
	test("redacts secret fields without hiding safe state fields", () => {
		const lines: string[] = [];
		const logger = createDiagnosticLogger({ level: "debug", write: (line) => lines.push(line) });

		logger.debug("child.stderr", {
			content: "the prompt must not be recorded",
			contentIndex: 3,
			authorization: "Bearer secret-value",
			childToken: "child_secret-value",
			note: "sk-ant-api-value",
		});

		const record = JSON.parse(lines[0] ?? "{}");
		expect(record.content).toBe("[redacted]");
		expect(record.contentIndex).toBe(3);
		expect(record.authorization).toBe("[redacted]");
		expect(record.childToken).toBe("[redacted]");
		expect(record.note).toBe("[redacted]");
		expect(lines[0]).not.toContain("prompt must not be recorded");
		expect(lines[0]).not.toContain("secret-value");
	});

	test("bounds free text", () => {
		const safe = redactDiagnosticText("x".repeat(4_100));
		expect(safe).toHaveLength(4_000);
		expect(safe.startsWith("[truncated] ")).toBe(true);
	});

	test("a broken log sink cannot interrupt the caller", () => {
		const logger = createDiagnosticLogger({
			write: () => {
				throw new Error("sink failed");
			},
		});
		expect(() => logger.info("ignored.failure")).not.toThrow();
	});
});

/*
 * Container logs live and die with the container, and a deploy replaces it. Every
 * failure here has been diagnosed out of those logs, so the deploy carrying one
 * fix destroyed the evidence for the next failure — a turn was cut off mid-thought
 * and nothing anywhere recorded why.
 */
describe("a log that outlives the container", () => {
	const roots: string[] = [];
	afterEach(async () => {
		while (roots.length > 0) {
			const root = roots.pop();
			if (root) await rm(root, { recursive: true, force: true });
		}
	});

	async function scratch(): Promise<string> {
		const root = await mkdtemp(join(tmpdir(), "mica-log-"));
		roots.push(root);
		return root;
	}

	test("writes each record as its own line, making the directory it needs", async () => {
		const root = await scratch();
		// A directory that does not exist yet: the mounted path is empty on a new host.
		const path = join(root, "nested", "mica.log");
		const sink = createFileSink(path);

		sink('{"event":"one"}');
		sink('{"event":"two"}');
		await appended(path);

		expect(await Bun.file(path).text()).toBe('{"event":"one"}\n{"event":"two"}\n');
	});

	test("rolls one generation aside rather than growing without end", async () => {
		const root = await scratch();
		const path = join(root, "mica.log");
		const sink = createFileSink(path, { maxBytes: 40 });

		for (const letter of ["a", "b", "c"]) {
			sink(letter.repeat(20));
			await appended(path);
		}

		// The newest is live, and the generation behind it is still readable.
		expect(await Bun.file(path).text()).toBe("cccccccccccccccccccc\n");
		expect(await Bun.file(`${path}.1`).text()).toContain("bbbbbbbbbbbbbbbbbbbb");
	});

	test("a sink that cannot write does not take the caller down", async () => {
		// A path whose parent cannot be made: logging must never be the thing that fails.
		const path = "/proc/mica-cannot-exist/log";
		expect(() => createFileSink(path)('{"event":"whatever"}')).not.toThrow();
		await appended(path);
	});

	test("fanOut reaches every sink", () => {
		const seen: string[] = [];
		fanOut(
			(line) => seen.push(`a:${line}`),
			(line) => seen.push(`b:${line}`),
		)("x");
		expect(seen).toEqual(["a:x", "b:x"]);
	});
});

/*
 * An await and a blocked loop look identical from outside: both are a server that
 * says nothing. Twice in one day a stall was called "the loop must have been
 * blocked" from the absence of evidence — a gap in the log, a timer that should
 * have fired and had not. This is the thing that can actually tell.
 */
describe("watching for a loop that stops running", () => {
	test("says nothing while the loop is running", async () => {
		const lines: string[] = [];
		const logger = createDiagnosticLogger({ level: "debug", write: (line) => lines.push(line) });
		const stop = watchEventLoop(logger);
		// Several ticks' worth of an unblocked loop.
		await Bun.sleep(900);
		stop();

		expect(lines.filter((line) => line.includes("loop.blocked"))).toEqual([]);
	});

	test("reports how long the loop was gone, once it is back", async () => {
		const lines: string[] = [];
		const logger = createDiagnosticLogger({ level: "debug", write: (line) => lines.push(line) });
		const stop = watchEventLoop(logger);

		// Hold the loop the only way it can be held: without yielding.
		const busy = () => {
			const until = performance.now() + 1_500;
			while (performance.now() < until) {
				// Busy on purpose. This is what a long synchronous parse looks like.
			}
		};
		busy();
		await Bun.sleep(400);
		Bun.sleepSync(1_500);
		await Bun.sleep(400);
		stop();

		const blocked = lines
			.filter((line) => line.includes("loop.blocked"))
			.map((line) => JSON.parse(line) as { blockedMs: number; cpuMs?: number });
		expect(blocked).toHaveLength(2);
		for (const { blockedMs } of blocked) {
			expect(blockedMs).toBeGreaterThanOrEqual(1_000);
			expect(blockedMs).toBeLessThan(5_000);
		}
		if (process.platform !== "linux") return;
		// Computing and waiting take equally long. Only the CPU time tells them apart.
		const [computed, waited] = blocked.map(({ cpuMs }) => cpuMs!);
		expect(waited!).toBeLessThan(computed! / 2);
	});

	test("still reports the stall where the kernel gives no CPU times", async () => {
		const lines: string[] = [];
		const logger = createDiagnosticLogger({ level: "debug", write: (line) => lines.push(line) });
		const stop = watchEventLoop(logger, undefined, "/proc/mica-cannot-exist");
		Bun.sleepSync(1_500);
		await Bun.sleep(300);
		stop();

		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("blockedMs");
		expect(lines[0]).not.toContain("cpu");
	});
});

describe("socket command overlap tracking", () => {
	test("returns commands whose runs intersect the blocked window", () => {
		expect(
			selectOverlappingCommands(
				[
					{ command: "finished-before", startedAt: 0, endedAt: 10 },
					{ command: "long-read", sessionId: "session-1", startedAt: 10, endedAt: 40 },
					{ command: "still-running", startedAt: 35 },
				],
				20,
				50,
			),
		).toEqual([
			{ command: "long-read", sessionId: "session-1", ms: 20 },
			{ command: "still-running", ms: 15 },
		]);
	});
});
