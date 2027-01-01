/**
 * Timeline reducer.
 *
 * Pure, so the streaming logic can be tested without React. This is where
 * streaming bugs live, so the rules are explicit:
 *
 * - `message.end` and `message.snapshot` carry the authoritative message and
 *   replace whatever deltas built up. Deltas are an optimization, never the truth.
 * - Ordering comes from a message's `index`, not arrival order. Events can
 *   interleave, and sorting by index is stable where arrival is not.
 * - Chunk boundaries are meaningless. The same reply arrived as 7 deltas from one
 *   model and 2 from another in early tests, so nothing keys off them.
 */
import type {
	ChatMessage,
	CompactionReason,
	ContentPart,
	ImagePart,
	MessageId,
	ModelChange,
	SessionEvent,
} from "@mica/protocol";
import { messageIndex, SUBAGENT_CHECKIN_TYPE, SUBAGENT_NOTICE_TYPE } from "@mica/protocol";

function toolOutputText(output: string, isError: boolean): string {
	return isError && output === "No result provided"
		? "Interrupted: the agent stopped before this finished."
		: output;
}

export type Timeline = {
	/** Message ids in display order. */
	order: MessageId[];
	byId: Record<MessageId, ChatMessage>;
	/** Tool calls by id, so results can be paired with their invocation. */
	tools: Record<string, ToolActivity>;
	/** True while a turn is running, tracked from the live stream. */
	streaming: boolean;
	/**
	 * Set when a delta arrived for a message we never saw start. Signals the
	 * timeline is incomplete and a history refetch is warranted, rather than
	 * silently showing a partial conversation as if it were whole.
	 */
	desynced: boolean;
	/** Tool calls waiting on a decision, oldest first. */
	approvals: PendingApproval[];
	/** Whether this session gates tool calls at all. */
	gated: boolean;
	/**
	 * Exact calls this session may now run without asking.
	 *
	 * Shown so the gate stays trustworthy: once a call is approved with "stop asking",
	 * later ones like it run silently, and a gate that lets things through with no
	 * visible count and no way back is worse than no gate.
	 */
	rememberedApprovals: number;
	/** Non-null while omp is retrying a provider error. */
	retry: RetryStatus | null;
	/**
	 * Non-null while a compaction is running, carrying what started it.
	 *
	 * A successful compaction empties the timeline on its way past, so this is set
	 * again by nothing and cleared by the end event that follows the reset.
	 */
	compaction: CompactionStatus | null;
	/** Permanent model switches, recovered from history and live events. */
	modelChanges: ModelChange[];
};

export type PendingApproval = {
	approvalId: string;
	toolName: string;
	input?: unknown;
	preview?: { status: "available" | "truncated" | "unavailable"; diff?: string; reason?: string };
	expiresAt: number;
};

/** What omp is doing while it retries a provider error. */
export type RetryStatus = {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
	errorMessage: string;
};

/** Why the conversation is being rewritten right now. */
export type CompactionStatus = { reason: CompactionReason };

export type ToolActivity = {
	toolCallId: string;
	toolName: string;
	arguments: Record<string, unknown>;
	intent?: string;
	status: "running" | "ok" | "error";
	/**
	 * When this client first saw the call run. The model takes a while to write one, and one in
	 * a batch can wait for the others, so the message's own time says neither.
	 */
	startedAt?: number;
	partialResult?: unknown;
	/** Flattened text output. */
	output?: string;
	/**
	 * Pictures the tool answered with.
	 *
	 * A result is not always text. An MCP screenshot is the ordinary case, and these
	 * used to be dropped on the way here, so a card showed an empty answer while the
	 * model had been handed the image.
	 */
	images?: ImagePart[];
	/** Tool-defined structured payload; `edit`/`write` put a unified diff here. */
	details?: unknown;
	/** The stored body is available through the focused tool-result command. */
	deferred?: boolean;
};

export function emptyTimeline(): Timeline {
	return {
		order: [],
		byId: {},
		tools: {},
		streaming: false,
		desynced: false,
		approvals: [],
		gated: false,
		modelChanges: [],
		rememberedApprovals: 0,
		retry: null,
		compaction: null,
	};
}

export function timelineMessages(timeline: Timeline): ChatMessage[] {
	return timeline.order
		.map((id) => timeline.byId[id])
		.filter((message): message is ChatMessage => Boolean(message));
}

export type ToolResultMessage = Extract<ChatMessage, { role: "toolResult" }>;

/**
 * The result message of each call, newest kept when a page repeats one.
 *
 * `tools` holds what a result said; this holds *when* it arrived, which is the only
 * record of how long a call took. Both the folded run and a helper's record read it.
 */
export function resultsByCall(
	messages: readonly ChatMessage[],
): ReadonlyMap<string, ToolResultMessage> {
	const results = new Map<string, ToolResultMessage>();
	for (const message of messages) {
		if (message.role !== "toolResult") continue;
		const previous = results.get(message.toolCallId);
		if (previous === undefined || message.index >= previous.index) {
			results.set(message.toolCallId, message);
		}
	}
	return results;
}

function conflictsWithExisting(existing: ChatMessage | undefined, message: ChatMessage): boolean {
	if (!existing) return false;
	if (existing.role !== message.role) return true;
	if (existing.role === "user" && message.role === "user") {
		return JSON.stringify(existing.content) !== JSON.stringify(message.content);
	}
	if (existing.role === "toolResult" && message.role === "toolResult") {
		return existing.toolCallId !== message.toolCallId;
	}
	return false;
}

/** Insert or replace a message, keeping `order` sorted by index. */
function upsert(timeline: Timeline, message: ChatMessage): Timeline {
	const expectedIndex = messageIndex(message.id);
	const existing = timeline.byId[message.id];
	if (message.index !== expectedIndex || conflictsWithExisting(existing, message)) {
		return { ...timeline, desynced: true };
	}
	const byId = { ...timeline.byId, [message.id]: message };
	const order = timeline.order.includes(message.id)
		? timeline.order
		: [...timeline.order, message.id].sort((a, b) => messageIndex(a) - messageIndex(b));
	return { ...timeline, byId, order };
}

/**
 * A message a delta referenced but we never saw start.
 *
 * Only assistant messages stream, so the role is known. The timeline is flagged
 * desynced so the UI can refetch rather than trusting this reconstruction.
 */
function placeholder(messageId: MessageId): ChatMessage {
	return {
		role: "assistant",
		id: messageId,
		index: messageIndex(messageId),
		timestamp: 0,
		content: [],
	};
}

/** Widen a content array so `index` is addressable, padding with empty text parts. */
function ensureIndex(
	content: ContentPart[],
	index: number,
	channel: "text" | "thinking" | "toolcall",
): ContentPart[] {
	const next = [...content];
	while (next.length <= index) {
		next.push(emptyPart(channel));
	}
	if (!next[index]) next[index] = emptyPart(channel);
	return next;
}

function emptyPart(channel: "text" | "thinking" | "toolcall"): ContentPart {
	switch (channel) {
		case "text":
			return { type: "text", text: "" };
		case "thinking":
			return { type: "thinking", thinking: "" };
		case "toolcall":
			// Name and arguments are unknown until the call finishes streaming.
			return { type: "toolCall", id: "", name: "", arguments: {} };
	}
}

/**
 * Place a streamed fragment in its part.
 *
 * With an offset this is a write, not an append, so replaying the same delta lands on
 * the same text — which is what lets a history page be committed and the events around
 * it replayed over the top without counting how many of them the page already carried.
 * Without one it falls back to appending, for a server that does not send offsets.
 *
 * A fragment landing past the end is padded rather than dropped: a hole is visible and
 * recoverable, whereas silently discarding it loses the rest of the message.
 */
function writeDelta(text: string, delta: string, offset: number | undefined): string {
	if (offset === undefined) return text + delta;
	if (offset === text.length) return text + delta;
	if (offset < text.length) {
		return text.slice(0, offset) + delta + text.slice(offset + delta.length);
	}
	return text.padEnd(offset, " ") + delta;
}

function appendDelta(
	part: ContentPart,
	channel: "text" | "thinking" | "toolcall",
	delta: string,
	offset?: number,
): ContentPart {
	if (channel === "text" && part.type === "text") {
		return { ...part, text: writeDelta(part.text, delta, offset) };
	}
	if (channel === "thinking" && part.type === "thinking") {
		return { ...part, thinking: writeDelta(part.thinking, delta, offset) };
	}
	// A `toolcall` delta is a fragment of partial JSON for the call's arguments.
	// Appending it anywhere renderable would show the user raw half-parsed JSON, so
	// it is dropped; `part.end` delivers the parsed arguments.
	return part;
}

export function applySessionEvent(timeline: Timeline, event: SessionEvent): Timeline {
	switch (event.type) {
		case "agent.start":
			return { ...timeline, streaming: true };

		case "agent.end":
			return { ...timeline, streaming: false };

		case "turn.start":
		case "turn.end":
		// Says a record can be read, which the transcript itself does not show.
		case "turn.recorded":
			return timeline;

		case "message.start": {
			const existing = timeline.byId[event.message.id];
			if (
				event.message.role === "assistant" &&
				existing?.role === "assistant" &&
				existing.content.length > 0
			) {
				/*
				 * The same message starting again is a replay: a page is stamped from
				 * before its read, so everything after that is applied over it, and the
				 * page already carries the message being written. Only a different
				 * message under this id means the numbering has come apart.
				 */
				if (existing.timestamp === event.message.timestamp) return timeline;
				return { ...timeline, desynced: true };
			}
			return upsert(timeline, event.message);
		}
		case "message.end":
		case "message.snapshot":
			return upsert(timeline, event.message);

		case "part.start": {
			const existing = timeline.byId[event.messageId];
			const message = existing ?? placeholder(event.messageId);
			const content = ensureIndex(message.content, event.contentIndex, event.channel);
			return {
				...upsert(
					{ ...timeline, desynced: timeline.desynced || !existing },
					{ ...message, content },
				),
			};
		}

		case "part.toolcall": {
			const existing = timeline.byId[event.messageId];
			const message = existing ?? placeholder(event.messageId);
			const content = ensureIndex(message.content, event.contentIndex, "toolcall");
			const current = content[event.contentIndex];
			if (current?.type === "toolCall") {
				content[event.contentIndex] = {
					...current,
					// A later event can arrive without the name, and once without the
					// arguments as well, so neither is allowed to erase what is known.
					name: event.name || current.name,
					arguments: event.arguments ?? current.arguments,
				};
			}
			return upsert(
				{ ...timeline, desynced: timeline.desynced || !existing },
				{ ...message, content },
			);
		}

		case "part.delta": {
			const existing = timeline.byId[event.messageId];
			const message = existing ?? placeholder(event.messageId);
			const content = ensureIndex(message.content, event.contentIndex, event.channel);
			const current = content[event.contentIndex];
			if (current)
				content[event.contentIndex] = appendDelta(
					current,
					event.channel,
					event.delta,
					event.offset,
				);
			return upsert(
				{ ...timeline, desynced: timeline.desynced || !existing },
				{ ...message, content },
			);
		}

		case "part.end": {
			const existing = timeline.byId[event.messageId];
			const message = existing ?? placeholder(event.messageId);
			const content = ensureIndex(message.content, event.contentIndex, event.channel);
			// The finished part is authoritative; it replaces whatever deltas built.
			content[event.contentIndex] = event.part;
			return upsert(
				{ ...timeline, desynced: timeline.desynced || !existing },
				{ ...message, content },
			);
		}

		case "tool.start":
			return {
				...timeline,
				tools: {
					...timeline.tools,
					[event.toolCallId]: {
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						arguments: event.arguments,
						...(event.intent ? { intent: event.intent } : {}),
						status: "running",
						startedAt: timeline.tools[event.toolCallId]?.startedAt ?? Date.now(),
					},
				},
			};

		case "tool.update": {
			const existing = timeline.tools[event.toolCallId];
			if (!existing) return timeline;
			return {
				...timeline,
				tools: {
					...timeline.tools,
					[event.toolCallId]: {
						...existing,
						// A call that was already running when the session was opened comes from history.
						startedAt: existing.startedAt ?? Date.now(),
						partialResult: event.partialResult,
					},
				},
			};
		}

		case "tool.end": {
			const existing = timeline.tools[event.toolCallId] ?? {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				arguments: {},
				status: "running" as const,
			};
			return {
				...timeline,
				tools: {
					...timeline.tools,
					[event.toolCallId]: {
						...existing,
						status: event.isError ? "error" : "ok",
						...(event.output !== undefined
							? { output: toolOutputText(event.output, event.isError) }
							: {}),
						...(event.images !== undefined ? { images: event.images } : {}),
						...(event.details !== undefined ? { details: event.details } : {}),
					},
				},
			};
		}

		case "state":
			// Authoritative streaming flag from the agent, preferred over our own
			// bracket tracking whenever it arrives.
			return { ...timeline, streaming: event.state.isStreaming };

		case "approval.gate":
			// Turning the gate off clears ordinary calls: the server releases them.
			// Forced project actions stay visible until the user decides.
			return {
				...timeline,
				gated: event.enabled,
				rememberedApprovals: event.remembered ?? timeline.rememberedApprovals,
				approvals: event.enabled
					? timeline.approvals
					: timeline.approvals.filter((approval) => approval.toolName === "project_action"),
			};

		case "approval.requested": {
			// Re-announced on subscribe, so guard against showing one twice.
			if (timeline.approvals.some((approval) => approval.approvalId === event.approvalId))
				return timeline;
			return {
				...timeline,
				approvals: [
					...timeline.approvals,
					{
						approvalId: event.approvalId,
						toolName: event.toolName,
						...(event.input !== undefined ? { input: event.input } : {}),
						...(event.preview === undefined ? {} : { preview: event.preview }),
						expiresAt: event.expiresAt,
					},
				],
			};
		}

		case "approval.resolved":
			return {
				...timeline,
				approvals: timeline.approvals.filter(
					(approval) => approval.approvalId !== event.approvalId,
				),
			};

		case "retry.start":
			return {
				...timeline,
				retry: {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
					errorMessage: event.errorMessage,
				},
			};

		case "retry.end":
			return { ...timeline, retry: null };

		case "compaction.start":
			return { ...timeline, compaction: { reason: event.reason } };

		case "compaction.end":
			return { ...timeline, compaction: null };

		case "model.changed": {
			if (timeline.modelChanges.some((change) => change.id === event.change.id)) return timeline;
			return {
				...timeline,
				modelChanges: [...timeline.modelChanges, event.change].sort(
					(a, b) => a.timestamp - b.timestamp,
				),
			};
		}

		case "session.error":
			// Surfaced by the store as a banner; the timeline itself is unchanged.
			return timeline;

		case "extension.notice":
			// An extension talking to the reader, not a message in the conversation. It
			// is never written to the transcript, so folding it in here would put it in
			// a list that the next history load rebuilds without it.
			return timeline;

		case "plan.state":
		case "plan.approval.requested":
		case "plan.approval.settled":
			// A plan is a document beside the conversation, not a message in it. It gets
			// its own place in the store: folding an approval into the timeline would let
			// the thing the agent is blocked on scroll away with the log.
			return timeline;

		case "commands.updated":
		case "action.updated":
		case "action.output":
			// Session-scoped action state is kept beside the timeline.
			return timeline;
	}
	return timeline;
}

/**
 * Rebuild tool activity from a stretch of conversation.
 *
 * Live, a tool call is described by `tool.start` and `tool.end` events, and everything
 * a card shows — its arguments, its output, the structured details a diff or a `hub`
 * snapshot is drawn from — comes from those. History carries no events. It carries the
 * same facts, split across two messages: the assistant's `toolCall` part holds the name
 * and arguments, and the `toolResult` message that follows holds the output and details.
 *
 * Without this, reloading the page threw all of that away. Cards went blank, and every
 * result reappeared underneath as its own block of raw text — so the conversation looked
 * one way while it was happening and another way the moment it was read back.
 *
 * A call the history has no result for does **not** overwrite one already holding an
 * answer. Refetching mid-turn would otherwise reset a finished call to "running".
 */
/**
 * The archived half and the live half of one conversation, joined once.
 *
 * These two halves are numbered in different spaces, which is the whole difficulty.
 * A live message's index is its position in the **context** the agent currently holds,
 * and a compaction resets that to zero: after one, index 0 is the compaction divider.
 * An archived message's index is its position in the **whole branch**, which is where
 * `compacted:N` comes from.
 *
 * Matching the two by index therefore compared numbers that mean different things, and
 * because the archived half is by construction the *oldest* messages, its indexes
 * 0..k always collided with the live half's 0..k. Every archived message was dropped
 * as a duplicate of a message it had nothing to do with, so after a compaction the
 * scrollback above the divider vanished, the one thing compaction is supposed to
 * leave alone.
 *
 * Identity is what was meant all along: the same message written to disk and held in
 * memory shares its role, its timestamp and its words, whatever either half calls its
 * position. Only the text, the pictures and the call ids a message makes or answers are
 * compared, because those read back from disk exactly as they were written, where
 * argument objects and reasoning flags can be normalised on the way. Two messages that match on
 * all of that in one millisecond are the same message for any reader.
 *
 * The live copy is the one kept, because it goes on receiving deltas, tool results and
 * timings, while the archived copy is a snapshot of the file.
 */
export function mergeTranscript(
	compacted: readonly ChatMessage[],
	live: readonly ChatMessage[],
): ChatMessage[] {
	const identity = (message: ChatMessage): string => {
		const body = message.content
			.map((part) => {
				if (part.type === "text") return part.text;
				if (part.type === "toolCall") return `call:${part.id}`;
				// Length and tail, not the whole payload: a megabyte key per picture is waste.
				if (part.type === "image") return `image:${part.data.length}:${part.data.slice(-64)}`;
				return part.type;
			})
			.join("\u0000");
		const tool = message.role === "toolResult" ? message.toolCallId : "";
		/*
		 * Pi stamps a custom message again when it is written, so its copy on disk and the
		 * one held live differ only in the timestamp, and keying on it drew a notice twice.
		 * The server's live-versus-disk check forgives the same difference. Results of jobs,
		 * watches and threads have an id of their own, because two can say the same.
		 */
		const custom = message.role === "custom" ? message : undefined;
		const helperNotice =
			custom?.customType === SUBAGENT_NOTICE_TYPE || custom?.customType === SUBAGENT_CHECKIN_TYPE;
		const resultId = (custom?.details as { watchId?: string } | undefined)?.watchId;
		const when = resultId ?? (helperNotice ? custom.customType : message.timestamp);
		return `${message.role}:${when}:${tool}:${body}`;
	};
	const seen = new Set(live.map(identity));
	return [...compacted.filter((message) => !seen.has(identity(message))), ...live];
}

export function toolsFromHistory(
	existing: Record<string, ToolActivity>,
	messages: ChatMessage[],
): Record<string, ToolActivity> {
	const tools = { ...existing };

	for (const message of messages) {
		if (message.role === "toolResult") {
			/*
			 * A deferred result carries no body. A card that already holds one, from the
			 * live `tool.end` or an earlier load, keeps it: a live card has no `deferred`
			 * flag at all, and testing for `false` blanked every call it had just shown.
			 */
			const held = tools[message.toolCallId];
			if (message.deferred && held?.output !== undefined && held.deferred !== true) continue;
			const output = message.content
				.map((part) => (part.type === "text" ? part.text : ""))
				.join("")
				.trim();
			const images = message.content.filter((part) => part.type === "image");
			tools[message.toolCallId] = {
				...(tools[message.toolCallId] ?? {
					toolCallId: message.toolCallId,
					toolName: message.toolName,
					arguments: {},
				}),
				toolName: message.toolName,
				status: message.isError ? "error" : "ok",
				output: toolOutputText(output, message.isError),
				...(images.length > 0 ? { images } : {}),
				deferred: message.deferred === true,
				...(message.details !== undefined ? { details: message.details } : {}),
			};
			continue;
		}

		if (message.role !== "assistant") continue;
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			// A result already in hand outranks a re-read of the call that produced it.
			if (tools[part.id]?.output !== undefined) continue;
			tools[part.id] = {
				// What a running call has printed is in no history.
				...tools[part.id],
				toolCallId: part.id,
				toolName: part.name,
				arguments: part.arguments,
				...(part.intent ? { intent: part.intent } : {}),
				status: "running",
			};
		}
	}

	return tools;
}

/** Put one loaded persisted result into the tool card that requested it. */
export function applyLoadedToolResult(
	timeline: Timeline,
	message: Extract<ChatMessage, { role: "toolResult" }>,
): Timeline {
	const output = message.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("")
		.trim();
	const images = message.content.filter((part) => part.type === "image");
	const current = timeline.tools[message.toolCallId] ?? {
		toolCallId: message.toolCallId,
		toolName: message.toolName,
		arguments: {},
		status: message.isError ? ("error" as const) : ("ok" as const),
	};
	return {
		...timeline,
		tools: {
			...timeline.tools,
			[message.toolCallId]: {
				...current,
				toolName: message.toolName,
				status: message.isError ? "error" : "ok",
				output: toolOutputText(output, message.isError),
				...(images.length > 0 ? { images } : {}),
				deferred: false,
				...(message.details !== undefined ? { details: message.details } : {}),
			},
		},
	};
}

/** Replace or merge a fetched history page into a timeline. */
export function applyHistory(
	timeline: Timeline,
	messages: ChatMessage[],
	modelChanges: ModelChange[] = [],
	options: { replaceMessages?: boolean } = {},
): Timeline {
	const replaceMessages = options.replaceMessages === true;
	let next: Timeline = replaceMessages
		? {
				...timeline,
				order: [],
				byId: {},
				/*
				 * Tool detail is kept across a replace, live or not. A page carries the
				 * messages, and `toolsFromHistory` rebuilds from those, but a call whose
				 * arguments are no longer in the page rebuilds as a pill with no name on
				 * it. Re-reading an unchanged transcript then blanks tool cards that were
				 * already right, and they come back only when something else restores
				 * them. The page overwrites what it does carry, so nothing goes stale.
				 */
				tools: timeline.tools,
				desynced: false,
			}
		: { ...timeline, desynced: false };
	for (const message of messages) next = upsert(next, message);
	const seen = new Set(next.modelChanges.map((change) => change.id));
	const merged = [
		...next.modelChanges,
		...modelChanges.filter((change) => !seen.has(change.id)),
	].sort((a, b) => a.timestamp - b.timestamp);
	return { ...next, tools: toolsFromHistory(next.tools, messages), modelChanges: merged };
}

/** A server event retained for a race-safe history commit. */
export type SessionEventLogEntry = {
	revision: string;
	sequence: number;
	snapshot: boolean;
	ordinal: number;
	event: SessionEvent;
};

/**
 * The message a live event writes to, when it names one.
 *
 * This is how the events that build the message being written right now are told apart
 * from the ones whose message is already saved on disk.
 */
function writesTo(event: SessionEvent): MessageId | undefined {
	switch (event.type) {
		case "message.start":
		case "message.end":
		case "message.snapshot":
			return event.message.id;
		case "part.start":
		case "part.toolcall":
		case "part.delta":
		case "part.end":
			return event.messageId;
		default:
			return undefined;
	}
}

/**
 * Replay events that the authoritative page cannot contain.
 *
 * Two boundaries, because the page is authoritative for two different things over two
 * different spans.
 *
 * - **Events that write to a message** replay above `pageSequence`, the position the
 *   page content actually reflects. Below it the page already carries their effect, and
 *   `part.delta` appends — replaying one whose text the page holds prints it twice.
 * - **Events that name no message** replay above `requestSequence`, the position when
 *   the read was asked for. These are the streaming flag, tool cards, approvals, retries
 *   and model changes; a page carries none of them, so anchoring them to `pageSequence`
 *   would silently drop every one that arrived while the read was in flight. Every one
 *   is a write by key or by id, so applying it again lands on the same value — which is
 *   why the earlier, safer boundary costs nothing.
 *
 * `requestSequence` is never above `pageSequence`. Under-estimating it is harmless for
 * the same reason: those events are idempotent and are replayed in order.
 *
 * Bootstrap snapshots consume no sequence, so their local arrival order is used.
 */
export function replayEventsAfter(
	timeline: Timeline,
	log: readonly SessionEventLogEntry[],
	baselineOrdinal: number,
	revision: string,
	pageSequence: number,
	requestSequence: number,
): Timeline {
	let next = timeline;
	for (const entry of log) {
		if (entry.revision !== revision) continue;
		if (entry.snapshot) {
			if (entry.ordinal > baselineOrdinal) next = applySessionEvent(next, entry.event);
			continue;
		}
		const boundary = writesTo(entry.event) === undefined ? requestSequence : pageSequence;
		if (entry.sequence > boundary) next = applySessionEvent(next, entry.event);
	}
	return next;
}
