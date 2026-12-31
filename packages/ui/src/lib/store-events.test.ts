import { describe, expect, test } from "bun:test";
import type {
	GlobalEvent,
	Project,
	QueuedMessage,
	SessionEvent,
	SessionState,
	SessionSummary,
	UserMessage,
} from "@mica/protocol";
import { type EventState, reduceGlobalEvent, reduceSessionEvent } from "./store-events.ts";
import { emptyTimeline } from "./timeline.ts";

const blank = (): EventState => ({
	sessions: [],
	archivedSessionIds: [],
	selectedSessionId: null,
	timelines: {},
	historyLoaded: {},
	attachments: {},
	fileStatuses: {},
	states: {},
	errors: {},
	extensionNotices: {},
	mcpStatus: {},
	mcpLog: {},
	outgoing: {},
	queued: {},
	asks: {},
	activeHasOlder: {},
	compactedHistory: {},
	hasOlder: {},
	activity: {},
	unseenSessionResults: {},
	models: {},
	modelLoadStates: {},
	modelSwitching: {},
	stats: {},
	commands: {},
	serviceDefinitions: {},
	serviceDefinitionLoading: {},
	serviceDefinitionErrors: {},
	actionRuns: {},
	plans: {},
	planFilePaths: {},
	planApprovals: {},
	planModelRoles: {},
	planExecutionTransition: null,
});

const state = (over: Partial<EventState> = {}): EventState => ({ ...blank(), ...over });

test("MCP revisions replace session snapshots even for an empty configuration", () => {
	const status = {
		servers: [],
		totalTools: 0,
		totalResources: 0,
		connectedCount: 0,
		disabledCount: 0,
		configRevision: "old",
	};
	const held = state({ mcpStatus: { s1: status, s2: status } });
	const updated = { ...status, configRevision: "new" };
	expect(
		reduceSessionEvent(held, "s1", { type: "mcp.status", status: updated }).patch.mcpStatus,
	).toEqual({ s1: updated, s2: status });
});

test("ask snapshots replace stale questions and clear an empty session", () => {
	const stale = { askId: "old", askedAt: 1, questions: [] };
	const fresh = { ...stale, askId: "new" };
	const held = state({ asks: { s1: stale, s2: stale } });
	expect(
		reduceSessionEvent(held, "s1", { type: "ask.snapshot", asks: [fresh] }).patch.asks,
	).toEqual({ s1: fresh, s2: stale });
	expect(reduceSessionEvent(held, "s1", { type: "ask.snapshot", asks: [] }).patch.asks).toEqual({
		s1: null,
		s2: stale,
	});
});
const sessionState = (over: Partial<SessionState> = {}): SessionState => ({
	sessionId: "s1",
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
	...over,
});

const summary = (id: string, title: string): SessionSummary =>
	({ id, title, cwd: "/w", modifiedAt: 1, messageCount: 0 }) as unknown as SessionSummary;

const userMessage = (text: string, message: Partial<UserMessage> = {}): SessionEvent => ({
	type: "message.end",
	message: {
		id: "msg:0",
		index: 0,
		timestamp: 0,
		role: "user",
		content: [{ type: "text", text }],
		...message,
	},
});
const held = (text: string) => ({ text, images: [], files: [] });

test("state snapshots that omit workflow runs keep the last workflow snapshot", () => {
	const workflowRuns: NonNullable<SessionState["workflowRuns"]> = {
		"workflow-1": {
			id: "workflow-1",
			name: "Review batch",
			status: "running",
			recovery: "live",
			childAgentIds: ["agent-1"],
			startedAt: 1_000,
		},
	};
	const previous = sessionState({ isStreaming: true, workflowRuns });
	const incoming = sessionState({ isStreaming: false });
	const { patch } = reduceSessionEvent(state({ states: { s1: previous } }), "s1", {
		type: "state",
		state: incoming,
	});

	expect(patch.states?.s1?.workflowRuns).toBe(workflowRuns);

	const cleared = reduceSessionEvent(state({ states: { s1: previous } }), "s1", {
		type: "state",
		state: sessionState({ workflowRuns: {} }),
	});
	expect(cleared.patch.states?.s1?.workflowRuns).toEqual({});
});

describe("a message we are still holding locally", () => {
	test("is dropped once omp echoes it back", () => {
		const { patch } = reduceSessionEvent(
			state({ outgoing: { s1: [held("hello")] } }),
			"s1",
			userMessage("hello"),
		);
		expect(patch.outgoing).toEqual({ s1: [] });
	});
	test("drops a slash skill when the agent echoes its expanded prompt", () => {
		const { patch } = reduceSessionEvent(
			state({ outgoing: { s1: [held("/skill:ponytail-debt Check the ledger.")] } }),
			"s1",
			userMessage(
				'<skill name="ponytail-debt" location="/skills/ponytail-debt/SKILL.md">\nReferences are relative to /skills/ponytail-debt.\n\nScan the repository.\n</skill>\n\nCheck the ledger.',
			),
		);

		expect(patch.outgoing).toEqual({ s1: [] });
	});

	test("is left alone when there is nothing held", () => {
		const { patch } = reduceSessionEvent(state(), "s1", userMessage("hello"));
		expect(patch.outgoing).toBeUndefined();
	});

	test("survives an event from a different session", () => {
		const { patch } = reduceSessionEvent(
			state({ outgoing: { s1: [held("hello")] } }),
			"s2",
			userMessage("hello"),
		);
		expect(patch.outgoing).toBeUndefined();
	});

	test("drops only the matching copy when two steering messages overlap", () => {
		const { patch } = reduceSessionEvent(
			state({
				outgoing: {
					s1: [
						{ ...held("first"), mode: "steer", localId: "one" },
						{ ...held("second"), mode: "steer", localId: "two" },
					],
				},
			}),
			"s1",
			userMessage("first", { steering: true }),
		);
		expect(patch.outgoing?.s1?.map((message) => message.text)).toEqual(["second"]);
	});

	test("clears an interjection when Pi echoes it without a steering flag", () => {
		const { patch } = reduceSessionEvent(
			state({
				outgoing: {
					s1: [
						{ ...held("first"), mode: "steer", localId: "one" },
						{ ...held("second"), mode: "steer", localId: "two" },
					],
				},
			}),
			"s1",
			userMessage("first"),
		);
		expect(patch.outgoing?.s1?.map((message) => message.localId)).toEqual(["two"]);
	});

	test("does not clear a prompt for a synthetic user message", () => {
		const outgoing = [{ ...held("same"), mode: "prompt" as const }];
		const { patch } = reduceSessionEvent(
			state({ outgoing: { s1: outgoing } }),
			"s1",
			userMessage("same", { synthetic: true }),
		);
		expect(patch.outgoing).toBeUndefined();
	});
});

describe("messages waiting for the running turn to end", () => {
	const queuedState = (...texts: string[]) =>
		state({
			queued: { s1: texts.map((text, index) => ({ ...held(text), localId: `q${index}` })) },
		});
	const idle = (queuedMessageCount: number): SessionEvent =>
		({
			type: "state",
			state: { isStreaming: false, queuedMessageCount },
		}) as unknown as SessionEvent;

	test("drops the one omp echoes back and keeps the rest", () => {
		const { patch } = reduceSessionEvent(
			queuedState("first", "second"),
			"s1",
			userMessage("first"),
		);
		expect(patch.queued?.s1?.map((entry) => entry.text)).toEqual(["second"]);
	});

	test("drops only one copy when the same text was queued twice", () => {
		const { patch } = reduceSessionEvent(queuedState("same", "same"), "s1", userMessage("same"));
		expect(patch.queued?.s1?.length).toBe(1);
	});
	test("is left alone by a steering message with the same text", () => {
		const { patch } = reduceSessionEvent(
			queuedState("same"),
			"s1",
			userMessage("same", { steering: true }),
		);
		expect(patch.queued).toBeUndefined();
	});

	test("is left alone by a message that matches nothing", () => {
		const { patch } = reduceSessionEvent(queuedState("first"), "s1", userMessage("other"));
		expect(patch.queued).toBeUndefined();
	});

	test("survives an event from a different session", () => {
		const { patch } = reduceSessionEvent(queuedState("first"), "s2", userMessage("first"));
		expect(patch.queued).toBeUndefined();
	});

	test("is emptied when omp reports an idle session with nothing waiting", () => {
		const { patch } = reduceSessionEvent(queuedState("first", "second"), "s1", idle(0));
		expect(patch.queued).toEqual({ s1: [] });
	});

	test("is kept while omp still reports something waiting", () => {
		const { patch } = reduceSessionEvent(queuedState("first"), "s1", idle(1));
		expect(patch.queued).toBeUndefined();
	});
});

describe("the queue the server lists", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "image" };
	const listing = (...queuedMessages: QueuedMessage[]): SessionEvent => ({
		type: "state",
		state: sessionState({
			isStreaming: true,
			queuedMessageCount: queuedMessages.length,
			queuedMessages,
		}),
	});
	const entry = (id: string, text = id): QueuedMessage => ({ id, mode: "steer", text });

	test("is what a browser that sent none of it shows", () => {
		const { patch } = reduceSessionEvent(state(), "s1", listing({ ...entry("a"), images: 2 }));
		expect(patch.queued?.s1).toMatchObject([
			{ localId: "a", text: "a", images: [], listed: { images: 2 } },
		]);
	});

	test("turns an interjected message into a waiting one and keeps its image", () => {
		const sent = { ...held("a"), images: [image], mode: "steer" as const, localId: "a" };
		const { patch } = reduceSessionEvent(
			state({ outgoing: { s1: [sent] } }),
			"s1",
			listing(entry("a")),
		);
		expect(patch.outgoing?.s1).toEqual([]);
		expect(patch.queued?.s1).toMatchObject([{ localId: "a", images: [image] }]);
	});

	test("drops what it no longer names, but not a message still on its way there", () => {
		const first = reduceSessionEvent(state(), "s1", listing(entry("a"), entry("b"))).patch.queued;
		const sending = { ...held("c"), localId: "c" };
		const { patch } = reduceSessionEvent(
			state({ queued: { s1: [...(first?.s1 ?? []), sending] } }),
			"s1",
			listing(entry("b")),
		);
		expect(patch.queued?.s1?.map((message) => message.localId)).toEqual(["b", "c"]);
	});

	test("leaves the second of two that read the same when the first is taken", () => {
		let current = state();
		const apply = (event: SessionEvent) => {
			current = { ...current, ...reduceSessionEvent(current, "s1", event).patch };
		};
		apply(listing(entry("a", "same"), entry("b", "same")));
		const ended = userMessage("same");
		apply({ ...ended, type: "message.start" } as SessionEvent);
		expect(current.queued.s1?.map((message) => message.localId)).toEqual(["b"]);
		apply(listing(entry("b", "same")));
		apply(ended);
		expect(current.queued.s1?.map((message) => message.localId)).toEqual(["b"]);
	});
});

describe("file status badges", () => {
	test("upserts known changes and clears settled paths", () => {
		const first = reduceSessionEvent(state(), "s1", {
			type: "files.status",
			changes: [
				{ path: "/w/new.ts", status: "written" },
				{ path: "/w/old.ts", status: "deleted" },
			],
			cleared: [],
		});
		expect(first.patch.fileStatuses).toEqual({
			s1: {
				"/w/new.ts": "written",
				"/w/old.ts": "deleted",
			},
		});

		const second = reduceSessionEvent(state({ fileStatuses: first.patch.fileStatuses }), "s1", {
			type: "files.status",
			changes: [],
			cleared: ["/w/old.ts"],
		});
		expect(second.patch.fileStatuses).toEqual({ s1: { "/w/new.ts": "written" } });
	});
});
describe("project action runs", () => {
	const run = {
		runId: "run-1",
		actionId: "action-1",
		status: "running" as const,
		cwd: "/work",
		output: "before\n",
		outputBytes: 7,
		truncated: false,
		startedAt: 1,
	};

	test("keeps action state out of the conversation timeline", () => {
		const { patch } = reduceSessionEvent(state(), "s1", { type: "action.updated", run });
		expect(patch.actionRuns?.s1).toEqual(run);
		expect(patch.timelines?.s1?.order).toEqual([]);
	});
	test("keeps terminal action fields from the authoritative update", () => {
		const terminal = {
			...run,
			status: "failed" as const,
			finishedAt: 40,
			exitCode: 7,
			error: "boom",
		};
		const { patch } = reduceSessionEvent(state(), "s1", { type: "action.updated", run: terminal });
		expect(patch.actionRuns?.s1).toEqual(terminal);
	});

	test("appends streamed output and preserves the server byte metadata", () => {
		const { patch } = reduceSessionEvent(state({ actionRuns: { s1: run } }), "s1", {
			type: "action.output",
			runId: "run-1",
			delta: "after\n",
			outputBytes: 13,
			truncated: false,
		});
		expect(patch.actionRuns?.s1).toMatchObject({
			...run,
			output: "before\nafter\n",
			outputBytes: 13,
			truncated: false,
		});
	});
	test("bounds retained streamed output to 256 KiB", () => {
		const huge = { ...run, output: "x".repeat(256 * 1024 - 1), outputBytes: 256 * 1024 - 1 };
		const { patch } = reduceSessionEvent(state({ actionRuns: { s1: huge } }), "s1", {
			type: "action.output",
			runId: "run-1",
			delta: "tail",
			outputBytes: 256 * 1024 + 3,
			truncated: true,
		});
		expect(patch.actionRuns?.s1?.output.length).toBeLessThanOrEqual(256 * 1024);
		expect(patch.actionRuns?.s1?.truncated).toBe(true);
	});
});

describe("a title omp generated", () => {
	const named = (name: string): SessionEvent => ({
		type: "state",
		state: { sessionName: name } as never,
	});

	test("asks for the session list when the sidebar disagrees", () => {
		const before = state({ sessions: [summary("s1", "old name")] });
		const { effects } = reduceSessionEvent(before, "s1", named("new name"));
		expect(effects).toEqual([{ kind: "refreshSessions" }]);
	});

	test("asks for nothing once the list already carries it", () => {
		const before = state({ sessions: [summary("s1", "new name")] });
		const { effects } = reduceSessionEvent(before, "s1", named("new name"));
		expect(effects).toEqual([]);
	});

	test("asks for nothing for a session the list has never heard of", () => {
		const { effects } = reduceSessionEvent(state(), "s1", named("new name"));
		expect(effects).toEqual([]);
	});
});

describe("session activity", () => {
	test("updates the loaded timeline as work starts and stops", () => {
		const idle = state({ timelines: { s1: emptyTimeline() } });
		const started = reduceGlobalEvent(idle, {
			type: "session.activity",
			sessionId: "s1",
			streaming: true,
		});
		expect(started.patch.timelines?.s1?.streaming).toBe(true);

		const stopped = reduceGlobalEvent(state({ timelines: started.patch.timelines }), {
			type: "session.activity",
			sessionId: "s1",
			streaming: false,
		});
		expect(stopped.patch.timelines?.s1?.streaming).toBe(false);
	});

	test("marks the session as just used, so its age and Recent place move", () => {
		const before = Date.now();
		const { patch } = reduceGlobalEvent(
			state({ sessions: [summary("s1", "one"), summary("s2", "two")] }),
			{ type: "session.activity", sessionId: "s1", streaming: true },
		);
		expect(patch.sessions?.find((s) => s.id === "s1")?.modifiedAt).toBeGreaterThanOrEqual(before);
		expect(patch.sessions?.find((s) => s.id === "s2")?.modifiedAt).toBe(1);
	});

	test("keeps an unseen finish until a device views the session", () => {
		const finished = reduceGlobalEvent(state({ selectedSessionId: "other" }), {
			type: "session.notice",
			sessionId: "s1",
			kind: "turn.finished",
		});
		expect(finished.patch.unseenSessionResults).toEqual({ s1: "finished" });

		const viewed = reduceGlobalEvent(state({ unseenSessionResults: { s1: "finished" } }), {
			type: "session.viewed",
			sessionId: "s1",
		});
		expect(viewed.patch.unseenSessionResults).toEqual({});
	});

	test("keeps failures distinct and does not mark the selected session", () => {
		const failed = reduceGlobalEvent(state({ selectedSessionId: "other" }), {
			type: "session.notice",
			sessionId: "s1",
			kind: "turn.failed",
		});
		expect(failed.patch.unseenSessionResults).toEqual({ s1: "failed" });

		const selected = reduceGlobalEvent(state({ selectedSessionId: "s1" }), {
			type: "session.notice",
			sessionId: "s1",
			kind: "turn.failed",
		});
		expect(selected.patch.unseenSessionResults).toEqual({});
	});
});
describe("session archive", () => {
	test("adds and removes the session ID", () => {
		const archived = reduceGlobalEvent(state(), {
			type: "session.archive.changed",
			sessionId: "s1",
			archived: true,
		});
		expect(archived.patch.archivedSessionIds).toEqual(["s1"]);

		const restored = reduceGlobalEvent(state({ archivedSessionIds: ["s1", "s2"] }), {
			type: "session.archive.changed",
			sessionId: "s1",
			archived: false,
		});
		expect(restored.patch.archivedSessionIds).toEqual(["s2"]);
	});
});

describe("a child attaching", () => {
	const attached = (sessionId: string): GlobalEvent => ({
		type: "session.attachment",
		sessionId,
		attachment: "attached",
	});

	test("the open session's history is refetched, because the two sources number it differently", () => {
		const { effects } = reduceGlobalEvent(state({ selectedSessionId: "s1" }), attached("s1"));
		expect(effects).toEqual([{ kind: "refetchSession", sessionId: "s1" }]);
	});

	test("a session nobody is looking at is left alone", () => {
		const { effects } = reduceGlobalEvent(state({ selectedSessionId: "s1" }), attached("s2"));
		expect(effects).toEqual([]);
	});
});

describe("a child going away", () => {
	const gone = (attachment: "failed" | "evicted" | "detached", sessionId = "s1"): GlobalEvent =>
		({ type: "session.attachment", sessionId, attachment, reason: "child exited" }) as GlobalEvent;

	const busy = (): EventState =>
		state({
			selectedSessionId: "s1",
			activity: { s1: true, s2: true },
			timelines: { s1: { ...emptyTimeline(), streaming: true } },
			states: { s1: { isStreaming: true } as never },
		});

	test("the streaming dot is cleared, whatever the reason", () => {
		for (const reason of ["failed", "evicted", "detached"] as const) {
			const { patch } = reduceGlobalEvent(busy(), gone(reason));
			expect(patch.activity).toEqual({ s2: true });
			expect(patch.timelines?.s1?.streaming).toBe(false);
		}
	});

	test("a failure clears the stale session state", () => {
		const { patch } = reduceGlobalEvent(busy(), gone("failed"));
		expect(patch.states).toEqual({});
	});

	test("a failure banners", () => {
		const { patch } = reduceGlobalEvent(busy(), gone("failed"));
		expect(patch.errors?.s1?.code).toBe("agent_unavailable");
	});

	test("an eviction banners only the session being looked at", () => {
		expect(reduceGlobalEvent(busy(), gone("evicted")).patch.errors?.s1?.code).toBe(
			"capacity_exhausted",
		);
		expect(reduceGlobalEvent(busy(), gone("evicted", "s2")).patch.errors?.s2).toBeUndefined();
	});
});

describe("a plan", () => {
	const planState = (mode: "none" | "plan" | "plan_paused"): SessionEvent => ({
		type: "plan.state",
		state: { mode },
	});
	const waiting = (approvalId: string): SessionEvent => ({
		type: "plan.approval.requested",
		approval: {
			approvalId,
			title: "a plan",
			planContent: "## Context\n",
		},
	});
	const settled = (
		approvalId: string,
		decision: "approve" | "refine" | "reject",
	): SessionEvent => ({
		type: "plan.approval.settled",
		result: {
			approvalId,
			decision,
			executionDispatched: decision === "approve",
		},
	});

	test("state is kept per session", () => {
		const { patch } = reduceSessionEvent(state(), "s1", planState("plan"));
		expect(patch.plans?.s1?.mode).toBe("plan");
		expect(patch.plans?.s2).toBeUndefined();
	});

	test("a waiting plan keeps its text, which the state push does not carry", () => {
		const { patch } = reduceSessionEvent(state(), "s1", waiting("a1"));
		expect(patch.planApprovals?.s1?.planContent).toContain("## Context");
	});

	test("the text survives a state push, which would otherwise drop it mid-read", () => {
		const before = state({
			planApprovals: {
				s1: { approvalId: "a1", title: "t", planContent: "body" },
			},
		});
		const { patch } = reduceSessionEvent(before, "s1", planState("plan"));
		// Still planning, so nothing is cleared.
		expect(patch.planApprovals).toBeUndefined();
	});

	test("leaving plan mode retains the reviewable draft", () => {
		const before = state({
			planApprovals: { s1: { approvalId: "a1", title: "t", planContent: "b" } },
		});
		const { patch } = reduceSessionEvent(before, "s1", planState("none"));
		expect(patch.planApprovals).toBeUndefined();
	});

	test("settling clears the plan it answered", () => {
		const before = state({
			planApprovals: { s1: { approvalId: "a1", title: "t", planContent: "b" } },
		});
		const { patch } = reduceSessionEvent(before, "s1", settled("a1", "approve"));
		expect(patch.planApprovals).toEqual({});
	});

	test("a late frame for an older plan does not clear the one on screen", () => {
		// The user has been asked again; answering the previous request must not take
		// the current prompt away underneath them.
		const before = state({
			planApprovals: { s1: { approvalId: "a2", title: "t", planContent: "b" } },
		});
		const { patch } = reduceSessionEvent(before, "s1", settled("a1", "reject"));
		expect(patch.planApprovals).toBeUndefined();
	});
});

describe("the session list", () => {
	test("an upsert replaces the old row and re-sorts by when it changed", () => {
		const older = { ...summary("s1", "one"), modifiedAt: 1 };
		const newer = { ...summary("s2", "two"), modifiedAt: 5 };
		const { patch } = reduceGlobalEvent(state({ sessions: [older, newer] }), {
			type: "session.upsert",
			session: { ...older, modifiedAt: 9 },
		});
		expect(patch.sessions?.map((session) => session.id)).toEqual(["s1", "s2"]);
		expect(patch.sessions).toHaveLength(2);
	});
	test("follows the execution session from the started event", () => {
		const before = state({
			selectedSessionId: "planning",
			plans: { planning: { mode: "plan" } },
			planApprovals: {
				planning: {
					approvalId: "approval-1",
					title: "Plan",
					planContent: "# Approved",
				},
			},
			planExecutionTransition: {
				planningSessionId: "planning",
				approvalId: "approval-1",
				planTitle: "Plan",
			},
		});
		const { patch, effects } = reduceGlobalEvent(before, {
			type: "plan.execution.started",
			planningSessionId: "planning",
			approvalId: "approval-1",
			executionSessionId: "execution",
			executionSessionPath: "/sessions/execution.jsonl",
			planFilePath: "local://plan.md",
		});
		expect(patch.planFilePaths).toEqual({ execution: "local://plan.md" });
		expect(patch.selectedSessionId).toBe("execution");
		expect(effects).toEqual([
			{ kind: "selectSession", sessionId: "execution", fresh: true, attach: "immediate" },
			{ kind: "loadPlan", sessionId: "execution" },
		]);
	});
	test("same-session execution records the link without refetching or selecting itself", () => {
		const { patch, effects } = reduceGlobalEvent(state({ selectedSessionId: "planning" }), {
			type: "plan.execution.started",
			planningSessionId: "planning",
			approvalId: "a1",
			executionSessionId: "planning",
			executionSessionPath: "/sessions/planning.jsonl",
			planFilePath: "local://PLAN.md",
		});
		expect(patch.planFilePaths).toEqual({ planning: "local://PLAN.md" });
		expect(patch.selectedSessionId).toBeUndefined();
		expect(effects).toEqual([]);
	});

	test("records an execution plan for an unselected session", () => {
		const { patch, effects } = reduceGlobalEvent(state({ selectedSessionId: "other" }), {
			type: "plan.execution.started",
			planningSessionId: "planning",
			approvalId: "approval-1",
			executionSessionId: "execution",
			executionSessionPath: "/sessions/execution.jsonl",
			planFilePath: "local://plan.md",
		});
		expect(patch.planFilePaths).toEqual({ execution: "local://plan.md" });
		expect(patch.selectedSessionId).toBeUndefined();
		expect(effects).toEqual([]);
	});
	test("a removal takes only that session out", () => {
		const before = state({ sessions: [summary("s1", "one"), summary("s2", "two")] });
		const { patch } = reduceGlobalEvent(before, { type: "session.removed", sessionId: "s1" });
		expect(patch.sessions?.map((session) => session.id)).toEqual(["s2"]);
	});

	test("a removal drops everything held under that id", () => {
		const before = state({
			sessions: [summary("s1", "one")],
			archivedSessionIds: ["s1", "s2"],
			timelines: { s1: emptyTimeline() },
			historyLoaded: { s1: true },
			attachments: { s1: "attached" },
			states: { s1: {} as EventState["states"][string] },
			errors: { s1: { code: "internal", message: "old", retryable: false } },
			outgoing: { s1: [held("typed but never sent")] },
			hasOlder: { s1: true },
			activity: { s1: true },
			unseenSessionResults: { s1: "finished" },
			models: { s1: [] },
			modelLoadStates: { s1: "error" },
			modelSwitching: { s1: true },
			stats: { s1: {} as EventState["stats"][string] },
			commands: { s1: [] },
			actionRuns: { s1: undefined },
			plans: { s1: { mode: "none" } },
			planFilePaths: { s1: "local://old.md", s2: "local://keep.md" },
			planApprovals: {
				s1: { approvalId: "a1", title: "old", planContent: "body" },
			},
			planModelRoles: { s1: [] },
		});

		const { patch } = reduceGlobalEvent(before, { type: "session.removed", sessionId: "s1" });

		expect(patch.timelines).toEqual({});
		expect(patch.historyLoaded).toEqual({});
		expect(patch.attachments).toEqual({});
		expect(patch.states).toEqual({});
		expect(patch.errors).toEqual({});
		expect(patch.outgoing).toEqual({});
		expect(patch.hasOlder).toEqual({});
		expect(patch.activity).toEqual({});
		expect(patch.unseenSessionResults).toEqual({});
		expect(patch.archivedSessionIds).toEqual(["s2"]);
		expect(patch.plans).toEqual({});
		expect(patch.planFilePaths).toEqual({ s2: "local://keep.md" });
		expect(patch.planApprovals).toEqual({});
		expect(patch.planModelRoles).toEqual({});
		expect(patch.modelLoadStates).toEqual({});
		expect(patch.modelSwitching).toEqual({});
		expect(patch.stats).toEqual({});
		expect(patch.actionRuns).toEqual({});
		expect(patch.commands).toEqual({});
	});

	test("a removal leaves another session's state alone", () => {
		const before = state({
			sessions: [summary("s1", "one"), summary("s2", "two")],
			outgoing: { s1: [held("mine")], s2: [held("theirs")] },
		});

		const { patch } = reduceGlobalEvent(before, { type: "session.removed", sessionId: "s1" });

		expect(patch.outgoing).toEqual({ s2: [held("theirs")] });
		// Untouched maps keep their reference, so readers of them do not re-render.
	});

	test("deleting the open session deselects it", () => {
		const before = state({ sessions: [summary("s1", "one")], selectedSessionId: "s1" });
		expect(
			reduceGlobalEvent(before, { type: "session.removed", sessionId: "s1" }).patch
				.selectedSessionId,
		).toBe(null);
	});

	test("deleting some other session does not move you", () => {
		const before = state({ sessions: [summary("s1", "one")], selectedSessionId: "s2" });
		expect(
			reduceGlobalEvent(before, { type: "session.removed", sessionId: "s1" }).patch,
		).not.toHaveProperty("selectedSessionId");
	});
});

describe("nothing is changed in place", () => {
	test("the state handed in is left as it was", () => {
		const before = state({
			outgoing: { s1: [held("hello")] },
			sessions: [summary("s1", "one")],
		});
		const snapshot = JSON.stringify(before);

		reduceSessionEvent(before, "s1", userMessage("hello"));
		reduceGlobalEvent(before, { type: "session.removed", sessionId: "s1" });

		expect(JSON.stringify(before)).toBe(snapshot);
	});
});

/*
 * An extension reporting to the reader. Held beside the timeline, because nothing
 * about a notice reaches the transcript and a history reload would wipe it.
 */
describe("what an extension asks to show", () => {
	const notice = (message: string, level: "info" | "warning" | "error" = "info"): SessionEvent => ({
		type: "extension.notice",
		level,
		message,
	});

	test("is kept in arrival order", () => {
		let current = state();
		for (const message of ["github: connected", "linear: connected"]) {
			const { patch } = reduceSessionEvent(current, "s1", notice(message));
			current = { ...current, ...patch };
		}

		expect((current.extensionNotices.s1 ?? []).map((entry) => entry.message)).toEqual([
			"github: connected",
			"linear: connected",
		]);
	});

	test("carries its level and a name of its own", () => {
		const { patch } = reduceSessionEvent(state(), "s1", notice("MCP not initialized", "error"));

		const first = patch.extensionNotices?.s1?.[0];
		expect(first?.level).toBe("error");
		// The wire carries no identity, and a list the reader can dismiss needs one.
		expect(first?.id).toBeTruthy();
	});

	test("one session's notices do not reach another", () => {
		const { patch } = reduceSessionEvent(state(), "s1", notice("only for s1"));

		expect(patch.extensionNotices?.s2).toBeUndefined();
	});

	test("a chatty extension cannot grow the tab without end", () => {
		let current = state();
		for (let index = 0; index < 60; index += 1) {
			const { patch } = reduceSessionEvent(current, "s1", notice(`line ${index}`));
			current = { ...current, ...patch };
		}

		const held = current.extensionNotices.s1 ?? [];
		expect(held).toHaveLength(50);
		// The oldest fall off, so the ones being read survive.
		expect(held.at(-1)?.message).toBe("line 59");
	});
});

describe("a compaction that did not finish", () => {
	const end = (over: Partial<Extract<SessionEvent, { type: "compaction.end" }>>): SessionEvent => ({
		type: "compaction.end",
		reason: "threshold",
		aborted: false,
		...over,
	});

	test("a failure is reported, where it used to be silent", () => {
		const { patch } = reduceSessionEvent(state(), "s1", end({ errorMessage: "the model refused" }));

		expect(patch.extensionNotices?.s1).toMatchObject([
			{ level: "error", message: "Compaction failed: the model refused" },
		]);
	});

	test("Pi's own prefix is not repeated", () => {
		const { patch } = reduceSessionEvent(
			state(),
			"s1",
			end({ errorMessage: "Compaction failed: Summarization failed: quota" }),
		);
		expect(patch.extensionNotices?.s1?.[0]?.message).toBe(
			"Compaction failed: Summarization failed: quota",
		);
	});

	test("a session too short to compact is told so, not shown a failure", () => {
		const { patch } = reduceSessionEvent(
			state(),
			"s1",
			end({ reason: "manual", errorMessage: "Nothing to compact (session too small)" }),
		);
		expect(patch.extensionNotices?.s1).toMatchObject([
			{ level: "info", message: "Nothing to compact yet, the conversation is still short." },
		]);
	});

	test("a cancellation is not a failure", () => {
		const { patch } = reduceSessionEvent(state(), "s1", end({ aborted: true }));

		expect(patch.extensionNotices).toBeUndefined();
	});

	test("a compaction that worked says nothing", () => {
		const { patch } = reduceSessionEvent(state(), "s1", end({ method: "snapcompact" }));

		expect(patch.extensionNotices).toBeUndefined();
	});
});

test("admission events carry child reasons, preserve them across host snapshots, and clear on grant", () => {
	const limits = { maxConcurrentRequests: 4, rootCostLimit: 5 };
	const entries = [
		{
			requestId: "r",
			agentId: "child",
			status: "waiting" as const,
			reason: "Paused until 14:05: quota exhausted",
		},
	];
	const waiting = reduceSessionEvent(state({ states: { s1: sessionState() } }), "s1", {
		type: "admission.state",
		entries,
		limits,
	});
	expect(waiting.patch.states?.s1?.admission).toEqual(entries);
	const snapshot = reduceSessionEvent(state({ states: waiting.patch.states }), "s1", {
		type: "state",
		state: sessionState(),
	});
	expect(snapshot.patch.states?.s1?.admission).toEqual(entries);
	const granted = reduceSessionEvent(state({ states: snapshot.patch.states }), "s1", {
		type: "admission.state",
		entries: [],
		limits,
	});
	expect(granted.patch.states?.s1?.admission).toEqual([]);
});

test("a changed project replaces its own entry, a new one leads the list, and a removed one goes", () => {
	const project = (id: string, name = id): Project => ({
		id,
		name,
		instructions: "",
		repositories: ["/repo"],
		coordinatorSessionId: `c-${id}`,
		createdAt: 1,
		threads: [],
		artifacts: [],
	});
	const held = state({ projects: [project("a"), project("b")] });
	const names = (event: GlobalEvent) =>
		reduceGlobalEvent(held, event).patch.projects?.map(({ name }) => name);
	expect(names({ type: "project.changed", project: project("b", "renamed") })).toEqual([
		"a",
		"renamed",
	]);
	expect(names({ type: "project.changed", project: project("c") })).toEqual(["c", "a", "b"]);
	expect(names({ type: "project.removed", projectId: "a" })).toEqual(["b"]);
});
