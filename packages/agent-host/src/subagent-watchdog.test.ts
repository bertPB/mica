import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	judgeWithRegistry,
	parseWatchdogVerdict,
	subagentWatchdogExtension,
	transcriptExcerpt,
	WatchdogProgress,
} from "./subagent-watchdog.ts";

const dir = mkdtempSync(join(tmpdir(), "mica-watchdog-"));
const TRANSCRIPT = join(dir, "a1.output");
writeFileSync(
	TRANSCRIPT,
	`${JSON.stringify({ type: "tool_call", name: "bash", command: "bun test" })}\n`,
);

const managerKey = Symbol.for("pi-subagents:manager");
const globals = globalThis as Record<symbol, unknown>;
let shutdown: (() => void) | undefined;
afterEach(() => {
	shutdown?.();
	delete globals[managerKey];
	delete process.env.MICA_AGENT_CHECKIN_MINUTES;
});

function install({ idle = true, foreground = false } = {}) {
	const handlers = new Map<string, (event: unknown, ctx?: unknown) => void>();
	const requests: { prompt: string; resolve: (result: string) => void; reject: () => void }[] = [];
	const verdicts: unknown[] = [];
	const messages: unknown[] = [];
	let receive: ((event: unknown) => void) | undefined;
	const record = {
		attempt: 0,
		status: "running",
		startedAt: Date.now() - (idle ? 600_000 : 0),
		isBackground: !foreground,
		outputFile: TRANSCRIPT,
		attemptBrief: `Start${"x".repeat(7000)}End`,
		attemptSteers: ["Keep the migration"],
		session: {
			messages: [
				{ role: "user", content: `Start${"x".repeat(7000)}End` },
				{ role: "user", content: "Keep the migration" },
			],
			subscribe: (handler: (event: unknown) => void) => {
				receive = handler;
				return () => {
					receive = undefined;
				};
			},
		},
	};
	globals[managerKey] = { getRecord: () => record };
	process.env.MICA_AGENT_CHECKIN_MINUTES = "0.001";
	subagentWatchdogExtension(
		(_ctx, prompt) => new Promise((resolve, reject) => requests.push({ prompt, resolve, reject })),
	)({
		on: (name: string, handler: (event: unknown, ctx?: unknown) => void) =>
			handlers.set(name, handler),
		events: {
			on: (name: string, handler: (event: unknown) => void) => {
				handlers.set(name, handler);
				return () => handlers.delete(name);
			},
			emit: (_name: string, event: unknown) => verdicts.push(event),
		},
		sendMessage: (message: unknown, delivery: unknown) => messages.push({ message, delivery }),
	} as never);
	const start = () => handlers.get("subagents:started")?.({ id: "a1" });
	shutdown = () => handlers.get("session_shutdown")?.({});
	handlers.get("session_start")?.({}, {});
	start();
	return {
		requests,
		verdicts,
		messages,
		record,
		start,
		event: (event: unknown) => receive?.(event),
	};
}

test("active work needs no judgment and a length hit is visible immediately", async () => {
	const host = install({ idle: false });
	const response = (stopReason: string) =>
		host.event({ type: "message_end", message: { role: "assistant", stopReason } });
	response("length");
	expect(host.verdicts).toEqual([{ id: "a1", verdict: "Response hit the output token limit" }]);
	await Bun.sleep(90);
	expect(host.requests).toHaveLength(1);
	response("stop");
	await Bun.sleep(125);
	host.requests[0]?.resolve("NEEDS-ATTENTION");
	await Bun.sleep(0);
	expect(host.messages).toEqual([]);
});

test("judges an idle child once with its bounded brief, steering and transcript", async () => {
	const host = install();
	await Bun.sleep(90);
	const request = host.requests[0];
	expect(request?.prompt).toContain("Start");
	expect(request?.prompt).toContain("End");
	expect(request?.prompt).toContain("[shortened]");
	expect(request?.prompt).toContain("Keep the migration");
	expect(request?.prompt).toContain("bun test");
	request?.resolve("OK\nNEEDS-ATTENTION");
	await Bun.sleep(125);
	expect(host.requests).toHaveLength(1);
	expect(host.verdicts).toEqual([{ id: "a1", verdict: "OK" }]);
	expect(host.messages).toEqual([]);
});

test("discards stale judgments and delivers a current alarm as a steer", async () => {
	const host = install();
	await Bun.sleep(90);
	host.record.attempt++;
	host.start();
	host.requests[0]?.resolve("NEEDS-ATTENTION: stale");
	await Bun.sleep(90);
	expect(host.verdicts).toEqual([]);
	host.requests[1]?.resolve("NEEDS-ATTENTION: stalled");
	await Bun.sleep(125);
	expect(host.requests).toHaveLength(2);
	expect(host.verdicts).toEqual([{ id: "a1", verdict: "NEEDS-ATTENTION: stalled" }]);
	expect(host.messages).toEqual([
		expect.objectContaining({ delivery: { deliverAs: "steer", triggerTurn: true } }),
	]);
});

test("detects stalls, tool deadlines and failure streaks without flagging active work", () => {
	const progress = new WatchdogProgress(0);
	const send = (event: unknown, now: number) => progress.event(event as never, now);
	const kinds = (now: number) => [...progress.signals(now)].map(({ kind }) => kind);
	expect(kinds(299_999)).toEqual([]);
	expect(kinds(300_000)).toEqual(["idle"]);
	send(
		{ type: "tool_execution_start", toolCallId: "slow", toolName: "bash", args: { timeout: 900 } },
		0,
	);
	expect(kinds(300_000)).toEqual([]);
	expect(kinds(600_000)).toEqual([]);
	expect(kinds(900_000)).toEqual(["tool-timeout"]);
	send({ type: "tool_execution_end", toolCallId: "slow", isError: false }, 901_000);
	expect(kinds(901_000)).toEqual([]);
	for (let index = 0; index < 5; index++) {
		send(
			{
				type: "tool_execution_start",
				toolCallId: "retry",
				toolName: "bash",
				args: { command: "test" },
			},
			502_000,
		);
		send({ type: "tool_execution_end", toolCallId: "retry", isError: true }, 502_000);
		if (index === 2) expect(kinds(502_000)).toEqual(["repeated-error"]);
	}
	expect(kinds(502_000)).toEqual(["repeated-error", "error-streak"]);
});

test("waits for output-limit recovery, detects provider errors and parses exact verdicts", () => {
	const progress = new WatchdogProgress(0);
	const stop = (stopReason: string) =>
		progress.event({ type: "message_end", message: { role: "assistant", stopReason } } as never, 1);
	stop("length");
	expect([...progress.signals(1)][0]?.kind).toBe("length");
	stop("stop");
	stop("length");
	stop("length");
	expect([...progress.signals(1)][0]?.kind).toBe("length");
	stop("error");
	expect([...progress.signals(1)][0]?.kind).toBe("provider");
	expect(parseWatchdogVerdict("OK\nNEEDS-ATTENTION").verdict).toBe("OK");
	expect(parseWatchdogVerdict("maybe NEEDS-ATTENTION").verdict).toBe("UNKNOWN");
	expect(parseWatchdogVerdict("NEEDS-ATTENTION: stuck").verdict).toBe("NEEDS-ATTENTION");
});

test("publishes a foreground judgment without messaging the blocked parent", async () => {
	const host = install({ foreground: true });
	await Bun.sleep(90);
	host.requests[0]?.resolve("NEEDS-ATTENTION: stalled");
	await Bun.sleep(0);
	expect(host.verdicts).toEqual([{ id: "a1", verdict: "NEEDS-ATTENTION: stalled" }]);
	expect(host.messages).toEqual([]);
});

test("the excerpt keeps whole recent lines and shortens the huge ones", () => {
	const path = join(dir, "long.output");
	const filler = Array.from({ length: 2_000 }, (_, index) => `{"step":${index}}`).join("\n");
	writeFileSync(path, `${filler}\n{"result":"${"x".repeat(50_000)}"}\n{"step":"last"}\n`);
	const excerpt = transcriptExcerpt(path) ?? "";
	const lines = excerpt.split("\n");
	expect(lines.at(-1)).toBe('{"step":"last"}');
	expect(lines.at(-2)).toEndWith("…[line shortened]");
	// Steps before the huge result still fit, and every line is a whole one.
	expect(lines.length).toBeGreaterThan(100);
	expect(lines.every((line) => line.startsWith("{"))).toBe(true);
	expect(excerpt.length).toBeLessThan(28 * 1024);
	expect(transcriptExcerpt(join(dir, "missing.output"))).toBeUndefined();
});

test("uses the resumed brief and only current steering", async () => {
	const host = install();
	host.record.attempt++;
	host.record.attemptBrief = `New assignment ${"x".repeat(4000)} keep this constraint`;
	host.record.attemptSteers = ["Current steer"];
	host.start();
	await Bun.sleep(90);
	const prompt = host.requests[0]?.prompt;
	expect(prompt).toContain("keep this constraint");
	expect(prompt).toContain("Current steer");
	expect(prompt).not.toContain("Keep the migration");
});

test("backs off after failures and verdicts but deduplicates delivered alerts", async () => {
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	try {
		const host = install();
		await Bun.sleep(90);
		host.requests[0]?.reject();
		await Bun.sleep(90);
		expect(host.requests).toHaveLength(1);
		expect(host.verdicts).toEqual([]);
		now += 180_000;
		await Bun.sleep(90);
		host.requests[1]?.resolve("UNKNOWN");
		await Bun.sleep(90);
		expect(host.requests).toHaveLength(2);
		now += 180_000;
		await Bun.sleep(90);
		host.requests[2]?.resolve("NEEDS-ATTENTION");
		await Bun.sleep(0);
		now += 180_000;
		await Bun.sleep(90);
		expect(host.requests).toHaveLength(3);
		expect(host.messages).toHaveLength(1);
	} finally {
		clock.mockRestore();
	}
});

test("judges a new timeout before retrying an eligible length signal", async () => {
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	try {
		const host = install({ idle: false });
		host.event({ type: "message_end", message: { role: "assistant", stopReason: "length" } });
		host.event({
			type: "tool_execution_start",
			toolCallId: "slow",
			toolName: "bash",
			args: { timeout: 1 },
		});
		await Bun.sleep(90);
		expect(host.requests[0]?.prompt).toContain("Signal (length)");
		host.requests[0]?.resolve("OK");
		await Bun.sleep(0);
		now += 180_000;
		await Bun.sleep(90);
		expect(host.requests[1]?.prompt).toContain("Signal (tool-timeout)");
	} finally {
		clock.mockRestore();
	}
});

test("repeated tool failures separate error evidence and recovery episodes", () => {
	const progress = new WatchdogProgress(0);
	let id = 0;
	const call = (error?: string, command = "test") => {
		const toolCallId = String(++id);
		progress.event(
			{ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } } as never,
			id,
		);
		progress.event(
			{
				type: "tool_execution_end",
				toolCallId,
				isError: !!error,
				result: { content: [{ type: "text", text: error }] },
			} as never,
			id,
		);
	};
	const failures = () => [...progress.signals(id)].filter(({ kind }) => kind === "repeated-error");
	call("timed out after 1s");
	call("timed out after 2s");
	call("timed out after 3s", "other");
	expect(failures()).toEqual([]);
	call("timed out after 4s");
	const first = failures()[0];
	expect(first?.evidence).toContain("failed 3 times");
	expect(first?.evidence).toContain("timed out after 4s");
	call();
	call("denied");
	call("denied");
	call("denied");
	expect(failures()[0]?.key).not.toBe(first?.key);
});

test("intentional waits do not time out", () => {
	const progress = new WatchdogProgress(0);
	for (const [toolName, args] of [
		["ask_user", {}],
		["get_subagent_result", { wait: true }],
		["Agent", { run_in_background: false }],
	]) {
		progress.event(
			{ type: "tool_execution_start", toolCallId: toolName, toolName, args } as never,
			0,
		);
	}
	expect([...progress.signals(900_000)]).toEqual([]);
});

test("a stuck github_watch registration times out", () => {
	const progress = new WatchdogProgress(0);
	progress.event(
		{
			type: "tool_execution_start",
			toolCallId: "watch",
			toolName: "github_watch",
			args: {},
		} as never,
		0,
	);
	expect([...progress.signals(900_000)]).toEqual([
		expect.objectContaining({ kind: "tool-timeout", key: "watch" }),
	]);
});

test("an unavailable pinned model falls back, while invalid type is logged once", async () => {
	const path = "@tintinweb/pi-subagents/src/agent-types.ts";
	const { registerAgents } = await import(path);
	const old = process.env.MICA_AGENT_CHECKIN_AGENT;
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	const parent = { id: "parent", provider: "parent" };
	const ctx = {
		model: parent,
		modelRegistry: {
			getAll: () => [],
			streamSimple: (model: unknown) => {
				expect(model).toBe(parent);
				return {
					result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "OK" }] }),
				};
			},
		},
	} as never;
	const judge = () => judgeWithRegistry(ctx, "evidence", new AbortController().signal);
	try {
		registerAgents(new Map([["WatchdogTest", { model: "not-available" }]]));
		process.env.MICA_AGENT_CHECKIN_AGENT = "WatchdogTest";
		expect(await judge()).toBe("OK");
		process.env.MICA_AGENT_CHECKIN_AGENT = "InvalidWatchdogTest";
		await expect(judge()).rejects.toThrow("Unknown watchdog agent type");
		await expect(judge()).rejects.toThrow("Unknown watchdog agent type");
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
		registerAgents(new Map());
		if (old === undefined) delete process.env.MICA_AGENT_CHECKIN_AGENT;
		else process.env.MICA_AGENT_CHECKIN_AGENT = old;
	}
});

test("the idle threshold is fixed even when the obsolete override is set", async () => {
	const key = "MICA_AGENT_IDLE_MINUTES";
	const previous = process.env[key];
	process.env[key] = "60";
	try {
		const host = install();
		await Bun.sleep(90);
		expect(host.requests).toHaveLength(1);
	} finally {
		if (previous === undefined) delete process.env[key];
		else process.env[key] = previous;
	}
});
