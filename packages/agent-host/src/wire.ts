/**
 * The contract between the mica server and an agent host.
 *
 * One host process owns every live session for one project directory. The
 * server connects to it over a unix socket and speaks the frames below. The
 * host outlives the server, so a server restart or upgrade reattaches to warm
 * sessions instead of cooling them.
 *
 * Two rules shape everything here.
 *
 * The host emits protocol events. A frame carrying a `SessionEvent` is already
 * in the shape the browser receives, so the server forwards it rather than
 * translating it. That is why this package depends on `@mica/protocol`.
 *
 * The host owns live writes. Every mutation of a session's transcript goes
 * through a command below. The server still reads transcripts straight from
 * disk for listing, history, and paging, because reads need no coordination,
 * and it may write a session nobody has open. Base Pi appends with no file
 * lock, so two writers would interleave a partial line.
 */

import type {
	ChatMessage,
	GitHubWatch,
	ImagePart,
	ModelInfo,
	ModelRole,
	QueuedMessage,
	RemoveQueuedResult,
	SessionEvent,
	SessionExperience,
	SessionState,
	SessionStats,
	SlashCommand,
	ThinkingLevel,
	WorkflowRecoveryPreview,
	WorkflowRun,
} from "@mica/protocol";
import type { PcContext } from "./chat.ts";
import type { ProjectContext } from "./project.ts";

/** Bumped when a change would break a server or host built against an older shape. */
export const HOST_PROTOCOL_VERSION = 21;

/**
 * Framing.
 *
 * One JSON object per line, LF only. A record never contains a raw newline,
 * because `JSON.stringify` escapes them, so a reader splits on LF and parses
 * each line. Readers must not use a line reader that also splits on U+2028 or
 * U+2029: both are legal inside a JSON string, and omp's own RPC mode
 * documents that trap.
 */
export const FRAME_DELIMITER = "\n";

/** Refuse a frame beyond this, so one bad writer cannot exhaust the reader. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/* ------------------------------------------------------------------ *
 * Session addressing
 * ------------------------------------------------------------------ */

/**
 * A host holds many sessions, so every command names one, except the few that
 * are about the host itself. `sessionKey` is the server's own handle, not Pi's
 * session id, because the server assigns it before a session exists on disk.
 */
export type SessionKey = string;

export type GitHubWatchDeliveryState = "deferred" | "started" | "settled";

/* ------------------------------------------------------------------ *
 * Commands: server to host
 * ------------------------------------------------------------------ */

/** Attach to a session that already exists on disk, or open a fresh one. */
export type OpenSessionCommand = {
	type: "session.open";
	sessionKey: SessionKey;
	/** Transcript to resume. Omitted for a new session. */
	sessionPath?: string;
	/** Restore the saved branch before starting session extensions. */
	initialLeafId?: string | null;
	/** Parent transcript, when the new session is a fork of one. */
	parentSessionPath?: string;
	cwd: string;
	experience?: SessionExperience;
	/** The paired Windows PC this session's tools run on. Code sessions only. */
	pc?: PcContext;
	/** The project this session belongs to. */
	project?: ProjectContext;
	/**
	 * Whether the folder's own extensions, MCP servers, skills and settings load. The
	 * server decides this from what a person answered; without it they do not.
	 */
	projectTrusted?: boolean;
	/** Names every tool that stays active, including host tools. */
	tools?: string[];
	excludeTools?: string[];
	model?: { provider: string; modelId: string };
	thinkingLevel?: ThinkingLevel;
	modelRoles?: ModelRole[];
	/** Host tools this session exposes, by name. Their calls arrive as `tool.call`. */
	hostTools?: HostToolSpec[];
	/** Gate every tool call through `approval.request`. */
	approvalGate?: boolean;
	/** Refuse tools that write. Independent of planning intent. */
	readOnly?: boolean;
	planning?: boolean;
};

/**
 * A tool the server implements and the host advertises to the model.
 *
 * `ask_user`, `propose_plan`, and anything else the server answers. The host
 * registers a tool of this name, and when the model calls it the host sends
 * `tool.call` and waits for `tool.result`. There is no timeout: a person is
 * answering, and gate G3 proved a 120 second wait completes cleanly.
 */
export type HostToolSpec = {
	name: string;
	label?: string;
	description: string;
	/**
	 * One line about this tool for the system prompt.
	 *
	 * Base Pi collects these from every registered tool and puts them where the
	 * model reads them before it picks anything. A description is read once the
	 * model is already looking at a tool; a snippet is how it learns which tool to
	 * look at. Without one, a model asked what is in a directory reaches for
	 * `bash ls` out of habit and never opens `read` at all.
	 */
	promptSnippet?: string;
	/**
	 * Bullets for the system prompt's Guidelines section.
	 *
	 * A snippet only names a tool; a guideline is read as a rule, which is what it
	 * takes to outweigh a habit like `cat` and `sed -n` in bash.
	 */
	promptGuidelines?: string[];
	/**
	 * Run this tool's batch one call at a time. Pi runs a message's tool calls in
	 * parallel, so a screenshot sent beside the `browser_run` that navigates captured
	 * the page before the navigation.
	 */
	sequential?: boolean;
	/** JSON Schema for the parameters. TypeBox output is a JSON Schema. */
	parameters: unknown;
};

export type SessionCommand =
	| OpenSessionCommand
	| { type: "session.close"; sessionKey: SessionKey }
	| { type: "session.reloadTools"; sessionKey: SessionKey; projectTrusted?: boolean }
	| { type: "session.notice"; sessionKey: SessionKey; text: string }
	| {
			type: "session.resumeInterrupted";
			sessionKey: SessionKey;
			turnNote?: string;
			helperNote?: string;
			/** Whether what waits in the queue goes on too, or stays until a person writes again. */
			continueQueue?: boolean;
			/** The agent host died, instead of the server restarting. */
			crashed?: boolean;
	  }
	| {
			type: "session.deliverGitHubWatch";
			sessionKey: SessionKey;
			watch: GitHubWatch;
			probe?: boolean;
	  }
	| {
			type: "session.prompt";
			sessionKey: SessionKey;
			text: string;
			images?: ImagePart[];
			modelRoles?: ModelRole[];
	  }
	| { type: "session.continue"; sessionKey: SessionKey }
	| ({ type: "session.steer"; sessionKey: SessionKey } & QueueCommand)
	| ({ type: "session.followUp"; sessionKey: SessionKey } & QueueCommand)
	/**
	 * Ends the running turn and starts nothing, unless `continueQueue` says a person pressed
	 * Stop. Then the agent goes on with what they have queued, until a second Stop.
	 */
	| { type: "session.abort"; sessionKey: SessionKey; continueQueue?: boolean }
	| { type: "session.removeQueued"; sessionKey: SessionKey; messageId: string }
	| { type: "session.stopWorkflow"; sessionKey: SessionKey; workflowId: string }
	| { type: "session.previewWorkflowRecovery"; sessionKey: SessionKey; runId: string }
	| {
			type: "session.resumeWorkflow";
			sessionKey: SessionKey;
			runId: string;
			mode: "continue" | "discard";
	  }
	| {
			type: "session.stopWorkflowWorker";
			sessionKey: SessionKey;
			workflowId: string;
			workerIndex: number;
	  }
	| { type: "session.state"; sessionKey: SessionKey }
	| { type: "session.stats"; sessionKey: SessionKey }
	/**
	 * Messages ending before index `before`, at most `limit` whole user turns of them.
	 * Without a limit the reply carries the entire conversation, which for a long one
	 * is tens of megabytes in a single frame; the server always sets one.
	 */
	| { type: "session.messages"; sessionKey: SessionKey; before?: number; limit?: number }
	| { type: "session.models"; sessionKey: SessionKey }
	| { type: "session.commands"; sessionKey: SessionKey }
	| {
			type: "session.setModel";
			sessionKey: SessionKey;
			provider: string;
			modelId: string;
			thinkingLevel?: ThinkingLevel;
	  }
	| { type: "session.cycleModel"; sessionKey: SessionKey }
	| { type: "session.setThinkingLevel"; sessionKey: SessionKey; level: ThinkingLevel }
	| { type: "session.compact"; sessionKey: SessionKey; instructions?: string }
	| { type: "session.setAutoCompaction"; sessionKey: SessionKey; enabled: boolean }
	| { type: "session.rename"; sessionKey: SessionKey; title: string }
	| { type: "session.branchPoints"; sessionKey: SessionKey }
	| { type: "session.branch"; sessionKey: SessionKey; entryId: string }
	/**
	 * Put the reading position on an entry, with none of a branch's meaning.
	 *
	 * `session.branch` replaces the entry it is given: pointed at a prompt it moves to
	 * that prompt's parent and hands the text back to be edited. Restoring a remembered
	 * position must not do that, or every reopen would walk one turn further back.
	 */
	| { type: "session.setLeaf"; sessionKey: SessionKey; leafId: string | null; restore?: boolean }
	| { type: "session.setHostTools"; sessionKey: SessionKey; hostTools: HostToolSpec[] }
	| { type: "session.setApprovalGate"; sessionKey: SessionKey; enabled: boolean }
	| { type: "session.setPlanning"; sessionKey: SessionKey; planning: boolean }
	| { type: "session.setReadOnly"; sessionKey: SessionKey; readOnly: boolean };

/** A message a person typed, as they typed it: `text` in the command can hold whole files. */
export type QueuedInput = Pick<QueuedMessage, "id" | "text" | "files">;

/** Without `queued` nobody typed the message, so a Stop does not go on with it. */
type QueueCommand = { text: string; images?: ImagePart[]; queued?: QueuedInput };

export type AdmissionInfo = {
	rootSessionId: string;
	agentId?: string;
	provider: string;
	credentialFingerprint?: string;
	modelId: string;
	kind: "turn" | "compaction" | "warming" | "retry";
	maxOutputTokens?: number;
	estimatedCost?: number;
};

export type AdmissionPush =
	| { type: "admission.budget"; requestId: string; rootSessionId: string }
	| {
			type: "admission.reconcile";
			requestIds: string[];
			requests?: (AdmissionInfo & { requestId: string })[];
	  }
	| ({ type: "admission.acquire"; requestId: string } & AdmissionInfo)
	| { type: "admission.release"; requestId: string; usageRequestId?: string }
	| { type: "admission.cancel"; requestId: string };

export type AdmissionReply =
	| { type: "admission.budget"; requestId: string; total: number | null; spent: number }
	| { type: "admission.granted"; requestId: string }
	| { type: "admission.denied" | "admission.waiting"; requestId: string; reason: string };

export function isAdmissionPush(value: unknown): value is AdmissionPush {
	if (!value || typeof value !== "object") return false;
	const frame = value as Record<string, unknown>;
	if (frame.type === "admission.reconcile")
		return (
			Array.isArray(frame.requestIds) &&
			frame.requestIds.every((id) => typeof id === "string") &&
			(frame.requests === undefined ||
				(Array.isArray(frame.requests) &&
					frame.requests.every(
						(request) =>
							request !== null &&
							typeof request === "object" &&
							isAdmissionPush({ ...request, type: "admission.acquire" }),
					)))
		);
	if (typeof frame.requestId !== "string") return false;
	if (frame.type === "admission.budget") return typeof frame.rootSessionId === "string";
	if (frame.type === "admission.cancel") return true;
	if (frame.type === "admission.release")
		return frame.usageRequestId === undefined || typeof frame.usageRequestId === "string";
	return (
		frame.type === "admission.acquire" &&
		typeof frame.rootSessionId === "string" &&
		typeof frame.provider === "string" &&
		typeof frame.modelId === "string" &&
		(frame.agentId === undefined || typeof frame.agentId === "string") &&
		(frame.credentialFingerprint === undefined ||
			(typeof frame.credentialFingerprint === "string" &&
				/^[a-f0-9]{64}$/.test(frame.credentialFingerprint))) &&
		(frame.maxOutputTokens === undefined ||
			(typeof frame.maxOutputTokens === "number" &&
				Number.isFinite(frame.maxOutputTokens) &&
				frame.maxOutputTokens > 0)) &&
		(frame.estimatedCost === undefined ||
			(typeof frame.estimatedCost === "number" &&
				Number.isFinite(frame.estimatedCost) &&
				frame.estimatedCost >= 0)) &&
		["turn", "compaction", "warming", "retry"].includes(frame.kind as string)
	);
}

export function isAdmissionReply(value: unknown): value is AdmissionReply {
	if (!value || typeof value !== "object") return false;
	const frame = value as Record<string, unknown>;
	if (frame.type === "admission.budget")
		return (
			typeof frame.requestId === "string" &&
			(frame.total === null ||
				(typeof frame.total === "number" && Number.isFinite(frame.total) && frame.total > 0)) &&
			typeof frame.spent === "number" &&
			Number.isFinite(frame.spent) &&
			frame.spent >= 0
		);
	return (
		typeof frame.requestId === "string" &&
		(frame.type === "admission.granted" ||
			((frame.type === "admission.denied" || frame.type === "admission.waiting") &&
				typeof frame.reason === "string"))
	);
}
export type HostCommand =
	| { type: "host.hello"; protocolVersion: number }
	| { type: "host.sessions" }
	| { type: "host.shutdown" }
	/** The server answers a host tool call the model made. */
	| {
			type: "tool.result";
			sessionKey: SessionKey;
			callId: string;
			output: string;
			isError?: boolean;
			/**
			 * Structured payload beside the text, passed through untouched.
			 *
			 * `edit` uses it to hand over a diff the client can render as a diff rather
			 * than as a wall of numbered lines. It reaches the model as nothing: only
			 * the text does. This is for whoever is watching.
			 */
			details?: unknown;
			/**
			 * Pictures for the model, unlike `details`, which is for whoever is watching.
			 *
			 * A tool that captures something has two audiences and they want different
			 * things: a person wants the picture in the transcript every time, and a model
			 * wants it only when it is going to look, because an image costs context in
			 * proportion to its pixels. So the two travel separately.
			 */
			images?: ImagePart[];
			/** End the agent loop after this tool batch instead of asking the model again. */
			terminate?: boolean;
			handoff?: boolean;
	  }
	/** Progress from a host tool call that is still running. Ignored once the call settles. */
	| { type: "tool.update"; sessionKey: SessionKey; callId: string; output: string }
	/** The server answers an approval request. */
	| {
			type: "approval.decision";
			sessionKey: SessionKey;
			requestId: string;
			allow: boolean;
			reason?: string;
	  };

export type Command = (SessionCommand | HostCommand) & { id: string };

/* ------------------------------------------------------------------ *
 * Responses: host to server, one per command id
 * ------------------------------------------------------------------ */

export type HostStartup = {
	processStartMs: number;
	importsDoneMs: number;
	importsCpuMs: number;
	runtimeCreatedMs: number;
	socketListeningMs: number;
};

export type HostHello = {
	protocolVersion: number;
	pid: number;
	cwd: string;
	sessions: SessionKey[];
	capabilities?: string[];
	startup?: HostStartup;
};

export type OpenStages = { servicesMs: number; sessionMs: number; extensionsMs: number };

export type ResponseBody =
	| { kind: "ok" }
	| ({ kind: "hello" } & HostHello)
	| {
			kind: "sessions";
			sessions: Array<{ sessionKey: SessionKey; sessionPath?: string; streaming: boolean }>;
	  }
	| {
			kind: "opened";
			sessionKey: SessionKey;
			state: SessionState;
			sessionPath?: string;
			stages?: OpenStages;
	  }
	| { kind: "state"; state: SessionState }
	| { kind: "githubWatchDelivery"; state: GitHubWatchDeliveryState }
	| { kind: "interruptedResume"; state: "running" | "finished" | "resumed" }
	| { kind: "workflowRecoveryPreview"; preview: WorkflowRecoveryPreview }
	| { kind: "workflowRecoveryRun"; run: WorkflowRun }
	| { kind: "stats"; stats: SessionStats }
	| {
			kind: "messages";
			messages: ChatMessage[];
			totalMessages: number;
			/** Whether the conversation has messages before the first one carried. */
			hasOlder?: boolean;
	  }
	| { kind: "models"; models: ModelInfo[] }
	| { kind: "commands"; commands: SlashCommand[] }
	| { kind: "branchPoints"; points: Array<{ entryId: string; text: string }> }
	| { kind: "branch"; cancelled: boolean; text: string }
	| { kind: "rename"; applied: boolean; title?: string }
	| { kind: "toolNames"; names: string[] }
	| ({ kind: "queuedRemoval" } & RemoveQueuedResult);

/**
 * A command's answer, with the branch the session is reading from.
 *
 * The child is the only thing that knows this. Some commands move the branch, most
 * append to it, and a few leave it alone, so asking after every one is the only way to
 * stay in step without keeping a list of which is which. Absent on host-level answers,
 * which have no session. `null` is the root, an empty conversation.
 * `leafIsNewest` says that nobody moved the branch back from its end.
 */
export type ResponseData = ResponseBody & { leafId?: string | null; leafIsNewest?: boolean };

/**
 * The response kind each command answers with.
 *
 * This lives in the contract because both sides depend on it and neither owns
 * it. The client validates a response against this map, and a host handler has
 * to return the kind named here. Keeping it in one table is what stops the two
 * from drifting: when they did drift, a `session.setReadOnly` answering with
 * `toolNames` was rejected by a client expecting `ok`, and the failure surfaced
 * far from either side as a stalled session creation.
 *
 * A command absent from the table answers `ok`.
 */
/**
 * Every session command, as a set the socket can check an incoming frame against.
 *
 * Written as a record over the command union so the compiler refuses a build that
 * forgets one. It used to be a hand-kept list in the socket, and a command added to
 * the protocol but missed there was rejected at the door as an invalid command.
 */
const SESSION_COMMAND_TYPE_TABLE: Record<SessionCommand["type"], true> = {
	"session.open": true,
	"session.close": true,
	"session.reloadTools": true,
	"session.deliverGitHubWatch": true,
	"session.resumeInterrupted": true,
	"session.notice": true,
	"session.prompt": true,
	"session.continue": true,
	"session.steer": true,
	"session.followUp": true,
	"session.abort": true,
	"session.removeQueued": true,
	"session.stopWorkflow": true,
	"session.stopWorkflowWorker": true,
	"session.previewWorkflowRecovery": true,
	"session.resumeWorkflow": true,
	"session.state": true,
	"session.stats": true,
	"session.messages": true,
	"session.models": true,
	"session.commands": true,
	"session.setModel": true,
	"session.cycleModel": true,
	"session.setThinkingLevel": true,
	"session.compact": true,
	"session.setAutoCompaction": true,
	"session.rename": true,
	"session.branchPoints": true,
	"session.branch": true,
	"session.setLeaf": true,
	"session.setHostTools": true,
	"session.setApprovalGate": true,
	"session.setReadOnly": true,
	"session.setPlanning": true,
};

export const SESSION_COMMAND_TYPES: ReadonlySet<string> = new Set(
	Object.keys(SESSION_COMMAND_TYPE_TABLE),
);

export const RESPONSE_KIND_BY_COMMAND: Partial<
	Record<SessionCommand["type"], ResponseData["kind"]>
> = {
	"session.open": "opened",
	"session.deliverGitHubWatch": "githubWatchDelivery",
	"session.resumeInterrupted": "interruptedResume",
	"session.previewWorkflowRecovery": "workflowRecoveryPreview",
	"session.resumeWorkflow": "workflowRecoveryRun",
	"session.state": "state",
	"session.stats": "stats",
	"session.messages": "messages",
	"session.models": "models",
	"session.commands": "commands",
	"session.branchPoints": "branchPoints",
	"session.branch": "branch",
	"session.setLeaf": "ok",
	"session.rename": "rename",
	"session.removeQueued": "queuedRemoval",
	"session.setHostTools": "toolNames",
	// Every mutation that changes what the client displays answers with the new
	// state, so a caller never has to follow it with a read.
	"session.setModel": "state",
	"session.cycleModel": "state",
	"session.setThinkingLevel": "state",
	"session.compact": "state",
	"session.setAutoCompaction": "state",
	"session.setReadOnly": "toolNames",
	"session.setApprovalGate": "state",
	"session.setPlanning": "ok",
};

export type Response = {
	type: "response";
	id: string;
	success: true;
	data: ResponseData;
};

/**
 * Why a command failed.
 *
 * These live in the contract rather than in the runtime, because the code
 * travels on the wire and both sides key off it. The alternative, matching on
 * the message text, breaks the first time someone rewords an error.
 */
export type HostErrorCode =
	/** No session for that key. */
	| "unknown_session"
	/** `session.open` was called twice for one key. */
	| "session_exists"
	/** A mutation was refused because a turn is streaming. */
	| "session_busy"
	/** The session died under us. */
	| "session_gone"
	/** A command the host could not make sense of. */
	| "bad_request"
	/** Anything unexpected. Still not fatal: one host holds a whole directory. */
	| "internal";

/**
 * The error a host throws for a command it cannot serve.
 *
 * Lives here so neither side has to import the other's implementation to
 * classify a failure. The transport turns it into an `ErrorResponse`, and the
 * server maps `code` onto a protocol error.
 */
export class HostSessionError extends Error {
	readonly code: HostErrorCode;

	constructor(code: HostErrorCode, message: string) {
		super(message);
		this.name = "HostSessionError";
		this.code = code;
	}
}

export type ErrorResponse = {
	type: "response";
	id: string;
	success: false;
	code?: HostErrorCode;
	error: string;
};

/* ------------------------------------------------------------------ *
 * Pushes: host to server, unsolicited
 * ------------------------------------------------------------------ */

/**
 * A session event, already in protocol shape.
 *
 * `sessionKey` routes it. `seq` is per session and gap-free, so the server can
 * tell a dropped frame from a quiet session after a reconnect.
 */
export type EventPush = {
	type: "event";
	sessionKey: SessionKey;
	seq: number;
	event: SessionEvent;
};

/** The model called a tool the server owns. The host waits for `tool.result`. */
export type ToolCallPush = {
	type: "tool.call";
	sessionKey: SessionKey;
	/** Unique within the host session, scoped for child runtime calls. */
	callId: string;
	name: string;
	arguments: unknown;
	rootSessionId?: string;
	/** Present for a subagent call; omitted for older/root callers. */
	agentId?: string;
	/** Effective working directory of the runtime that made the call. */
	cwd?: string;
};

/** A tool call is waiting on an approval decision. */
export type ApprovalPush = {
	type: "approval.request";
	sessionKey: SessionKey;
	requestId: string;
	toolName: string;
	input: unknown;
};

/** A session ended for a reason the server did not ask for. */
export type SessionGonePush = {
	type: "session.gone";
	sessionKey: SessionKey;
	reason: string;
};

export type HandoffPush = {
	type: "worktree.handoff";
	sessionKey: SessionKey;
	callId: string;
	leafId: string;
};

export type Push = EventPush | ToolCallPush | ApprovalPush | SessionGonePush | HandoffPush;

export type HostFrame = Response | ErrorResponse | Push | AdmissionPush;

/* ------------------------------------------------------------------ *
 * Socket location
 * ------------------------------------------------------------------ */

/**
 * Hosts are addressed by a path derived from the project directory, so a
 * reconnecting server finds the same host without keeping a registry. The
 * caller supplies the run directory; this only names the file inside it.
 */
export function hostSocketName(cwd: string): string {
	// A short stable hash keeps the path inside the unix socket length limit,
	// which is about 100 bytes and would be blown by an encoded absolute path.
	let hash = 0x811c9dc5;
	for (let index = 0; index < cwd.length; index++) {
		hash ^= cwd.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `host-${hash.toString(16).padStart(8, "0")}.sock`;
}
