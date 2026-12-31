import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostSessionClient } from "@mica/agent-host";
import type { SessionEvent, SessionState } from "@mica/protocol";
import { MicaError } from "@mica/protocol";
import { AgentRunner } from "../agent/runner.ts";
import { encodeCwd, sessionScratchDir, subagentOutputPath } from "./transcript.ts";

const state = (sessionId: string, override: Partial<SessionState> = {}): SessionState => ({
	sessionId,
	sessionPath: join(tmpdir(), `${sessionId}.jsonl`),
	model: { provider: "faux", id: "faux-1" },
	isStreaming: false,
	isCompacting: false,
	steeringMode: "all",
	followUpMode: "all",
	interruptMode: "immediate",
	autoCompactionEnabled: true,
	fastModeEnabled: false,
	fastModeActive: false,
	tokensPerSecond: null,
	messageCount: 0,
	queuedMessageCount: 0,
	...override,
});

function fakeHost(sessionState: SessionState): HostSessionClient {
	const host = {
		open: async () => ({ state: sessionState, sessionPath: sessionState.sessionPath }),
		send: async (command: { type: string }) =>
			command.type === "session.state" ? { kind: "state", state: sessionState } : { kind: "ok" },
		onEvent: (_listener: (event: SessionEvent, sequence: number) => void) => () => undefined,
		onToolCall: (_listener: unknown) => () => undefined,
		onApproval: (_listener: unknown) => () => undefined,
		onGone: (_listener: unknown) => () => undefined,
		onGap: (_listener: unknown) => () => undefined,
		resolveToolCall: async () => undefined,
		resolveApproval: async () => undefined,
		close: async () => undefined,
	};
	return host as unknown as HostSessionClient;
}

async function harness(sessionOverride: Partial<SessionState> = {}) {
	const cwd = join(tmpdir(), `mica-subagent-reader-${crypto.randomUUID()}`);
	const sessionId = `session-${crypto.randomUUID()}`;
	const sessionState = state(sessionId, sessionOverride);
	const runner = new AgentRunner({
		cwd,
		host: fakeHost(sessionState),
		onEvent: () => undefined,
	});
	await runner.start();
	const cleanup = () =>
		rm(join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, encodeCwd(cwd), sessionId), {
			recursive: true,
			force: true,
		});
	return { cwd, sessionId, runner, cleanup };
}

const line = (value: unknown) => `${JSON.stringify(value)}\n`;

function userEntry(agentId: string, text: string) {
	return {
		isSidechain: true,
		agentId,
		type: "user",
		message: { role: "user", content: text },
		timestamp: "2026-09-04T12:00:00.000Z",
	};
}

function assistantEntry(agentId: string) {
	return {
		isSidechain: true,
		agentId,
		type: "assistant",
		message: {
			role: "assistant",
			provider: "faux",
			model: "faux-1",
			content: [
				{ type: "thinking", thinking: "I will inspect the file." },
				{ type: "text", text: "Done." },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/index.ts" } },
			],
			usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3 },
			stopReason: "toolUse",
		},
		timestamp: "2026-09-04T12:00:01.000Z",
	};
}

describe("subagent output transcripts", () => {
	test("reads complete entries and ignores a torn final line", async () => {
		const { cwd, sessionId, runner, cleanup } = await harness();
		try {
			const path = subagentOutputPath(cwd, sessionId, "helper");
			await mkdir(dirname(path), { recursive: true });
			const complete =
				line(userEntry("helper", "Inspect the file.")) + line(assistantEntry("helper"));
			const torn =
				'{"isSidechain":true,"agentId":"helper","type":"assistant","message":{"role":"assistant"';
			await writeFile(path, complete + torn, "utf8");

			const transcript = await runner.getSubagentTranscript("helper");
			expect(transcript.nextByte).toBe(Buffer.byteLength(complete + torn));
			expect(transcript.reset).toBe(false);
			expect(transcript.messages).toHaveLength(2);
			expect(transcript.messages[0]).toMatchObject({
				id: "msg:0",
				role: "user",
				content: [{ type: "text", text: "Inspect the file." }],
			});
			expect(transcript.messages[1]).toMatchObject({
				id: "msg:1",
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "I will inspect the file." },
					{ type: "text", text: "Done." },
					{
						type: "toolCall",
						id: "call-1",
						name: "read",
						arguments: { path: "src/index.ts" },
					},
				],
			});
		} finally {
			await cleanup();
		}
	});

	test("does not read a queued workflow placeholder before it has a worker id", async () => {
		const workflowId = "wf_workflow-01";
		const workerId = `${workflowId}-worker-0`;
		const { cwd, sessionId, runner, cleanup } = await harness({
			agentRuns: {
				[workerId]: { id: workerId, state: "queued", workflowId, workflowIndex: 0 },
			},
			workflowRuns: {
				[workflowId]: {
					id: workflowId,
					name: "Queued",
					status: "running",
					recovery: "live",
					childAgentIds: [],
					startedAt: 1_000,
				},
			},
		});
		try {
			const path = subagentOutputPath(cwd, sessionId, workerId);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, line(userEntry(workerId, "must stay unread")), "utf8");

			const transcript = await runner.getSubagentTranscript(workerId);
			expect(transcript).toMatchObject({ unavailable: true, reset: true, messages: [] });
		} finally {
			await cleanup();
		}
	});

	test("marks a missing helper transcript unavailable instead of implying an empty result", async () => {
		const { runner, cleanup } = await harness();
		try {
			const transcript = await runner.getSubagentTranscript("not-written");
			expect(transcript).toMatchObject({
				unavailable: true,
				reset: true,
				nextByte: 0,
				messages: [],
			});
		} finally {
			await cleanup();
		}
	});

	test("refuses path-like helper ids", async () => {
		const { runner, cleanup } = await harness();
		try {
			for (const agentId of ["../etc", "..", "sub/dir", "a\\b"]) {
				await expect(runner.getSubagentTranscript(agentId)).rejects.toMatchObject({
					code: "invalid_request",
				});
			}
		} finally {
			await cleanup();
		}
	});

	test("reads only entries appended after the cursor", async () => {
		const { cwd, sessionId, runner, cleanup } = await harness();
		try {
			const path = subagentOutputPath(cwd, sessionId, "helper");
			await mkdir(dirname(path), { recursive: true });
			const first = line(userEntry("helper", "First"));
			await writeFile(path, first, "utf8");
			const initial = await runner.getSubagentTranscript("helper");
			await writeFile(path, first + line(assistantEntry("helper")), "utf8");

			const transcript = await runner.getSubagentTranscript("helper", initial.nextByte);
			expect(transcript.reset).toBe(false);
			expect(transcript.messages).toHaveLength(1);
			expect(transcript.messages[0]).toMatchObject({ id: "msg:1", role: "assistant" });
		} finally {
			await cleanup();
		}
	});

	test("resets when the file is shorter than the cursor", async () => {
		const { cwd, sessionId, runner, cleanup } = await harness();
		try {
			const path = subagentOutputPath(cwd, sessionId, "helper");
			await mkdir(dirname(path), { recursive: true });
			const first = line(userEntry("helper", "First")) + line(assistantEntry("helper"));
			await writeFile(path, first, "utf8");
			const initial = await runner.getSubagentTranscript("helper");
			await writeFile(path, line(userEntry("helper", "Only this remains")), "utf8");

			const transcript = await runner.getSubagentTranscript("helper", initial.nextByte);
			expect(transcript.reset).toBe(true);
			expect(transcript.messages).toHaveLength(1);
			expect(transcript.messages[0]).toMatchObject({
				id: "msg:0",
				content: [{ type: "text", text: "Only this remains" }],
			});
		} finally {
			await cleanup();
		}
	});
});

describe("the scratch directory a delete removes", () => {
	/*
	 * This path is handed to a recursive delete, and the id in it is read from a
	 * session header rather than sent by a client. A file in the sessions root can
	 * be written by the agent itself, so the id is checked rather than trusted: an
	 * empty one names the directory holding every conversation in the project, and
	 * `..` names the temp directory.
	 */
	const OUT = ["", "..", ".", "../..", "a/b", "a\\\\b", "s 1", "s.1"];

	test("refuses an id that could name anywhere but one directory", () => {
		for (const id of OUT) {
			expect(() => sessionScratchDir("/work/a", id)).toThrow(MicaError);
		}
	});

	test("refuses a working directory that encodes to a climb", () => {
		expect(encodeCwd("/..")).toBe("..");
		expect(() => sessionScratchDir("/..", "s1")).toThrow(MicaError);
		expect(() => sessionScratchDir("", "s1")).toThrow(MicaError);
	});

	test("accepts what real sessions carry", () => {
		const path = sessionScratchDir(
			"/home/you/Projects/mica-pi/.spike-scratch/dev",
			"01a04416-e107-7000-ae22-8eb69abf2d18",
		);
		expect(path).toContain("home-you-Projects-mica-pi-.spike-scratch-dev");
		expect(path.endsWith("01a04416-e107-7000-ae22-8eb69abf2d18")).toBe(true);
	});

	/* The helper path is built on the same directory, so it inherits the refusal. */
	test("the helper path refuses the same ids", () => {
		expect(() => subagentOutputPath("/work/a", "..", "agent-1")).toThrow(MicaError);
		expect(() => subagentOutputPath("/work/a", "s1", "../x")).toThrow(MicaError);
	});
});
