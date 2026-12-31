/**
 * The extension's `subagents:record` payload belongs to the extension, so it is read
 * leniently: a field it adds is ignored, one it drops leaves a gap, and anything that
 * is not a record is no run rather than a broken one.
 */
import { expect, test } from "bun:test";
import { agentRunFromRecord, agentRunState } from "./agent-runs.ts";

test("reads a real record", () => {
	expect(
		agentRunFromRecord({
			id: "45ef5eab-e540-4d0",
			type: "task",
			description: "Implement resync VM orchestrator",
			status: "completed",
			result: "  Added guarded preflight.  ",
			error: undefined,
			startedAt: 1_000,
			completedAt: 5_701_000,
			somethingNew: true,
		}),
	).toEqual({
		id: "45ef5eab-e540-4d0",
		type: "task",
		description: "Implement resync VM orchestrator",
		state: "completed",
		startedAt: 1_000,
		completedAt: 5_701_000,
		durationMs: 5_700_000,
		resultPreview: "Added guarded preflight.",
	});
});

test("is no run for anything that is not a record", () => {
	for (const data of [undefined, null, "x", {}, { id: "a1" }, { id: "", status: "completed" }]) {
		expect(agentRunFromRecord(data)).toBeUndefined();
	}
});

test("maps the extension's statuses onto ours", () => {
	expect(agentRunState("failed", "completed")).toBe("error");
	expect(agentRunState("steered", "completed")).toBe("steered");
	expect(agentRunState("something-new", "error")).toBe("error");
	expect(agentRunState(undefined, "completed")).toBe("completed");
});

test("routing and escalation survive a settled run snapshot", () => {
	const routing = {
		requested: { role: "economy", effort: "low" },
		effective: { model: "fallback/small", effort: "low" },
		source: "role" as const,
		escalated: "Requested provider unavailable; using fallback/small",
	};
	expect(agentRunFromRecord({ id: "routed", status: "completed", routing })?.routing).toEqual(
		routing,
	);
});

test("routing records retain the labeled context estimate", () => {
	const routing = {
		requested: {},
		effective: { model: "test/model", effort: "low" },
		source: "parent",
		context: { mode: "brief", estimatedTokens: 42 },
	} as const;
	expect(agentRunFromRecord({ id: "brief", status: "completed", routing })?.routing).toEqual(
		routing,
	);
});
