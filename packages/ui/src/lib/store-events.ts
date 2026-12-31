/**
 * Turning server events into store updates.
 *
 * Kept out of the store itself so it can be run without a socket, a client, or a
 * React tree: every function here takes the state it reads and returns the state it
 * changes. The store's job is to hold the result and carry out the follow-ups.
 *
 * Follow-ups are returned as data rather than performed. Two events need something
 * fetched afterwards, and a reducer that called back into the store would have to be
 * tested with a whole store standing behind it — which is what made this untestable
 * while it lived inline in `connect()`.
 */
import type {
	ActionRun,
	AttachmentState,
	ChatMessage,
	FileStatusChange,
	GlobalEvent,
	McpLogEntry,
	McpStatus,
	ModelInfo,
	ModelRole,
	PendingAsk,
	PendingPlanApproval,
	PlanState,
	Project,
	ProtocolError,
	QueuedMessage,
	ServiceDefinition,
	SessionEvent,
	SessionResult,
	SessionState,
	SessionStats,
	SessionSummary,
	SlashCommand,
} from "@mica/protocol";
import { aggregateRequestUsage, isNothingToCompact } from "@mica/protocol";
import type { ExtensionNotice, OutgoingMessage } from "../store.ts";
import { applySessionEvent, emptyTimeline, type Timeline } from "./timeline.ts";
export function mergeSessionState(
	previous: SessionState | undefined,
	incoming: SessionState,
): SessionState {
	return {
		...incoming,
		...(incoming.admission === undefined && previous?.admission !== undefined
			? { admission: previous.admission, admissionLimits: previous.admissionLimits }
			: {}),
		...(incoming.usageAggregate === undefined && previous?.usageAggregate !== undefined
			? { usageAggregate: previous.usageAggregate }
			: {}),
		...(incoming.usageRequests === undefined && previous?.usageRequests !== undefined
			? { usageRequests: previous.usageRequests }
			: {}),
		...(incoming.workflowRuns === undefined && previous?.workflowRuns !== undefined
			? { workflowRuns: previous.workflowRuns }
			: {}),
	};
}

export type EventState = {
	sessions: SessionSummary[];
	/** Session IDs hidden from the sidebar by the server. */
	archivedSessionIds: string[];
	sessionFolders?: import("@mica/protocol").SessionFolder[];
	/** Newest first. */
	projects?: Project[];
	selectedSessionId: string | null;
	timelines: Record<string, Timeline>;
	historyLoaded: Record<string, boolean>;
	attachments: Record<string, AttachmentState>;
	fileStatuses: Record<string, Record<string, FileStatusChange["status"]>>;
	states: Record<string, SessionState>;
	errors: Record<string, ProtocolError>;
	outgoing: Record<string, OutgoingMessage[]>;
	extensionNotices: Record<string, ExtensionNotice[]>;
	mcpStatus: Record<string, McpStatus>;
	mcpLog: Record<string, McpLogEntry[]>;
	queued: Record<string, OutgoingMessage[]>;
	asks: Record<string, PendingAsk | null>;
	activeHasOlder: Record<string, boolean>;
	compactedHistory: Record<string, { messages: ChatMessage[]; hasOlder: boolean; loaded: boolean }>;
	hasOlder: Record<string, boolean>;
	activity: Record<string, boolean>;
	/** Latest turn results that no paired device has opened yet. */
	unseenSessionResults: Record<string, SessionResult>;
	models: Record<string, ModelInfo[]>;
	modelLoadStates: Record<string, "idle" | "loading" | "ready" | "refreshing" | "error">;
	modelSwitching: Record<string, boolean>;
	stats: Record<string, SessionStats>;
	commands: Record<string, SlashCommand[]>;
	serviceDefinitions: Record<string, ServiceDefinition[]>;
	serviceDefinitionLoading: Record<string, boolean>;
	serviceDefinitionErrors: Record<string, ProtocolError>;
	/** Latest legacy action run, keyed by session, for transcript readers. */
	actionRuns: Record<string, ActionRun | undefined>;
	/** Plan mode state per session, and the plan file each one wrote. */
	plans: Record<string, PlanState>;
	planFilePaths: Record<string, string>;
	planApprovals: Record<string, PendingPlanApproval>;
	planModelRoles: Record<string, ModelRole[]>;
	/** The source plan awaiting an execution child, if any. */
	planExecutionTransition: {
		planningSessionId: string;
		approvalId: string;
		planTitle: string;
	} | null;
};

export type EventPatch = Partial<EventState>;

/**
 * Something to do after the state has been updated.
 *
 * Returned rather than done, so the reducer stays a plain function of its input.
 */
export type EventEffect =
	| { kind: "refreshSessions" }
	| { kind: "refetchSession"; sessionId: string }
	| { kind: "loadPlan"; sessionId: string }
	| {
			kind: "selectSession";
			sessionId: string;
			fresh?: boolean;
			attach?: "deferred" | "immediate";
	  };
export type Reduced = { patch: EventPatch; effects: EventEffect[] };

/**
 * A copy of `record` without `key`.
 *
 * Returns the same reference when the key is absent, so a removal that changes
 * nothing does not hand zustand a new object and re-render every reader of it.
 */
function without<T>(record: Record<string, T>, key: string): Record<string, T> {
	if (!(key in record)) return record;
	const next = { ...record };
	delete next[key];
	return next;
}

function withTimelineStreaming(
	timelines: Record<string, Timeline>,
	sessionId: string,
	streaming: boolean,
): Record<string, Timeline> {
	const timeline = timelines[sessionId];
	if (!timeline || timeline.streaming === streaming) return timelines;
	return { ...timelines, [sessionId]: { ...timeline, streaming } };
}

/** Match each loaded timeline to the current server activity list. */
export function reconcileTimelineActivity(
	timelines: Record<string, Timeline>,
	activeSessionIds: ReadonlySet<string>,
): Record<string, Timeline> {
	let next: Record<string, Timeline> | undefined;
	for (const [sessionId, timeline] of Object.entries(timelines)) {
		const streaming = activeSessionIds.has(sessionId);
		if (timeline.streaming === streaming) continue;
		next ??= { ...timelines };
		next[sessionId] = { ...timeline, streaming };
	}
	return next ?? timelines;
}

/** How many extension notices one session keeps before the oldest fall off. */
const MAX_EXTENSION_NOTICES = 50;

/** One session's timeline, or an empty one for a session nothing has arrived for yet. */
export const timelineFor = (timelines: Record<string, Timeline>, sessionId: string): Timeline =>
	timelines[sessionId] ?? emptyTimeline();

/** Whether a server-rendered prompt is the same message the composer sent. */
function promptEchoMatches(localText: string, echoedText: string): boolean {
	const local = localText.trim();
	const echoed = echoedText.trim();
	if (local === echoed) return true;

	const command = local.match(/^\/skill:([^\s]+)(?:\s+([\s\S]*))?$/);
	const invocation = echoed.match(
		/^<skill name="([^"]+)"[^>]*>[\s\S]*?<\/skill>(?:\s+([\s\S]+))?$/,
	);
	if (!command || !invocation || command[1] !== invocation[1]) return false;
	return (command[2]?.trim() ?? "") === (invocation[2]?.trim() ?? "");
}

/** Remove only the browser copy that this echoed user message confirms. */
export function withoutOutgoingEcho(
	outgoing: readonly OutgoingMessage[],
	event: SessionEvent,
): readonly OutgoingMessage[] {
	if (event.type === "agent.end") return [];
	if (
		event.type !== "message.start" &&
		event.type !== "message.end" &&
		event.type !== "message.snapshot"
	)
		return outgoing;
	const message = event.message;
	if (message.role !== "user" || message.synthetic === true) return outgoing;
	const text = messageText(message);
	// Pi does not tag steering echoes; only an explicit flag can constrain the mode.
	const index = outgoing.findIndex(
		(entry) =>
			promptEchoMatches(entry.text, text) &&
			(message.steering !== true || entry.mode === undefined || entry.mode === "steer"),
	);
	if (index === -1) return outgoing;
	return [...outgoing.slice(0, index), ...outgoing.slice(index + 1)];
}

/** The plain text of a message, with every text part joined in order. */
function messageText(message: { content: readonly { type: string; text?: string }[] }): string {
	return message.content
		.map((part) => (part.type === "text" ? (part.text ?? "") : ""))
		.join("")
		.trim();
}

/**
 * The waiting messages as the server lists them.
 *
 * This browser's own copy of one is kept, because the list carries neither its images nor
 * its files. A message the server has not listed yet stays: it is still on its way there.
 */
export function withServerQueue(
	state: Pick<EventState, "queued" | "outgoing">,
	sessionId: string,
	list: readonly QueuedMessage[] | undefined,
): Partial<Pick<EventState, "queued" | "outgoing">> {
	if (!list) return {};
	const queued = state.queued[sessionId] ?? [];
	const outgoing = state.outgoing[sessionId] ?? [];
	if (
		list.length === queued.length &&
		list.every((entry, index) => queued[index]?.listed && queued[index]?.localId === entry.id)
	)
		return {};
	const listed = new Set(list.map(({ id }) => id));
	const own = new Map([...queued, ...outgoing].map((message) => [message.localId, message]));
	const sending = outgoing.filter(({ localId }) => !localId || !listed.has(localId));
	return {
		queued: {
			...state.queued,
			[sessionId]: [
				...list.map((entry) => ({
					...(own.get(entry.id) ?? { text: entry.text, images: [], files: [] }),
					mode: entry.mode,
					localId: entry.id,
					listed: entry,
				})),
				...queued.filter((message) => !message.listed && !listed.has(message.localId ?? "")),
			],
		},
		...(sending.length < outgoing.length
			? { outgoing: { ...state.outgoing, [sessionId]: sending } }
			: {}),
	};
}

/**
 * Drop the copy of a queued message that omp has now taken.
 *
 * The server's list says so too, but only after the message itself, and leaving the copy
 * until then would draw the same message twice.
 *
 * Only the first match goes. Sending the same text two times queues two messages, and
 * one echo means only one of them has landed.
 *
 * Returns the same array when nothing matches, so an unrelated user message does not
 * hand zustand a new array and re-render every reader of it.
 */
export function withoutQueuedEcho(
	queued: readonly OutgoingMessage[],
	text: string,
): readonly OutgoingMessage[] {
	const wanted = text.trim();
	if (wanted.length === 0) return queued;
	const index = queued.findIndex((entry) => promptEchoMatches(entry.text, wanted));
	if (index === -1) return queued;
	return [...queued.slice(0, index), ...queued.slice(index + 1)];
}

/**
 * Whether an attachment change is worth putting a banner on screen.
 *
 * A failure always is. An eviction usually is not: the supervisor evicts the
 * least-recently-used **idle** session when it needs the slot, and never one that is
 * mid-turn, so a background session going away is housekeeping and it reattaches
 * transparently next time it is opened. Reporting every eviction meant reading through
 * a project's sessions left `capacity_exhausted` banners on the ones already moved on
 * from.
 *
 * It still matters for the session being looked at, where the child going away is
 * something the user needs to know about.
 */
export function attachmentBanner(
	attachment: AttachmentState,
	reason: string | undefined,
	isSelected: boolean,
): ProtocolError | null {
	if (attachment === "failed") {
		return {
			code: "agent_unavailable",
			message: reason ?? "the agent process failed",
			retryable: true,
		};
	}
	if (attachment === "evicted" && isSelected) {
		return {
			code: "capacity_exhausted",
			message: reason ?? "this session was evicted to free a slot",
			retryable: true,
		};
	}
	return null;
}

/** Apply one event that belongs to a single session. */
export function reduceSessionEvent(
	state: EventState,
	sessionId: string,
	event: SessionEvent,
): Reduced {
	const effects: EventEffect[] = [];
	const patch: EventPatch = {
		timelines: {
			...state.timelines,
			[sessionId]: applySessionEvent(timelineFor(state.timelines, sessionId), event),
		},
	};

	if (event.type === "admission.state" && state.states[sessionId]) {
		patch.states = {
			...state.states,
			[sessionId]: {
				...state.states[sessionId],
				admission: event.entries,
				admissionLimits: event.limits,
			},
		};
	}
	if (event.type === "usage.request") {
		const root = event.record.rootSessionId;
		const previous = state.states[root];
		if (
			previous &&
			!(previous.usageRequests ?? []).some((record) => record.requestId === event.record.requestId)
		) {
			patch.states = {
				...state.states,
				[root]: {
					...previous,
					usageRequests: [...(previous.usageRequests ?? []), event.record].slice(-256),
					usageAggregate: aggregateRequestUsage(
						root,
						[event.record],
						previous.usageAggregate ?? aggregateRequestUsage(root, previous.usageRequests ?? []),
					),
				},
			};
		}
	}
	if (event.type === "action.updated") {
		patch.actionRuns = { ...state.actionRuns, [sessionId]: event.run };
	}
	if (event.type === "action.output") {
		const current = state.actionRuns[sessionId];
		if (current?.runId === event.runId) {
			const output = `${current.output}${event.delta}`;
			const maxBytes = 256 * 1024;
			const encoded = new TextEncoder().encode(output);
			let bounded = output;
			let truncatedByLimit = false;
			if (encoded.byteLength > maxBytes) {
				bounded = new TextDecoder().decode(encoded.slice(0, maxBytes));
				while (new TextEncoder().encode(bounded).byteLength > maxBytes) {
					bounded = bounded.slice(0, -1);
				}
				truncatedByLimit = true;
			}
			patch.actionRuns = {
				...state.actionRuns,
				[sessionId]: {
					...current,
					output: bounded,
					outputBytes: event.outputBytes,
					truncated: event.truncated || truncatedByLimit,
				},
			};
		}
	}
	const outgoing = state.outgoing[sessionId];
	if (outgoing && outgoing.length > 0) {
		const remaining = withoutOutgoingEcho(outgoing, event);
		if (remaining !== outgoing) patch.outgoing = { ...state.outgoing, [sessionId]: [...remaining] };
	}
	const held = state.queued[sessionId];
	if (held !== undefined && held.length > 0) {
		if (
			(event.type === "message.start" ||
				event.type === "message.end" ||
				event.type === "message.snapshot") &&
			event.message.role === "user" &&
			event.message.steering !== true &&
			event.message.synthetic !== true &&
			// The list has caught up by the end, and a second match would drop one that reads the same.
			(event.type === "message.start" || !held.some((message) => message.listed))
		) {
			const kept = withoutQueuedEcho(held, messageText(event.message));
			if (kept !== held) patch.queued = { ...state.queued, [sessionId]: [...kept] };
		}
		/*
		 * A backstop for a message whose echo never matched. omp reporting an idle
		 * session with an empty queue is proof that nothing is still waiting, so
		 * anything left here is a ghost.
		 */
		if (
			event.type === "state" &&
			!event.state.isStreaming &&
			event.state.queuedMessageCount === 0
		) {
			patch.queued = { ...state.queued, [sessionId]: [] };
		}
	}
	if (event.type === "state")
		Object.assign(
			patch,
			withServerQueue({ ...state, ...patch }, sessionId, event.state.queuedMessages),
		);
	if (event.type === "ask.requested") {
		patch.asks = { ...state.asks, [sessionId]: event.ask };
	}
	if (event.type === "ask.snapshot") {
		patch.asks = { ...state.asks, [sessionId]: event.asks[0] ?? null };
	}
	if (event.type === "ask.settled" && state.asks[sessionId]?.askId === event.settlement.askId) {
		patch.asks = { ...state.asks, [sessionId]: null };
	}
	if (event.type === "state") {
		patch.states = {
			...state.states,
			[sessionId]: mergeSessionState(state.states[sessionId], event.state),
		};
	}
	if (event.type === "files.status") {
		const next = { ...(state.fileStatuses[sessionId] ?? {}) };
		for (const change of event.changes) next[change.path] = change.status;
		for (const path of event.cleared) delete next[path];
		const fileStatuses = { ...state.fileStatuses };
		if (Object.keys(next).length === 0) delete fileStatuses[sessionId];
		else fileStatuses[sessionId] = next;
		patch.fileStatuses = fileStatuses;
	}
	if (event.type === "session.error") {
		patch.errors = { ...state.errors, [sessionId]: event.error };
	}
	/*
	 * Kept, and kept in order. An extension may report several things for one command
	 * — `/mcp` names every server it found — and the last line alone is not the answer.
	 * Bounded so a chatty extension cannot grow the tab without end.
	 */
	if (event.type === "extension.notice") {
		const held = state.extensionNotices[sessionId] ?? [];
		patch.extensionNotices = {
			...state.extensionNotices,
			[sessionId]: [
				...held,
				{ id: crypto.randomUUID(), level: event.level, message: event.message, at: Date.now() },
			].slice(-MAX_EXTENSION_NOTICES),
		};
	}
	/*
	 * A compaction that failed says so on the same shelf an extension reports on.
	 * Until now it said nothing at all: the conversation simply went on, still too
	 * long, with no hint that the thing meant to shorten it had given up. A
	 * cancellation is not a failure and carries no message.
	 */
	if (event.type === "compaction.end" && !event.aborted && event.errorMessage !== undefined) {
		const held = state.extensionNotices[sessionId] ?? [];
		const idle = isNothingToCompact(event.errorMessage);
		patch.extensionNotices = {
			...state.extensionNotices,
			[sessionId]: [
				...held,
				{
					id: crypto.randomUUID(),
					level: idle ? ("info" as const) : ("error" as const),
					at: Date.now(),
					// Pi's own message usually says so already; saying it twice reads as a stutter.
					message: idle
						? /^already/i.test(event.errorMessage)
							? "Already compacted, nothing new to summarise."
							: "Nothing to compact yet, the conversation is still short."
						: /^compaction failed/i.test(event.errorMessage)
							? event.errorMessage
							: `Compaction failed: ${event.errorMessage}`,
				},
			].slice(-MAX_EXTENSION_NOTICES),
		};
	}
	if (event.type === "mcp.status") {
		// An empty snapshot still acknowledges the configuration revision loaded by this session.
		patch.mcpStatus = { ...state.mcpStatus, [sessionId]: event.status };
	}
	if (event.type === "mcp.log") {
		patch.mcpLog = { ...state.mcpLog, [sessionId]: event.entries };
	}
	if (event.type === "commands.updated") {
		patch.commands = { ...state.commands, [sessionId]: event.commands };
	}
	if (event.type === "service.definitions") {
		patch.serviceDefinitions = {
			...state.serviceDefinitions,
			[sessionId]: event.definitions,
		};
	}

	if (event.type === "plan.state") {
		patch.plans = { ...state.plans, [sessionId]: event.state };
	}

	if (event.type === "plan.approval.requested") {
		patch.planApprovals = { ...state.planApprovals, [sessionId]: event.approval };
	}

	if (event.type === "plan.approval.settled") {
		// Only clear what was actually answered: a stale frame for an older approval
		// must not take down the one currently on screen.
		const waiting = state.planApprovals[sessionId];
		if (event.result.decision !== "refine" && waiting?.approvalId === event.result.approvalId) {
			patch.planApprovals = without(state.planApprovals, sessionId);
		}
	}

	/*
	 * A title the server generated arrives on the state channel, but the sidebar
	 * labels sessions from disk summaries. Refetch when the two disagree, or an
	 * auto-titled session keeps its old label until something else happens to
	 * refresh the list.
	 *
	 * Guarded by the comparison so this cannot loop: once the summary carries the
	 * name, the condition stops being true.
	 */
	if (event.type === "state" && event.state.sessionName) {
		const known = state.sessions.find((session) => session.id === sessionId);
		if (known && known.title !== event.state.sessionName) effects.push({ kind: "refreshSessions" });
	}

	return { patch, effects };
}

/** Apply one event that is about the server as a whole. */
export function reduceGlobalEvent(state: EventState, event: GlobalEvent): Reduced {
	switch (event.type) {
		case "session.attachment": {
			const effects: EventEffect[] = [];

			/*
			 * Rebuild the timeline once a child is attached.
			 *
			 * History can come from the session file before a child attaches, then from
			 * omp after it attaches. The two sources can contain different internal
			 * entries. A fresh read now replaces the old message set with the child's
			 * view, so later live indices stay at the end of that view.
			 *
			 * Refetching is also needed because the child is the source that continues
			 * the conversation.
			 */
			if (event.attachment === "attached" && event.sessionId === state.selectedSessionId) {
				effects.push({ kind: "refetchSession", sessionId: event.sessionId });
			}

			const errors = { ...state.errors };
			const banner = attachmentBanner(
				event.attachment,
				event.reason,
				event.sessionId === state.selectedSessionId,
			);
			if (banner) errors[event.sessionId] = banner;

			/*
			 * A session without a child cannot be working. Clearing this here means a
			 * detached or evicted session cannot keep a stale "streaming" dot forever,
			 * which would be worse than showing nothing — the whole point of the dot is
			 * that it can be trusted.
			 */
			const activity = { ...state.activity };
			const timelines =
				event.attachment === "attached"
					? state.timelines
					: withTimelineStreaming(state.timelines, event.sessionId, false);
			if (event.attachment !== "attached") delete activity[event.sessionId];

			const states = { ...state.states };
			if (event.attachment === "failed") delete states[event.sessionId];

			return {
				patch: {
					attachments: { ...state.attachments, [event.sessionId]: event.attachment },
					errors,
					activity,
					timelines,
					states,
				},
				effects,
			};
		}

		case "session.activity":
			return {
				patch: {
					// The list is fetched once per connection, so a session's age and its place
					// in Recent only move if activity moves them here.
					sessions: state.sessions.map((session) =>
						session.id === event.sessionId ? { ...session, modifiedAt: Date.now() } : session,
					),
					activity: { ...state.activity, [event.sessionId]: event.streaming },
					timelines: withTimelineStreaming(state.timelines, event.sessionId, event.streaming),
				},
				effects: [],
			};

		case "session.folders.changed":
			return { patch: { sessionFolders: event.folders }, effects: [] };

		case "project.changed": {
			const projects = state.projects ?? [];
			return {
				patch: {
					projects: projects.some((project) => project.id === event.project.id)
						? projects.map((project) => (project.id === event.project.id ? event.project : project))
						: [event.project, ...projects],
				},
				effects: [],
			};
		}

		case "project.removed":
			return {
				patch: {
					projects: (state.projects ?? []).filter((project) => project.id !== event.projectId),
				},
				effects: [],
			};

		case "session.archive.changed": {
			const archivedSessionIds = new Set(state.archivedSessionIds);
			if (event.archived) archivedSessionIds.add(event.sessionId);
			else archivedSessionIds.delete(event.sessionId);
			return {
				patch: { archivedSessionIds: [...archivedSessionIds] },
				effects: [],
			};
		}

		case "artifact.removed":
		case "models.updated":
			return { patch: {}, effects: [] };

		/*
		 * A turn that finishes or fails stays marked until a device opens the session.
		 * A selected session is already visible, so its marker is cleared.
		 */
		case "session.notice": {
			if (event.kind !== "turn.finished" && event.kind !== "turn.failed")
				return { patch: {}, effects: [] };
			const unseenSessionResults = { ...state.unseenSessionResults };
			if (state.selectedSessionId === event.sessionId) {
				delete unseenSessionResults[event.sessionId];
			} else {
				unseenSessionResults[event.sessionId] =
					event.kind === "turn.failed" ? "failed" : "finished";
			}
			return { patch: { unseenSessionResults }, effects: [] };
		}

		case "session.viewed":
			return {
				patch: { unseenSessionResults: without(state.unseenSessionResults, event.sessionId) },
				effects: [],
			};

		case "session.upsert": {
			const others = state.sessions.filter((session) => session.id !== event.session.id);
			return {
				patch: { sessions: [...others, event.session].sort((a, b) => b.modifiedAt - a.modifiedAt) },
				effects: [],
			};
		}

		/*
		 * The server has moved the live child before it emits this event. Follow the
		 * move when the browser is still looking at the planning session or waiting
		 * for this approval. The connection handler runs the select effect, which
		 * performs the real subscription request.
		 */
		case "plan.execution.started": {
			const planFilePaths =
				state.planFilePaths[event.executionSessionId] === event.planFilePath
					? state.planFilePaths
					: { ...state.planFilePaths, [event.executionSessionId]: event.planFilePath };
			if (event.executionSessionId === event.planningSessionId)
				return { patch: { planFilePaths }, effects: [] };
			const follows =
				state.selectedSessionId === event.planningSessionId ||
				(state.planExecutionTransition?.planningSessionId === event.planningSessionId &&
					state.planExecutionTransition.approvalId === event.approvalId);
			return follows
				? {
						patch: { planFilePaths, selectedSessionId: event.executionSessionId },
						effects: [
							{
								kind: "selectSession",
								sessionId: event.executionSessionId,
								fresh: true,
								attach: "immediate",
							},
							{ kind: "loadPlan", sessionId: event.executionSessionId },
						],
					}
				: { patch: { planFilePaths }, effects: [] };
		}

		/*
		 * Drop the session and everything held under its id.
		 *
		 * All of it, not just the sidebar entry. The maps below are keyed by session id
		 * and nothing would ever clear them otherwise, so a long-lived tab would keep a
		 * deleted session's whole transcript, subagents and errors in memory — and hand
		 * them straight back if omp ever reused the id.
		 *
		 * Handled here rather than in the delete action so a session deleted in another
		 * tab cleans up in this one too. This event is the only notice that tab gets.
		 */
		case "session.removed": {
			const gone = event.sessionId;
			return {
				patch: {
					sessions: state.sessions.filter((session) => session.id !== gone),
					...(state.selectedSessionId === gone ? { selectedSessionId: null } : {}),
					timelines: without(state.timelines, gone),
					historyLoaded: without(state.historyLoaded, gone),
					fileStatuses: without(state.fileStatuses, gone),
					attachments: without(state.attachments, gone),
					states: without(state.states, gone),
					errors: without(state.errors, gone),
					outgoing: without(state.outgoing, gone),
					queued: without(state.queued, gone),
					asks: without(state.asks, gone),
					hasOlder: without(state.hasOlder, gone),
					activeHasOlder: without(state.activeHasOlder, gone),
					compactedHistory: without(state.compactedHistory, gone),
					activity: without(state.activity, gone),
					unseenSessionResults: without(state.unseenSessionResults, gone),
					archivedSessionIds: state.archivedSessionIds.filter((sessionId) => sessionId !== gone),
					models: without(state.models, gone),
					modelLoadStates: without(state.modelLoadStates, gone),
					modelSwitching: without(state.modelSwitching, gone),
					stats: without(state.stats, gone),
					commands: without(state.commands, gone),
					serviceDefinitions: without(state.serviceDefinitions, gone),
					serviceDefinitionLoading: without(state.serviceDefinitionLoading, gone),
					serviceDefinitionErrors: without(state.serviceDefinitionErrors, gone),
					actionRuns: without(state.actionRuns, gone),
					plans: without(state.plans, gone),
					planFilePaths: without(state.planFilePaths, gone),
					planApprovals: without(state.planApprovals, gone),
					planModelRoles: without(state.planModelRoles, gone),
					// Not a per-session map: one transition at a time, so it is cleared
					// only when it belongs to the session that just went away.
					...(state.planExecutionTransition?.planningSessionId === gone
						? { planExecutionTransition: null }
						: {}),
				},
				effects: [],
			};
		}

		default:
			// `service.updated` is handed to the services store by the socket handler.
			return { patch: {}, effects: [] };
	}
}
