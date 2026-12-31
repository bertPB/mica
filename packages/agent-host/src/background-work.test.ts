/**
 * The host's table of helpers: what the UI is told about every run, and what keeps a
 * quiet host alive while any of them still works.
 */
import { expect, test } from "bun:test";
import {
	AGENT_CHECKIN_EVENT,
	type BackgroundWork,
	backgroundWorkExtension,
	WORKFLOW_CONTROL_EVENT,
	WORKFLOW_CONTROL_RESULT_EVENT,
	WORKFLOW_SNAPSHOT_EVENT,
	WORKFLOW_SNAPSHOT_REQUEST_EVENT,
	WORKFLOW_STATE_EVENT,
	WORKFLOW_STATE_TYPE,
} from "./background-work.ts";

function install() {
	const bus = new Map<string, ((data: unknown) => void)[]>();
	const lifecycle = new Map<string, ((event: unknown, context: unknown) => void)[]>();
	const reports: BackgroundWork[] = [];
	const pi = {
		events: {
			on: (channel: string, handler: (data: unknown) => void) => {
				bus.set(channel, [...(bus.get(channel) ?? []), handler]);
				return () => bus.set(channel, []);
			},
			emit: (channel: string, payload: unknown) => {
				for (const handler of bus.get(channel) ?? []) handler(payload);
			},
		},
		on: (name: string, handler: (event: unknown, context: unknown) => void) => {
			lifecycle.set(name, [...(lifecycle.get(name) ?? []), handler]);
		},
	};
	backgroundWorkExtension((work) => {
		reports.push(work);
	})(pi as never);
	return {
		reports,
		last: () => reports[reports.length - 1],
		fire: (channel: string, payload: unknown) => {
			for (const handler of bus.get(channel) ?? []) handler(payload);
		},
		listen: (channel: string, handler: (data: unknown) => void) => {
			bus.set(channel, [...(bus.get(channel) ?? []), handler]);
		},
		start: (entries: unknown[]) => {
			const context = { sessionManager: { getEntries: () => entries } };
			for (const handler of lifecycle.get("session_start") ?? []) handler({}, context);
		},
		shutdown: () => {
			for (const handler of lifecycle.get("session_shutdown") ?? []) handler({}, {});
		},
	};
}

const record = (data: Record<string, unknown>) => ({
	type: "custom",
	customType: "subagents:record",
	data,
});

test("follows a helper from spawn to its end, keeping the host alive meanwhile", () => {
	const host = install();
	host.fire("subagents:created", { id: "a1", description: "Map the loader", isBackground: true });
	expect(host.last()?.ids).toEqual(["a1"]);
	expect(host.last()?.runs.a1).toMatchObject({ state: "queued", background: true });

	host.fire("subagents:started", { id: "a1" });
	expect(host.last()?.runs.a1?.state).toBe("running");
	expect(host.last()?.runs.a1?.startedAt).toBeNumber();

	host.fire("subagents:completed", {
		id: "a1",
		status: "completed",
		durationMs: 90_000,
		toolUses: 12,
		tokens: { input: 1, output: 2, total: 3_000 },
		result: "Loader lives in src/config.",
	});
	expect(host.last()?.ids).toEqual([]);
	expect(host.last()?.runs.a1).toMatchObject({
		state: "completed",
		description: "Map the loader",
		background: true,
		durationMs: 90_000,
		toolUses: 12,
		totalTokens: 3_000,
		resultPreview: "Loader lives in src/config.",
	});
});

test("takes the extension's own word for how a helper ended", () => {
	const host = install();
	for (const id of ["a1", "a2", "a3"]) host.fire("subagents:started", { id });
	host.fire("subagents:completed", { id: "a1", status: "steered" });
	host.fire("subagents:failed", { id: "a2", status: "stopped", error: "stopped by user" });
	// A failure that names no status is still a failure.
	host.fire("subagents:failed", { id: "a3" });
	const runs = host.last()?.runs;
	expect([runs?.a1?.state, runs?.a2?.state, runs?.a3?.state]).toEqual([
		"steered",
		"stopped",
		"error",
	]);
	expect(runs?.a2?.error).toBe("stopped by user");
});

test("holds the watchdog's latest verdict only while the helper works", () => {
	const host = install();
	host.fire("subagents:started", { id: "a1" });
	host.fire(AGENT_CHECKIN_EVENT, { id: "a1", verdict: "OK: reading the old loader" });
	host.fire(AGENT_CHECKIN_EVENT, { id: "a1", verdict: "  OK: rewriting it now  " });
	expect(host.last()?.runs.a1?.checkin).toBe("OK: rewriting it now");

	host.fire("subagents:completed", { id: "a1" });
	expect(host.last()?.runs.a1?.checkin).toBeUndefined();
	const before = host.reports.length;
	host.fire(AGENT_CHECKIN_EVENT, { id: "a1", verdict: "OK: too late" });
	host.fire(AGENT_CHECKIN_EVENT, { verdict: "OK: nobody said who" });
	host.fire(AGENT_CHECKIN_EVENT, { id: "a1", verdict: "   " });
	expect(host.reports.length).toBe(before);
});

test("a resumed helper is working again, and forgets how it ended last time", () => {
	const host = install();
	host.fire("subagents:started", { id: "a1" });
	host.fire("subagents:completed", { id: "a1", durationMs: 5_000, result: "first answer" });
	// Resume reports creation first, for an id that already settled.
	host.fire("subagents:created", { id: "a1", isBackground: true });
	expect(host.last()?.runs.a1?.state).toBe("completed");
	host.fire("subagents:started", { id: "a1" });
	const run = host.last()?.runs.a1;
	expect(run?.state).toBe("running");
	expect(run?.resultPreview).toBeUndefined();
	expect(run?.durationMs).toBeUndefined();
	expect(host.last()?.ids).toEqual(["a1"]);
});

test("caps the result it carries, since the whole answer is in the transcript", () => {
	const host = install();
	host.fire("subagents:completed", { id: "a1", result: "x".repeat(2_000) });
	expect(host.last()?.runs.a1?.resultPreview?.length).toBe(501);
});

/*
 * After a restart the table has only the file. Every settled helper left a record
 * there, including one whose notice the conversation never received.
 */
test("seeds from the session file's records", () => {
	const host = install();
	host.start([
		{ type: "message", id: "m1" },
		record({
			id: "a1",
			type: "task",
			description: "Build the runner",
			status: "completed",
			result: "done",
			startedAt: 1_000,
			completedAt: 61_000,
		}),
		record({ id: "a2", status: "completed", result: "first run" }),
		// A resume reuses the id, and the last record is the current run.
		record({ id: "a2", status: "steered", result: "second run" }),
		record({ id: "", status: "completed" }),
		record({ status: "completed" }),
		{ type: "custom", customType: "something-else", data: { id: "x", status: "completed" } },
	]);
	const runs = host.last()?.runs ?? {};
	expect(Object.keys(runs).sort()).toEqual(["a1", "a2"]);
	expect(runs.a1).toMatchObject({ state: "completed", durationMs: 60_000, resultPreview: "done" });
	expect(runs.a2).toMatchObject({ state: "steered", resultPreview: "second run" });
	expect(host.last()?.ids).toEqual([]);
});

test("a session with no records reports nothing at start", () => {
	const host = install();
	host.start([{ type: "message", id: "m1" }]);
	expect(host.reports).toEqual([]);
});

test("shutdown clears the table", () => {
	const host = install();
	host.fire("subagents:started", { id: "a1" });
	host.shutdown();
	expect(host.last()).toMatchObject({ ids: [], runs: {}, workflowRuns: {} });
	host.fire("subagents:started", { id: "a2" });
	expect(host.last()).toMatchObject({ ids: [], runs: {}, workflowRuns: {} });
});

/*
 * A resume can sit queued behind the concurrency limit, and reports only its
 * creation until it starts. Whether that creation is a resume or the late report of
 * a very fast child is the extension's to say, through its published registry.
 */
test("snapshot requests return workflow state over the same session bus", () => {
	const host = install();
	host.listen(WORKFLOW_SNAPSHOT_REQUEST_EVENT, (value) => {
		const request = value as { requestId: string };
		host.fire(WORKFLOW_SNAPSHOT_EVENT, {
			requestId: request.requestId,
			workflows: [
				{
					run: {
						id: "wf_snapshot-01",
						name: "Snapshot",
						status: "running",
						recovery: "live",
						childAgentIds: [],
						startedAt: 1_000,
					},
					agents: [],
				},
			],
		});
	});
	host.start([]);
	expect(host.last()?.workflowRuns["wf_snapshot-01"]).toMatchObject({ status: "running" });
});

test("workflow snapshots expose owned children and keep active runs alive", () => {
	const host = install();
	const run = {
		id: "wf_run-01",
		name: "Review",
		status: "running",
		recovery: "live",
		childAgentIds: ["child-1"],
		startedAt: 1_000,
	};
	const child = {
		id: "child-1",
		state: "running",
		workflowId: run.id,
		workflowIndex: 0,
	};
	host.fire(WORKFLOW_STATE_EVENT, { run, agents: [child] });
	expect(host.last()?.ids).toContain(run.id);
	expect(host.last()?.workflowRuns[run.id]).toMatchObject({ name: "Review", status: "running" });
	expect(host.last()?.runs[child.id]).toMatchObject({ workflowId: run.id, workflowIndex: 0 });
});

test("reconciles a queued workflow placeholder to its spawned record without duplicates", () => {
	const host = install();
	const workflowId = "wf_run-04";
	const snapshot = (id: string, childAgentIds: string[], state: "queued" | "running") => ({
		run: {
			id: workflowId,
			name: "Queued review",
			status: "running",
			recovery: "live",
			childAgentIds,
			startedAt: 1_000,
		},
		agents: [{ id, state, workflowId, workflowIndex: 0 }],
	});

	host.fire(WORKFLOW_STATE_EVENT, snapshot(`${workflowId}-worker-0`, [], "queued"));
	expect(host.last()?.runs[`${workflowId}-worker-0`]).toMatchObject({
		state: "queued",
		workflowId,
		workflowIndex: 0,
	});

	host.fire(WORKFLOW_STATE_EVENT, snapshot("agent-record-1", ["agent-record-1"], "running"));
	expect(host.last()?.runs[`${workflowId}-worker-0`]).toBeUndefined();
	expect(host.last()?.runs["agent-record-1"]).toMatchObject({ state: "running", workflowIndex: 0 });
});

test("recovered active workflows are interrupted, not resumed or reported stopped", () => {
	const host = install();
	host.start([
		{
			type: "custom",
			customType: WORKFLOW_STATE_TYPE,
			data: {
				run: {
					id: "wf_run-02",
					name: "Interrupted review",
					status: "running",
					recovery: "live",
					childAgentIds: ["child-2"],
					startedAt: 1_000,
				},
				agents: [{ id: "child-2", state: "running", workflowId: "wf_run-02", workflowIndex: 1 }],
			},
		},
	]);
	const work = host.last();
	expect(work?.workflowRuns["wf_run-02"]).toMatchObject({
		status: "interrupted",
		recovery: "interrupted",
	});
	expect(work?.runs["child-2"]).toMatchObject({ state: "aborted" });
	expect(work?.ids).toEqual([]);
});

test("settled helper records win over stale workflow snapshots throughout startup", () => {
	const host = install();
	const workflowId = "wf_run-05";
	const snapshot = {
		run: {
			id: workflowId,
			name: "Finished review",
			status: "running",
			recovery: "live",
			childAgentIds: ["child-5"],
			startedAt: 1_000,
		},
		agents: [{ id: "child-5", state: "running", workflowId, workflowIndex: 0 }],
	};
	host.listen(WORKFLOW_SNAPSHOT_REQUEST_EVENT, () => {
		host.fire(WORKFLOW_SNAPSHOT_EVENT, {
			workflows: [
				{
					run: { ...snapshot.run, status: "interrupted", recovery: "interrupted" },
					agents: [{ ...snapshot.agents[0], state: "aborted" }],
				},
			],
		});
	});
	host.start([
		{ type: "custom", customType: WORKFLOW_STATE_TYPE, data: snapshot },
		record({ id: "child-5", status: "completed", result: "finished" }),
	]);

	expect(host.last()?.runs["child-5"]).toMatchObject({
		state: "completed",
		resultPreview: "finished",
		workflowId,
		workflowIndex: 0,
	});
	expect(host.last()?.ids).toEqual([]);
});

test("workflow controls wait for the session's matching acknowledgement", async () => {
	const host = install();
	host.fire("subagents:started", { id: "a1" });
	host.listen(WORKFLOW_CONTROL_EVENT, (value) => {
		const request = value as { requestId: string };
		host.fire(WORKFLOW_CONTROL_RESULT_EVENT, {
			requestId: request.requestId,
			found: true,
			accepted: true,
		});
	});
	expect(await host.last()?.controlWorkflow("wf_run-03", 2)).toEqual({
		found: true,
		accepted: true,
	});
});

test("a resume queued behind the limit is queued, not still finished", () => {
	const key = Symbol.for("pi-subagents:manager");
	const status = new Map<string, string>();
	(globalThis as Record<symbol, unknown>)[key] = {
		getRecord: (id: string) => ({ status: status.get(id) }),
	};
	try {
		const host = install();
		host.fire("subagents:started", { id: "a1" });
		host.fire("subagents:completed", { id: "a1", result: "first answer", durationMs: 5 });

		status.set("a1", "completed");
		host.fire("subagents:created", { id: "a1", isBackground: true });
		expect(host.last()?.runs.a1?.state).toBe("completed");

		status.set("a1", "queued");
		host.fire("subagents:created", { id: "a1", isBackground: true });
		const run = host.last()?.runs.a1;
		expect(run?.state).toBe("queued");
		expect(run?.resultPreview).toBeUndefined();
		expect(host.last()?.ids).toEqual(["a1"]);
	} finally {
		delete (globalThis as Record<symbol, unknown>)[key];
	}
});

test("live snapshots expose routing and escalation", () => {
	const host = install();
	host.fire("subagents:created", { id: "routed" });
	const routing = {
		requested: { model: "unavailable/small", role: "economy" },
		effective: { model: "fallback/small", effort: "off" },
		source: "explicit" as const,
		escalated: "Selected model unavailable/small unavailable; using fallback/small",
	};
	host.fire("subagents:routing", { id: "routed", routing });
	expect(host.last()?.runs.routed?.routing).toEqual(routing);
});
