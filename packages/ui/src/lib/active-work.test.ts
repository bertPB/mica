import { describe, expect, test } from "bun:test";
import type { ChatMessage, GitHubWatch, WorkflowRun } from "@mica/protocol";
import {
	buildActiveWorkModel,
	buildHelperRows,
	describeWatch,
	failedBeside,
	formatDurationMs,
	formatTokens,
	lastHelperTool,
	liveWork,
} from "./active-work.ts";
import type { SubagentRun } from "./subagent-runs.ts";

function toolCall(name: string, id: string, index: number, timestamp: number): ChatMessage {
	return {
		role: "assistant",
		id: `msg:${index}`,
		index,
		timestamp,
		content: [{ type: "toolCall", id, name, arguments: {} }],
	};
}

function toolResult(id: string, index: number, timestamp: number): ChatMessage {
	return {
		role: "toolResult",
		id: `msg:${index}`,
		index,
		timestamp,
		toolCallId: id,
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: "done" }],
	};
}

describe("last helper tool", () => {
	test("reports the newest completed call and its duration", () => {
		const earlier = toolCall("grep", "call-1", 1, 1_000);
		const latest = toolCall("read", "call-2", 3, 2_000);

		expect(
			lastHelperTool(
				[earlier, toolResult("call-1", 2, 1_100), latest, toolResult("call-2", 4, 2_750)],
				5_000,
				false,
			),
		).toEqual({ name: "read", calledAt: 2_000, durationMs: 750, inProgress: false });
	});

	test("shows elapsed time for an in-progress call without a result", () => {
		const call = toolCall("bash", "call-3", 1, 2_000);
		expect(lastHelperTool([call], 5_000, true)).toEqual({
			name: "bash",
			calledAt: 2_000,
			durationMs: 3_000,
			inProgress: true,
		});
	});
	test("keeps unknown call times from producing a bogus duration", () => {
		const call = toolCall("bash", "call-4", 1, 0);
		expect(lastHelperTool([call], 60_000, true)).toEqual({ name: "bash", inProgress: true });
	});
});

function helper(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "helper-1",
		toolCallId: "call-helper-1",
		state: "running",
		background: false,
		type: "general-purpose",
		description: "Review parser",
		prompt: "Inspect the parser",
		startedAt: 1_000,
		...overrides,
	};
}

test("tokens shorten to a glance", () => {
	expect(formatTokens(0)).toBe("0");
	expect(formatTokens(23400)).toBe("23k");
});

describe("Active Work model", () => {
	test("sorts working, queued, unhappy, then completed", () => {
		const rows = buildHelperRows(
			[
				helper({ id: "completed", toolCallId: "call-completed", state: "completed" }),
				helper({ id: "queued", toolCallId: "call-queued", state: "queued" }),
				helper({ id: "running", toolCallId: "call-running" }),
				helper({
					id: "background",
					toolCallId: "call-background",
					state: "background",
					background: true,
				}),
				helper({ id: "error", toolCallId: "call-error", state: "error", error: "boom" }),
				helper({ id: "aborted", toolCallId: "call-aborted", state: "aborted" }),
			],
			5_000,
		);
		expect(rows.map((row) => row.id)).toEqual([
			"background",
			"running",
			"queued",
			"aborted",
			"error",
			"completed",
		]);
	});

	test("keeps working helpers in the order they started, however they run", () => {
		const rows = buildHelperRows(
			[
				helper({ id: "second", state: "background", startedAt: 2_000 }),
				helper({ id: "third", startedAt: 3_000 }),
				helper({ id: "first", startedAt: 1_000 }),
			],
			5_000,
		);
		expect(rows.map((row) => row.id)).toEqual(["first", "second", "third"]);
	});

	test("names a helper after its work, or by its id when it has nothing else", () => {
		const rows = buildHelperRows(
			[
				helper({
					displayName: "Parser worker",
				}),
				helper({
					id: "fallback",
					toolCallId: "call-fallback",
					description: undefined,
					type: undefined,
					startedAt: undefined,
				}),
			],
			5_000,
		);
		expect(rows.find((row) => row.id === "helper-1")).toMatchObject({ name: "Review parser" });
		expect(rows.find((row) => row.id === "fallback")).toMatchObject({ name: "fallback" });
		expect(rows.find((row) => row.id === "fallback")?.elapsedMs).toBeUndefined();
	});

	test("uses live elapsed and final duration without inventing background progress", () => {
		const running = buildHelperRows([helper({ startedAt: 2_000 })], 5_000)[0];
		const background = buildHelperRows(
			[
				helper({
					id: "background",
					toolCallId: "call-background",
					state: "background",
					background: true,
					startedAt: 2_000,
				}),
			],
			5_000,
		)[0];
		const completed = buildHelperRows(
			[helper({ state: "completed", durationMs: 1_250, startedAt: undefined })],
			5_000,
		)[0];
		expect(running?.elapsedMs).toBe(3_000);
		expect(background?.elapsedMs).toBe(3_000);
		expect(completed?.elapsedMs).toBe(1_250);
		expect(formatDurationMs(65_000)).toBe("1m 5s");
	});

	test("links runs with a known helper id or transcript output", () => {
		expect(buildHelperRows([helper({ id: "agent-1" })], 5_000)[0]?.transcriptAvailable).toBe(true);
		expect(
			buildHelperRows(
				[
					helper({
						id: "call-helper-1",
						toolCallId: "call-helper-1",
						outputFile: "/tmp/helper.output",
					}),
				],
				5_000,
			)[0]?.transcriptAvailable,
		).toBe(true);
	});

	test("a failure counts only beside helpers still at work", () => {
		const failed = (completedAt: number) =>
			helper({ id: `failed-${completedAt}`, state: "error", completedAt });
		const count = (...runs: SubagentRun[]) => failedBeside(buildHelperRows(runs, 5_000));
		expect(count(helper({ startedAt: 2_000 }), failed(1_500), failed(3_000))).toBe(1);
		expect(count(failed(1_500))).toBe(0);
	});

	test("lists live work with what waits on the user first, a workflow standing for its helpers", () => {
		const live: WorkflowRun = {
			id: "live",
			name: "Review batch",
			status: "running",
			recovery: "live",
			childAgentIds: ["worker"],
			startedAt: 1_000,
			phases: [{ title: "Reading" }, { title: "Reviewing" }],
			activePhaseIndex: 1,
		};
		const cut: WorkflowRun = {
			...live,
			id: "cut",
			name: "Migration",
			recovery: "interrupted",
			childAgentIds: [],
		};
		const model = buildActiveWorkModel({
			runs: [
				helper({ id: "worker", agentId: "worker" }),
				helper({ id: "queued", state: "queued", description: "Review lexer" }),
				helper({ id: "done", state: "completed" }),
			],
			workflowRuns: { live, cut },
			now: 5_000,
			admission: [{ requestId: "r", status: "blocked", reason: "Token budget exceeded" }],
		});
		const watch: GitHubWatch = {
			id: "ci",
			url: "https://github.com/acme/tools/pull/14",
			label: "CI",
			status: "pending",
			createdAt: 1_000,
		};
		expect(
			liveWork(model, [watch, { ...watch, id: "old", status: "passed" }], 5_000).map(
				({ name, state, activity }) => [name, state, activity],
			),
		).toEqual([
			["Migration", "waiting", "Interrupted"],
			["Token budget exceeded", "waiting", undefined],
			["Review batch", "running", "Reviewing"],
			["CI", "running", "Waiting for CI"],
			["Review lexer", "queued", undefined],
		]);
	});

	test("a queued follow-up can still be called off, a started one cannot", () => {
		const watch: GitHubWatch = { id: "ci", label: "CI", status: "passed", createdAt: 0 };
		expect(describeWatch({ ...watch, delivery: "queued" }, 0)).toEqual({
			live: true,
			activity: "Follow-up queued",
		});
		expect(describeWatch({ ...watch, delivery: "started" }, 0)).toEqual({ live: false });
	});

	test("marks live children unavailable when their workflow cannot be recovered", () => {
		const workflow: WorkflowRun = {
			id: "workflow-1",
			name: "Review batch",
			status: "running",
			recovery: "unavailable",
			childAgentIds: ["agent-1"],
			startedAt: 1_000,
		};
		const child = helper({
			id: "agent-1",
			agentId: "agent-1",
			toolCallId: undefined,
			workflowId: workflow.id,
			workflowIndex: 0,
		});
		const model = buildActiveWorkModel({
			runs: [child],
			workflowRuns: { [workflow.id]: workflow },
			now: 5_000,
		});

		expect(model.helpers[0]?.state).toBe("unavailable");
		expect(model.helpers[0]?.run.state).toBe("running");
		expect(model.helpers[0]?.elapsedMs).toBeUndefined();
		expect(liveWork(model, [], 5_000)).toEqual([]);
	});
});
