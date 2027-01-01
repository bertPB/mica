/**
 * Server -> client events.
 *
 * Streaming design: increments travel as `part.delta`, and the authoritative full
 * message arrives once as `message.end`. omp's own `message_update` carries a
 * complete partial snapshot on every single delta, which would be wasteful to
 * relay verbatim.
 *
 * The cost of that choice is that a client joining mid-turn has missed the
 * increments, which is exactly what `message.snapshot` exists for — the server
 * sends one on subscribe when a turn is already in flight. Without it, a
 * late-joining client would render an empty assistant bubble until the turn ended.
 *
 * Chunk boundaries carry no meaning. They are a provider artefact: the same reply
 * arrived as 7 deltas from one model and 2 from another in early tests.
 * Never key UI off them.
 */
import { z } from "zod";
import { ActionRunSchema } from "./actions.ts";
import { ArtifactDetailsSchema, ArtifactIdSchema } from "./artifacts.ts";
import { AskSettlementSchema, PendingAskSchema } from "./ask.ts";
import {
	ServerAuthErrorFrameSchema,
	ServerAuthenticatedFrameSchema,
	ServerHelloFrameSchema,
	ServerPairedFrameSchema,
} from "./auth.ts";
import { BrowserEventSchema } from "./browser.ts";
import { ContentPartSchema, DeltaChannelSchema, ImagePartSchema } from "./content.ts";
import { ProtocolErrorSchema } from "./errors.ts";
import {
	GitHubLoginSchema,
	GitHubRefSchema,
	GitHubWatchSchema,
	ServerUpdateSchema,
} from "./github.ts";
import { McpLogEntrySchema, McpStatusSchema } from "./mcp.ts";
import { ChatMessageSchema, LiveMessageIdSchema } from "./messages.ts";
import {
	PcAccessChangedEventSchema,
	PcGrantRequestFrameSchema,
	PcGrantRevokeFrameSchema,
	PcHostsChangedEventSchema,
	PcRunCancelFrameSchema,
	PcRunRequestFrameSchema,
} from "./pc.ts";
import { PendingPlanApprovalSchema, PlanApprovalResultSchema, PlanStateSchema } from "./plan.ts";
import { ProjectChangedSchema, ProjectRemovedSchema } from "./projects.ts";
import { RequestUsageRecordSchema } from "./request-usage.ts";
import { ServiceDefinitionSchema, ServiceInfoSchema } from "./services.ts";
import {
	AttachmentStateSchema,
	ModelChangeSchema,
	SessionFolderSchema,
	SessionStateSchema,
	SessionSummarySchema,
} from "./sessions.ts";
import { SlashCommandSchema } from "./slash.ts";
import { TerminalEventSchema } from "./terminal.ts";

const AgentStartSchema = z.object({ type: z.literal("agent.start") });
const AgentEndSchema = z.object({ type: z.literal("agent.end") });
const ChildExecutionSchema = z.object({
	type: z.literal("execution.child"),
	agentId: z.string().min(1),
	rootSessionId: z.string().min(1),
	cwd: z.string().min(1),
	active: z.boolean(),
	allowedTools: z.array(z.string()).nullable(),
	deniedTools: z.array(z.string()),
});
const TurnStartSchema = z.object({ type: z.literal("turn.start") });
const TurnEndSchema = z.object({ type: z.literal("turn.end") });
/**
 * A finished turn's record is on disk and can be read back.
 *
 * Separate from `turn.end`, which comes from the agent itself. The record is written a
 * moment later, once the agent has been asked what the turn spent, so anything that
 * reads records when a turn ends reads them before they exist. That is what left a
 * fresh session's only turn with no way to undo it.
 */
const TurnRecordedSchema = z.object({ type: z.literal("turn.recorded") });
const FileStatusChangeSchema = z.object({
	path: z.string().min(1),
	status: z.enum(["written", "deleted"]),
});

/**
 * Current file status for this session.
 *
 * `changes` upserts paths and `cleared` removes them. The server keeps written paths
 * for the life of the in-process session; deleted paths are cleared when the turn
 * settles so a transient deletion marker does not survive into a later turn.
 */
const FileStatusSchema = z.object({
	type: z.literal("files.status"),
	changes: z.array(FileStatusChangeSchema),
	cleared: z.array(z.string().min(1)),
});
export type FileStatusChange = z.infer<typeof FileStatusChangeSchema>;

/**
 * A message began.
 *
 * For **assistant** messages `content` is always empty, and the body is rebuilt
 * from the deltas that follow. This is load-bearing: omp only emits its own
 * `message_start` once it already holds the first chunk, so passing that content
 * through *and* the matching `text_delta` would make clients render the first
 * chunk twice ("FF" for "F"). The server strips it; clients must not compensate.
 *
 * User and toolResult messages do not stream and arrive complete.
 */
const MessageStartSchema = z.object({
	type: z.literal("message.start"),
	message: ChatMessageSchema,
});

/** The completed, authoritative message. Supersedes any deltas for the same id. */
const MessageEndSchema = z.object({
	type: z.literal("message.end"),
	message: ChatMessageSchema,
});

/** Current partial state of an in-flight message, for clients that joined late. */
const MessageSnapshotSchema = z.object({
	type: z.literal("message.snapshot"),
	message: ChatMessageSchema,
});

const PartDeltaSchema = z.object({
	type: z.literal("part.delta"),
	messageId: LiveMessageIdSchema,
	/** Index into the message's `content` array. Stable within a message. */
	contentIndex: z.int().nonnegative(),
	channel: DeltaChannelSchema,
	delta: z.string(),
	/**
	 * Where this fragment starts within the part, in characters.
	 *
	 * What makes a delta safe to apply twice. Everything else a client replays is a
	 * write by key or by id, so a repeat lands on the same value; a delta appends, so
	 * without this it is the one event whose repetition corrupts the transcript — and
	 * a client cannot tell a repeat from a continuation by looking at the text.
	 *
	 * Optional only for the moment: omp attaches its accumulated partial to every
	 * update, so the server has always had this and merely threw it away.
	 */
	offset: z.int().nonnegative().optional(),
});

/** A content part opened or closed. Lets clients build parts without guessing. */
const PartStartSchema = z.object({
	type: z.literal("part.start"),
	messageId: LiveMessageIdSchema,
	contentIndex: z.int().nonnegative(),
	channel: DeltaChannelSchema,
});

/**
 * What is known about a tool call while the model is still writing it.
 *
 * A provider names a call before it streams the arguments, so this carries the name
 * as soon as one exists and whatever the arguments have parsed to so far. Without it a
 * client holds an id and nothing else until the call closes, and on a long argument
 * list that is the whole wait: the row can only say "tool call" for minutes at a time.
 *
 * Sent when the name or the set of argument keys changes, not on every fragment. The
 * authoritative part still arrives in `part.end`.
 */
const PartToolCallSchema = z.object({
	type: z.literal("part.toolcall"),
	messageId: LiveMessageIdSchema,
	contentIndex: z.int().nonnegative(),
	/** Empty while the provider has not named the call yet. */
	name: z.string(),
	/**
	 * As much of the arguments as have parsed.
	 *
	 * Absent once they outgrow what is worth resending. Whatever arrived before that
	 * still stands, so a target read early stays on screen.
	 */
	arguments: z.record(z.string(), z.unknown()).optional(),
});

const PartEndSchema = z.object({
	type: z.literal("part.end"),
	messageId: LiveMessageIdSchema,
	contentIndex: z.int().nonnegative(),
	channel: DeltaChannelSchema,
	/** The finished part, now fully parsed. */
	part: ContentPartSchema,
});

const ToolStartSchema = z.object({
	type: z.literal("tool.start"),
	toolCallId: z.string(),
	toolName: z.string(),
	arguments: z.record(z.string(), z.unknown()),
	intent: z.string().optional(),
});

const ToolUpdateSchema = z.object({
	type: z.literal("tool.update"),
	toolCallId: z.string(),
	toolName: z.string(),
	/** Tool-defined progress payload. Opaque here; renderers interpret it. */
	partialResult: z.unknown(),
});

/**
 * A tool call finished.
 *
 * `output` is the tool's text content flattened for display; `details` is its
 * structured payload passed through verbatim (for `edit` and `write` that includes
 * a unified diff). Split rather than forwarding omp's whole result object, so a
 * renderer does not have to know how omp nests content blocks.
 *
 * `images` carries the parts that are not text. A tool is allowed to answer with a
 * picture — an MCP screenshot is the ordinary case — and flattening a result to a
 * string used to drop those silently, so the card showed an empty answer while the
 * model had been given an image.
 */
const ToolEndSchema = z.object({
	type: z.literal("tool.end"),
	toolCallId: z.string(),
	toolName: z.string(),
	isError: z.boolean(),
	output: z.string().optional(),
	images: z.array(ImagePartSchema).optional(),
	details: z.unknown().optional(),
});

/** Pushed whenever live agent state changes (model, thinking, streaming, ...). */
const StateSchema = z.object({
	type: z.literal("state"),
	state: SessionStateSchema,
});
/** A model or effort change, whether selected by the user or an automatic fallback. */
const ModelChangedSchema = z.object({
	type: z.literal("model.changed"),
	change: ModelChangeSchema,
});

/**
 * A session-scoped failure. Does not imply the session is gone — check
 * `attachment` events for that. One session erroring must never disturb another.
 */
const SessionErrorSchema = z.object({
	type: z.literal("session.error"),
	error: ProtocolErrorSchema,
});

/**
 * Something an extension asked the client to show.
 *
 * Extensions report through `ExtensionUIContext.notify`, which in a terminal draws a
 * line and here becomes this. It is not part of the conversation: nothing about it
 * reaches the transcript and a reload will not bring it back, which is why it belongs
 * beside the timeline rather than in it.
 *
 * Worth carrying because without it these commands are silent. An extension checks
 * `hasUI` before reporting anything, so a client that binds no UI context gets a
 * command that runs, finds what it was asked to find, and says nothing. The whole MCP
 * adapter is written that way: fifteen `notify` calls, each behind a `hasUI` guard.
 *
 * Distinct from `session.notice`, which is a global event about a session reaching a
 * point worth a browser notification. This one is text an extension wrote.
 */
const ExtensionNoticeSchema = z.object({
	type: z.literal("extension.notice"),
	level: z.enum(["info", "warning", "error"]),
	message: z.string(),
});

/**
 * What the MCP adapter knows about this session's servers.
 *
 * Pushed whenever a server's situation changes, and sent on subscribe as well, so a
 * client never has to ask. The adapter publishes this for its own panel; carrying it
 * is what lets a settings screen show the same thing without a terminal.
 */
const McpStatusEventSchema = z.object({
	type: z.literal("mcp.status"),
	status: McpStatusSchema,
});

/** The server's whole MCP log for this session, newest last, sent whole on each change. */
const McpLogEventSchema = z.object({
	type: z.literal("mcp.log"),
	entries: z.array(McpLogEntrySchema),
});

/**
 * A tool call is waiting on a decision.
 *
 * Only emitted while the session's approval gate is on. omp resolves approvals from
 * config policy rather than an interactive round-trip, so this comes from the bridge
 * extension's `tool_call` hook — which fires before omp's own gate and can block.
 */
const ApprovalRequestedSchema = z.object({
	type: z.literal("approval.requested"),
	approvalId: z.string(),
	toolName: z.string(),
	/** Tool arguments, passed through for the UI to summarize per tool. */
	input: z.unknown().optional(),
	preview: z
		.object({
			status: z.enum(["available", "truncated", "unavailable"]),
			diff: z.string().optional(),
			reason: z.string().optional(),
		})
		.optional(),
	/** When the decision times out and the call is denied. */
	expiresAt: z.number(),
});

/** A pending approval is no longer pending, however that happened. */
const ApprovalResolvedSchema = z.object({
	type: z.literal("approval.resolved"),
	approvalId: z.string(),
	allowed: z.boolean(),
	/**
	 * Why. Always set when denied — "timed out" and "you denied it" are very
	 * different things to read after the fact.
	 */
	reason: z.string().optional(),
});

/** Whether this session gates tool calls. Off means omp's own config decides. */
const ApprovalGateSchema = z.object({
	type: z.literal("approval.gate"),
	enabled: z.boolean(),
	/**
	 * How many exact calls this session may now run without asking.
	 *
	 * Sent so the gate can be trusted. A call that was approved earlier runs silently
	 * the next time, and a gate that quietly lets things through with no way to see or
	 * undo it is worse than no gate — this is the count, and `forgetApprovals` is the
	 * way back.
	 */
	remembered: z.number().nonnegative().optional(),
});

/**
 * omp is retrying after a provider error.
 *
 * Not available over RPC — omp exposes retries only as extension hooks, so without
 * the bridge a two-minute retry looks identical to a slow model.
 */
const RetryStartSchema = z.object({
	type: z.literal("retry.start"),
	attempt: z.int().positive(),
	maxAttempts: z.int().positive(),
	delayMs: z.number().nonnegative(),
	errorMessage: z.string(),
});

const RetryEndSchema = z.object({
	type: z.literal("retry.end"),
	success: z.boolean(),
	attempt: z.int().nonnegative(),
	finalError: z.string().optional(),
});

/**
 * Compaction reasons, as base Pi names them, plus our own `idle` trigger.
 */
const CompactionReasonSchema = z.enum(["manual", "threshold", "overflow", "idle"]);
export type CompactionReason = z.infer<typeof CompactionReasonSchema>;

/**
 * Compaction started.
 *
 * Separate from the `isCompacting` flag on session state, which says only that the
 * session is busy. A reader wants to know *why* the conversation is about to be
 * rewritten: a compaction they asked for reads very differently from one the context
 * window forced.
 */
const CompactionStartSchema = z.object({
	type: z.literal("compaction.start"),
	reason: CompactionReasonSchema,
});

/**
 * Compaction finished, however it finished.
 *
 * Arrives after the `transcript.reset` that a successful compaction emits, so it
 * lands on the rebuilt timeline rather than one about to be thrown away.
 *
 * `aborted` is a cancellation and not a fault: it carries no message and deserves no
 * notice. `errorMessage` is the failure a person should be told about, which until
 * now was silent.
 */
const CompactionEndSchema = z.object({
	type: z.literal("compaction.end"),
	reason: CompactionReasonSchema,
	aborted: z.boolean(),
	errorMessage: z.string().optional(),
	/** Which method produced the summary, when a mica method claimed it. */
	method: z.string().optional(),
});

/**
 * Whether a compaction's error only means there was nothing to do.
 *
 * Base Pi reports a session too short to compact, or one it just compacted, as a
 * thrown error, the same way it reports a summary that really failed. Pressing
 * compact early is routine, and a red failure for it reads as something broken.
 */
export function isNothingToCompact(errorMessage: string): boolean {
	return /^(nothing to compact|already compacted)/i.test(errorMessage);
}

/**
 * The session's slash commands changed.
 *
 * omp pushes this whenever the set shifts — `/reload-plugins`, `/move`, a skill
 * toggled in settings — so a palette does not go stale mid-session. Sent on
 * subscribe too, so a client never has to ask.
 */
const CommandsUpdatedSchema = z.object({
	type: z.literal("commands.updated"),
	commands: z.array(SlashCommandSchema),
});

/**
 * The agent has asked a question and stopped.
 *
 * Carries the whole batch, so a client draws it without fetching anything. Replayed to a
 * socket that subscribes while a question is still waiting, the same way a pending tool
 * approval is, because a reconnect would otherwise leave the session held open with no
 * card and no way to answer.
 */
const AskRequestedSchema = z.object({
	type: z.literal("ask.requested"),
	ask: PendingAskSchema,
});

/**
 * A question is no longer waiting, however that happened.
 *
 * Sent to every watcher, not only the one that answered. A second device showing the
 * same card learns here that somebody else got there first.
 */
const AskSettledSchema = z.object({
	type: z.literal("ask.settled"),
	settlement: AskSettlementSchema,
});

const AskSnapshotSchema = z.object({
	type: z.literal("ask.snapshot"),
	asks: z.array(PendingAskSchema),
});

/**
 * The session's plan changed.
 *
 * Session-scoped, and pushed rather than polled. The same shape is carried on the
 * session state, so a client that reconnects mid-plan recovers by asking instead of
 * having kept this.
 */
const PlanStateChangedSchema = z.object({
	type: z.literal("plan.state"),
	state: PlanStateSchema,
});

/**
 * A draft was published or replaced with a fresh revision ID.
 * Carries the full text, omitted from frequent state pushes.
 */
const PlanApprovalRequestedSchema = z.object({
	type: z.literal("plan.approval.requested"),
	approval: PendingPlanApprovalSchema,
});

/** A draft decision was recorded. Refinement retains the current draft. */
const PlanApprovalSettledSchema = z.object({
	type: z.literal("plan.approval.settled"),
	result: PlanApprovalResultSchema,
});

const TranscriptResetSchema = z.object({
	type: z.literal("transcript.reset"),
	reason: z.enum(["compact", "branch", "session-switch"]),
});

/** Project definitions changed; the session's canonical cwd identifies the project. */
const ServiceDefinitionsChangedSchema = z.object({
	type: z.literal("service.definitions"),
	definitions: z.array(ServiceDefinitionSchema),
});

/** Legacy action frames are accepted only for old transcripts during migration. */
const ActionUpdatedSchema = z.object({
	type: z.literal("action.updated"),
	run: ActionRunSchema,
});
const ActionOutputSchema = z.object({
	type: z.literal("action.output"),
	runId: z.uuid(),
	delta: z.string(),
	outputBytes: z.number().int().nonnegative(),
	truncated: z.boolean(),
});

export const SessionEventSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("usage.request"), record: RequestUsageRecordSchema }),
	z.object({
		type: z.literal("admission.state"),
		entries: SessionStateSchema.shape.admission.unwrap(),
		limits: SessionStateSchema.shape.admissionLimits.unwrap(),
	}),
	AgentStartSchema,
	ChildExecutionSchema,
	AgentEndSchema,
	TurnStartSchema,
	TurnEndSchema,
	TurnRecordedSchema,
	MessageStartSchema,
	MessageEndSchema,
	MessageSnapshotSchema,
	PartStartSchema,
	PartToolCallSchema,
	PartDeltaSchema,
	PartEndSchema,
	ToolStartSchema,
	ToolUpdateSchema,
	ToolEndSchema,
	z.object({ type: z.literal("artifact.updated"), details: ArtifactDetailsSchema }),
	FileStatusSchema,
	StateSchema,
	ModelChangedSchema,
	SessionErrorSchema,
	ExtensionNoticeSchema,
	McpStatusEventSchema,
	McpLogEventSchema,
	ApprovalRequestedSchema,
	ApprovalResolvedSchema,
	ApprovalGateSchema,
	ServiceDefinitionsChangedSchema,
	ActionUpdatedSchema,
	ActionOutputSchema,
	RetryStartSchema,
	RetryEndSchema,
	CompactionStartSchema,
	CompactionEndSchema,
	CommandsUpdatedSchema,
	AskRequestedSchema,
	AskSettledSchema,
	AskSnapshotSchema,
	PlanStateChangedSchema,
	PlanApprovalRequestedSchema,
	PlanApprovalSettledSchema,
	TranscriptResetSchema,
]);
export type SessionEvent = z.infer<typeof SessionEventSchema>;

/**
 * Attachment changed. `reason` is required for `evicted` and `failed` so the UI
 * can say why a session went quiet instead of silently showing it as idle.
 */
const AttachmentChangedSchema = z.object({
	type: z.literal("session.attachment"),
	sessionId: z.string(),
	attachment: AttachmentStateSchema,
	reason: z.string().optional(),
});

/** A session appeared or its summary changed on disk. Drives the sidebar. */
const SessionUpsertSchema = z.object({
	type: z.literal("session.upsert"),
	session: SessionSummarySchema,
});

const SessionRemovedSchema = z.object({
	type: z.literal("session.removed"),
	sessionId: z.string(),
});

/** A session was archived or restored for every paired device. */
const SessionArchiveChangedSchema = z.object({
	type: z.literal("session.archive.changed"),
	sessionId: z.string(),
	archived: z.boolean(),
});

const SessionFoldersChangedSchema = z.object({
	type: z.literal("session.folders.changed"),
	folders: z.array(SessionFolderSchema),
});

/**
 * A session started or stopped working.
 *
 * Global rather than session-scoped on purpose: the point is to show activity for
 * sessions a client is **not** looking at, and session events only reach subscribers.
 *
 * Only reports on sessions that hold an omp child. That covers every chat being worked
 * in — the supervisor never evicts one mid-turn — but not a session driven from outside
 * mica, which has no child here to observe. omp is one process per session, so
 * there is no cheap way to watch them all; this is a real difference from a host whose
 * agent runs as a server.
 *
 * Emitted only when the answer changes, never per delta, or a single turn would put
 * thousands of frames on the global channel.
 */
const SessionActivitySchema = z.object({
	type: z.literal("session.activity"),
	sessionId: z.string(),
	streaming: z.boolean(),
});

/** A paired device opened a session and cleared its unseen turn result. */
const SessionViewedSchema = z.object({
	type: z.literal("session.viewed"),
	sessionId: z.string(),
});

/**
 * Something happened in a session that a person may want to be told about.
 *
 * Global rather than session-scoped, for the same reason `session.activity` is: a
 * session event reaches only its subscribers, and a client subscribes to the one
 * session it has open. The whole point of this event is the session nobody is reading.
 *
 * The server sends the same notice whatever any client is doing. It cannot know which
 * window has focus or which chat is on screen, so the client decides what to do with a
 * notice, including throwing it away.
 *
 * Carries no session name. Every client already holds each session's title in the list
 * that draws its sidebar, and a second copy here would go stale.
 *
 * Carries no time. These are live only. There is no replay and no backlog, so a notice
 * is always about the moment it arrives.
 *
 * Covers only sessions that hold an omp child, exactly as `session.activity` does.
 */
const SessionNoticeSchema = z.object({
	type: z.literal("session.notice"),
	sessionId: z.string(),
	/**
	 * `turn.finished` means the agent stopped working and nothing went wrong.
	 * `turn.failed` means it stopped because something went wrong.
	 * `decision.waiting` means the agent has stopped and cannot go on until you answer.
	 * `question.asked` means the agent has asked you something and is waiting.
	 */
	kind: z.enum(["turn.finished", "turn.failed", "decision.waiting", "question.asked"]),
	/** The error, the tool being asked about, or the title of the plan. */
	detail: z.string().optional(),
});
export type SessionNotice = z.infer<typeof SessionNoticeSchema>;

/**
 * omp has created the exact execution session for a plan-only approval, but its
 * synthetic execution turn is still running.
 */
const PlanExecutionStartedSchema = z.object({
	type: z.literal("plan.execution.started"),
	planningSessionId: z.string(),
	approvalId: z.string(),
	executionSessionId: z.string(),
	executionSessionPath: z.string(),
	planFilePath: z.string(),
});

/**
 * A context-aware model catalog gained the result of its background refresh.
 *
 * An empty list invalidates only the new-session catalog, which has no session ID.
 */
const ModelsUpdatedSchema = z.object({
	type: z.literal("models.updated"),
	sessionIds: z.array(z.string()),
});

/**
 * A service snapshot changed. This is global, not session-scoped, because the
 * service list is a paired-device workspace view and every client may be watching it.
 */
const ServiceUpdatedSchema = z.object({
	type: z.literal("service.updated"),
	service: ServiceInfoSchema,
});

/** The user deleted an artifact. `ownerId` is its project, or its session outside one. */
const ArtifactRemovedSchema = z.object({
	type: z.literal("artifact.removed"),
	ownerId: z.string(),
	artifactId: ArtifactIdSchema,
});

export const GlobalEventSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("github.session.changed"),
		sessionId: z.string(),
		links: z.array(GitHubRefSchema).optional(),
		watches: z.array(GitHubWatchSchema).optional(),
	}),
	z.object({ type: z.literal("github.login.changed"), login: GitHubLoginSchema }),
	z.object({ type: z.literal("server.update.changed"), update: ServerUpdateSchema }),
	AttachmentChangedSchema,
	SessionUpsertSchema,
	SessionRemovedSchema,
	SessionArchiveChangedSchema,
	SessionFoldersChangedSchema,
	SessionActivitySchema,
	SessionViewedSchema,
	SessionNoticeSchema,
	PlanExecutionStartedSchema,
	ModelsUpdatedSchema,
	ServiceUpdatedSchema,
	PcHostsChangedEventSchema,
	PcAccessChangedEventSchema,
	ProjectChangedSchema,
	ProjectRemovedSchema,
	ArtifactRemovedSchema,
]);
export type GlobalEvent = z.infer<typeof GlobalEventSchema>;

/**
 * Synchronizes a socket's session identity and retained event cursor before any
 * session snapshot or live event is delivered.
 */
export const SessionSyncFrameSchema = z.object({
	kind: z.literal("session-sync"),
	sessionId: z.string(),
	revision: z.string().min(1),
	sequence: z.int().nonnegative(),
	replayFromSequence: z.int().nonnegative(),
	resetRequired: z.boolean(),
});
export type SessionSyncFrame = z.infer<typeof SessionSyncFrameSchema>;

/**
 * What actually goes down the socket.
 *
 * `sessionId` is present exactly when the payload is a `SessionEvent`, so a client
 * can route without inspecting the event body.
 *
 * Success and failure are separate `kind`s rather than one `result` kind with a
 * `ok` boolean. That keeps the union fully discriminated on a single field — the
 * earlier shape had two options sharing `kind: "result"`, which is not a valid
 * discriminated union and which zod rejects outright.
 */
export const ServerFrameSchema = z.discriminatedUnion("kind", [
	ServerHelloFrameSchema,
	ServerAuthenticatedFrameSchema,
	ServerPairedFrameSchema,
	ServerAuthErrorFrameSchema,
	SessionSyncFrameSchema,
	z.object({
		kind: z.literal("session-event"),
		sessionId: z.string(),
		revision: z.string().min(1),
		sequence: z.int().nonnegative(),
		snapshot: z.boolean().optional(),
		event: SessionEventSchema,
	}),
	z.object({
		kind: z.literal("global-event"),
		event: GlobalEventSchema,
	}),
	z.object({
		kind: z.literal("terminal-event"),
		terminalId: z.uuid(),
		event: TerminalEventSchema,
	}),
	z.object({
		kind: z.literal("browser-event"),
		tabId: z.uuid(),
		event: BrowserEventSchema,
	}),
	PcGrantRequestFrameSchema,
	PcGrantRevokeFrameSchema,
	PcRunRequestFrameSchema,
	PcRunCancelFrameSchema,
	z.object({
		kind: z.literal("result"),
		/** Echoes the client's request id. */
		id: z.string(),
		data: z.unknown(),
	}),
	z.object({
		kind: z.literal("error"),
		id: z.string(),
		error: ProtocolErrorSchema,
	}),
]);
export type ServerFrame = z.infer<typeof ServerFrameSchema>;
