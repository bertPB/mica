import { expect, test } from "bun:test";
import type { RequestUsageRecord, SessionState } from "@mica/protocol";
import { type EventState, mergeSessionState, reduceSessionEvent } from "./store-events.ts";
import { subagentRuns } from "./subagent-runs.ts";
import { sessionUsage } from "./usage.ts";

const piTotals = {
	tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 2 },
	cost: 0.5,
};

const record: RequestUsageRecord = {
	requestId: "child:entry",
	rootSessionId: "root",
	childAgentId: "helper",
	kind: "warming",
	at: 1,
	tokens: { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, total: 26 },
};

test("late usage updates the originating idle root and duplicate delivery is ignored", () => {
	const root = {
		sessionId: "root",
		isStreaming: false,
		usageRequests: [],
	} as unknown as SessionState;
	const state = {
		states: { root },
		timelines: {},
		outgoing: {},
		queued: {},
	} as unknown as EventState;
	const event = { type: "usage.request", record } as const;
	const patch = reduceSessionEvent(state, "other", event).patch;
	expect(patch.states?.root?.usageRequests).toEqual([record]);
	const next = { ...state, ...patch };
	expect(reduceSessionEvent(next, "other", event).patch.states).toBeUndefined();
	expect(mergeSessionState(next.states.root, root).usageRequests).toEqual([]);
	const { usageRequests: _records, ...incoming } = root;
	expect(mergeSessionState(next.states.root, incoming).usageRequests).toEqual([record]);
	expect(sessionUsage(piTotals, [record, record])).toMatchObject({
		tokens: { input: 3, output: 5, cacheRead: 7, cacheWrite: 11 },
		cost: 0,
		partialCost: true,
	});
});

test("recorded requests replace Pi's own totals and say when a price is missing", () => {
	const runs = subagentRuns({
		messages: [],
		tools: {},
		table: { helper: { id: "helper", state: "completed", workflowId: "workflow" } },
		usageRequests: [record, record],
	});
	expect(runs[0]).toMatchObject({ unknownUsage: true, unknownCost: true });
	expect(runs[0]?.cost).toBeUndefined();
	expect(sessionUsage(piTotals, [record, { ...record, requestId: "b", cost: 0.25 }])).toMatchObject(
		{ cost: 0.25, partialCost: true },
	);
	expect(sessionUsage(piTotals)).toEqual({ ...piTotals, partialCost: false });
});

test("bounded display detail never resets the root aggregate", () => {
	let state = {
		states: { root: { sessionId: "root", usageRequests: [] } },
		timelines: {},
		outgoing: {},
		queued: {},
	} as unknown as EventState;
	for (let i = 0; i < 300; i++)
		state = {
			...state,
			...reduceSessionEvent(state, "root", {
				type: "usage.request",
				record: { ...record, requestId: `request:${i}` },
			}).patch,
		};
	expect(state.states.root?.usageRequests).toHaveLength(256);
	expect(state.states.root?.usageAggregate?.requests).toBe(300);
	expect(
		sessionUsage(
			piTotals,
			state.states.root?.usageRequests ?? [],
			state.states.root?.usageAggregate,
		).tokens.input,
	).toBe(900);
});
