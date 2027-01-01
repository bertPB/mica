import type { GitHubLogin, GitHubRef, GitHubWatch, ServerUpdate } from "@mica/protocol";
import {
	type ExecutionTarget,
	isAwaited,
	type PcAccess,
	type PcHost,
	PcHostsResultSchema,
} from "@mica/protocol";
import { useArtifactsStore } from "./lib/artifacts-store.ts";
import { readExperience } from "./lib/session-experience.ts";
import { transcriptCache } from "./lib/transcript-cache.ts";
/**
 * App store.
 *
 * Holds the connection, the session list, and one timeline per session. Session
 * state is keyed by id so switching sessions does not discard what has already
 * streamed for the others.
 */

import type {
	ActionRun,
	AgentRun,
	AskAnswer,
	AttachmentState,
	BranchDeletionOutcome,
	BranchPoint,
	ChatMessage,
	CheckoutListing,
	CompactedMessagePage,
	DeviceIdentity,
	DeviceListResult,
	DirectoryListing,
	FileStatusChange,
	GitChanges,
	GlobalEvent,
	HiddenModelsResult,
	ImagePart,
	MainCheckoutMoveResult,
	McpLogEntry,
	McpStatus,
	MessagePage,
	ModelCatalogResult,
	ModelInfo,
	ModelRef,
	ModelRole,
	PairingCodeResult,
	PendingAsk,
	PendingPlanApproval,
	PlanDecision,
	PlanMode,
	PlanState,
	PlanWorkflow,
	Project,
	PromptFile,
	ProtocolError,
	ProviderAuthListResult,
	ProviderAuthPrompt,
	ProviderAuthProvider,
	ProviderAuthStartResult,
	ProviderAuthSubmitResult,
	QueuedMessage,
	QuotaSample,
	RemoveQueuedResult,
	RevertPreview,
	RevertResult,
	RevokeDeviceResult,
	ServiceDefinition,
	SessionArchiveResult,
	SessionEvent,
	SessionExperience,
	SessionFolder,
	SessionListResult,
	SessionResult,
	SessionState,
	SessionStats,
	SessionSummary,
	SettingScope,
	SettingsSnapshot,
	SlashCommand,
	SubagentTranscript,
	ThinkingLevel,
	ToolResultMessage,
	TurnUsageRecord,
	UsageHistoryResult,
	UsageReport,
	WorkspaceListing,
	WorktreeCreationResult,
	WorktreeDeletionOutcome,
} from "@mica/protocol";
import { ServiceDefinitionsResultSchema } from "@mica/protocol";
import { create } from "zustand";
import { useBrowserStore } from "./lib/browser-store.ts";
import {
	CommandError,
	type ConnectionFailure,
	type ConnectionStatus,
	MicaClient,
} from "./lib/client.ts";
import { type ConnectionProfile, socketUrlForServer } from "./lib/connections.ts";
import { trace } from "./lib/debug-flags.ts";
import { useFilesStore } from "./lib/files-store.ts";
import { useGitStore } from "./lib/git-store.ts";
import { useMemoryStore } from "./lib/memory-store.ts";
import { reportNotice } from "./lib/notifications.ts";
import { planDebug } from "./lib/plan-debug.ts";
import { projectOf } from "./lib/projects.ts";
import { writeSessionRoute } from "./lib/route.ts";
import { safeStorage } from "./lib/safe-storage.ts";
import { useServicesStore } from "./lib/services-store.ts";
import { sessionNoticeName } from "./lib/sessions.ts";
import {
	mergeSessionState,
	type Reduced,
	reconcileTimelineActivity,
	reduceGlobalEvent,
	reduceSessionEvent,
	timelineFor,
	withServerQueue,
} from "./lib/store-events.ts";
import { useTerminalStore } from "./lib/terminal-store.ts";
import { hasThisPc, messageOf, openThisPc, type ThisPc } from "./lib/this-pc.ts";
import {
	applyHistory,
	applyLoadedToolResult,
	emptyTimeline,
	replayEventsAfter,
	type SessionEventLogEntry,
	type Timeline,
	timelineMessages,
} from "./lib/timeline.ts";
export type PlanExecutionTransition = {
	planningSessionId: string;
	approvalId: string;
	planTitle: string;
};
export type OutgoingMessage = {
	text: string;
	images: ImagePart[];
	files: PromptFile[];
	mode?: "prompt" | "steer" | "followUp";
	/** Made here, and the message's id on the server while it waits there. */
	localId?: string;
	/** The server's own account of a message that waits there, which can be taken back. */
	listed?: QueuedMessage;
};
/**
 * Something an extension asked this session to show.
 *
 * `id` is ours: the wire carries no identity for these, and a list the reader can
 * dismiss needs one that survives another arriving beside it.
 */
/**
 * Whether settling a session may leave its history alone.
 *
 * A working agent is left alone so a re-read does not fight a live turn — but only
 * while there is still a transcript to leave alone. A `transcript.reset` empties the
 * timeline and marks the history unloaded, so skipping the read there leaves nothing
 * on screen and nothing on its way, and the banner reads `!historyLoaded`, so it says
 * "Loading session history" over an empty column for as long as the session lives.
 *
 * Compaction is the case that bites: it resets the transcript *during* a run, by
 * definition, because that is when the context fills. The one moment the re-read is
 * mandatory was the one moment this skipped it.
 */
export function mayLeaveHistoryAlone(state: {
	holdingTranscript: boolean;
	busy: boolean;
}): boolean {
	return state.holdingTranscript && state.busy;
}

/**
 * Whether a transcript reset may leave what is on screen where it is.
 *
 * Only compaction may. It shortens the conversation the reader is already in, and the
 * work above the new boundary is still theirs to read; emptying the column there threw
 * the session off the screen mid-run and rebuilt it a moment later. A branch and a
 * session switch put a different conversation on screen, so keeping the old one would
 * be showing the wrong transcript.
 */
export function resetKeepsTranscript(reason: "compact" | "branch" | "session-switch"): boolean {
	return reason === "compact";
}

export type ExtensionNotice = {
	id: string;
	level: "info" | "warning" | "error";
	message: string;
	/** Arrival time, so lines sent in one burst can be shown as one toast. */
	at: number;
};

export type ProviderAuthLoginState = {
	provider: string;
	flowId: string;
	url?: string;
	instructions?: string;
	prompt?: ProviderAuthPrompt;
	input: string;
	busy: boolean;
	error?: string;
};

export type ModelLoadState = "idle" | "loading" | "refreshing" | "ready" | "error";

/** How a connection is opened; see `MicaClient`'s options. */
export type ConnectOptions = {
	/** Retries before the first authentication, for a profile that opens with the page. */
	initialRetries?: number;
};

type Store = {
	client: MicaClient | null;
	devices: DeviceIdentity[];
	currentDeviceId: string | null;
	devicesLoading: boolean;
	devicesError: string | null;

	status: ConnectionStatus;
	connectionRevision: number;
	activeConnection: ConnectionProfile | null;
	connectionFailure: ConnectionFailure | null;

	sessions: SessionSummary[];
	githubWatches: Record<string, GitHubWatch[]>;
	setGitHubLinks: (sessionId: string, links: GitHubRef[]) => void;
	/** Non-null when listing failed. A failure must not look like "no sessions". */
	sessionsError: ProtocolError | null;
	sessionsLoaded: boolean;
	skippedProjects: number;
	/** Session IDs hidden from the sidebar by the server. */
	archivedSessionIds: string[];
	sessionFolders: SessionFolder[];
	projects: Project[];

	selectedSessionId: string | null;
	/** True once a persisted history page succeeded, including an empty page. */
	historyLoaded: Record<string, boolean>;
	/** Server-owned transcript revision currently represented by each timeline. */
	timelineRevisions: Record<string, string | undefined>;
	/** Accepted server events retained for race-safe history commits. */
	sessionEventLog: Record<string, SessionEventLogEntry[]>;
	/** Keep each failure with the session that caused it. */
	sessionLoadStates: Record<string, SessionLoadState>;
	/** The one session this socket is subscribed to through selection ownership. */
	subscribedSessionId: string | null;
	timelines: Record<string, Timeline>;
	attachments: Record<string, AttachmentState>;
	fileStatuses: Record<string, Record<string, FileStatusChange["status"]>>;
	states: Record<string, SessionState>;
	/** Last selector recovered from detached history; live state always wins when present. */
	persistedModels: Record<string, ModelRef>;
	/**
	 * Settled helpers recovered from detached history, by session. A session with a host
	 * has `SessionState.agentRuns`, which wins; one without has only what its file records.
	 */
	historyAgentRuns: Record<string, Record<string, AgentRun>>;
	errors: Record<string, ProtocolError>;
	/**
	 * What extensions have asked this session to show, newest last.
	 *
	 * Held beside the timeline rather than in it: nothing about a notice reaches the
	 * transcript, so a history reload would wipe it. Dismissed by hand, because the
	 * answer to `/mcp` is worth reading at the reader's pace.
	 */
	extensionNotices: Record<string, ExtensionNotice[]>;
	/** What the MCP adapter last said about each session's servers. */
	mcpStatus: Record<string, McpStatus>;
	/** The adapter's notices for each session, kept by the server. */
	mcpLog: Record<string, McpLogEntry[]>;
	/** Sessions with a prompt or command in flight. */
	pending: Record<string, boolean>;
	/** Sessions with a tree navigation request in flight. */
	branching: Record<string, boolean>;
	/**
	 * Messages sent but not yet echoed by omp, per session.
	 *
	 * The composer clears when Enter is pressed. Omp does not repeat the message
	 * until its child is running. Each copy stays here until the matching user
	 * message arrives.
	 *
	 * Kept out of the timeline. Omp alone assigns persisted message positions.
	 */
	outgoing: Record<string, OutgoingMessage[]>;
	/** Text saved by the last branch action for the composer. */
	restoredDraft: string | null;
	/** A queued message that was taken back, for its session's composer to collect. */
	returnedMessage: (OutgoingMessage & { sessionId: string }) | null;
	/**
	 * Messages that wait for the agent, per session, in the order it takes them.
	 *
	 * The server owns the queue and lists it in the session state (`withServerQueue`). An
	 * entry this browser sent shows before the server has listed it, and goes as soon as the
	 * message itself arrives.
	 */
	queued: Record<string, OutgoingMessage[]>;
	/**
	 * The question this session is waiting on, if it is waiting on one.
	 *
	 * At most one per session: the server refuses a second while one is open, because two
	 * live questions have no surface. Cleared when the question settles however it
	 * settled, which includes somebody answering it on another device.
	 */
	asks: Record<string, PendingAsk | null>;
	/** Whether older active history exists beyond what each live timeline holds. */
	activeHasOlder: Record<string, boolean>;
	/** History omitted from the active omp transcript, kept outside live event ordering. */
	compactedHistory: Record<string, { messages: ChatMessage[]; hasOlder: boolean; loaded: boolean }>;
	/** Whether any older active or compacted history remains to load. */
	hasOlder: Record<string, boolean>;
	/**
	 * Sessions currently running a turn, including ones not being watched.
	 *
	 * Fed by the global `session.activity` event so the sidebar can show a chat working
	 * in the background. Only covers sessions holding an omp child — which is every chat
	 * being worked in, since a mid-turn session is never evicted, but not one driven
	 * from outside mica.
	 */
	activity: Record<string, boolean>;
	/** Sessions that a job or watch will wake with its result, whether or not a turn runs now. */
	awaiting: Record<string, boolean>;
	/** Turn results that no paired device has opened yet. */
	unseenSessionResults: Record<string, SessionResult>;
	/** Model keys the user chose to hide from the picker. */
	hiddenModels: string[];
	providerAuth: ProviderAuthProvider[];
	providerAuthLoading: boolean;
	providerAuthError: ProtocolError | null;
	/** Login details kept while the provider row is temporarily unmounted. */
	providerAuthLogin: ProviderAuthLoginState | null;
	/** Models omp offers for a session, loaded on demand. */
	models: Record<string, ModelInfo[]>;
	/** Lifecycle of each session's model catalog request. */
	modelLoadStates: Record<string, ModelLoadState>;
	/** Models for the directory currently being prepared for a new session. */
	newSessionModels: ModelInfo[];
	/**
	 * Slash commands for the directory being prepared for a new session.
	 *
	 * Separate from `commands`, which is keyed by session. A new session has no child to
	 * ask, so the server reads the folder instead.
	 */
	newSessionCommands: SlashCommand[];
	/** Working directory currently being prepared for a new session. */
	newSessionCwd?: string;
	/** Configured default role for the directory currently being prepared. */
	newSessionDefaultModel?: ModelRef;
	newSessionDefaultThinkingLevel?: ThinkingLevel;
	/** Lifecycle of the cwd-scoped new-session model catalog request. */
	newSessionModelLoadState: ModelLoadState;
	/** True while omp is authoritatively processing a model mutation. */
	modelSwitching: Record<string, boolean>;
	stats: Record<string, SessionStats>;
	/**
	 * Slash commands each session offers.
	 *
	 * Pushed by the server on subscribe and again whenever omp re-advertises.
	 */
	commands: Record<string, SlashCommand[]>;
	/** User turns on the active tree path, with sibling branch targets. */
	branchPoints: Record<string, BranchPoint[]>;
	/** Saved project service definitions, keyed by session. */
	serviceDefinitions: Record<string, ServiceDefinition[]>;
	serviceDefinitionLoading: Record<string, boolean>;
	serviceDefinitionErrors: Record<string, ProtocolError>;
	/** The latest legacy action run, keyed by session, for transcript readers. */
	actionRuns: Record<string, ActionRun | undefined>;
	/**
	 * Each session's plan.
	 *
	 * Absent means nothing has been planned on that session yet. Plan mode itself is
	 * always available, so absence never means the control should be hidden.
	 */
	plans: Record<string, PlanState>;
	/** Each execution session's saved plan path, learned from the start event. */
	planFilePaths: Record<string, string>;
	/** The plan waiting on an answer, with its text. See the reducer for why it is separate. */
	planApprovals: Record<string, PendingPlanApproval>;
	/**
	 * A plan-only approval is accepted and its execution child is starting.
	 *
	 * This deliberately records only the approved document and its source session:
	 * omp has not yet returned a durable execution session identity to select.
	 */
	planExecutionTransition: PlanExecutionTransition | null;
	/** Configured execution roles loaded for each session. */
	planModelRoles: Record<string, ModelRole[]>;
	/** True while a load-older request is in flight, to keep scroll from re-triggering it. */
	loadingOlder: boolean;

	connect: (profile: ConnectionProfile, options?: ConnectOptions) => void;
	disconnect: () => void;
	loadDevices: () => Promise<void>;
	createPairingCode: (deviceId?: string) => Promise<PairingCodeResult>;
	revokeDevice: (deviceId: string) => Promise<RevokeDeviceResult>;
	refreshSessions: () => Promise<void>;
	/** Mark a session's latest result as viewed on every paired device. */
	markSessionViewed: (sessionId: string) => Promise<void>;
	resync: () => Promise<void>;
	loadOlder: () => Promise<void>;
	selectSession: (sessionId: string, options?: SelectionOptions) => Promise<void>;
	sendPrompt: (
		text: string,
		images?: ImagePart[],
		sessionId?: string,
		files?: PromptFile[],
	) => Promise<void>;
	/** Start attaching the selected session while the user is still drafting. */
	warmSession: (sessionId: string) => Promise<void>;
	/**
	 * Subscribe the socket to this session, attaching its agent if needed.
	 *
	 * Server-side terminals are authorized by subscription and their lifetime is tied to
	 * it, so the terminal pane has to hold one exactly like a prompt does.
	 */
	ensureSessionLive: (sessionId: string) => Promise<void>;
	abort: () => Promise<void>;
	/** Take a waiting message back. One the agent has already taken simply shows up as sent. */
	removeQueued: (message: OutgoingMessage) => Promise<void>;
	stopWorkflow: (sessionId: string, workflowId: string) => Promise<void>;
	stopWorkflowWorker: (sessionId: string, workflowId: string, workerIndex: number) => Promise<void>;
	dismissError: (sessionId: string) => void;
	dismissExtensionNotices: (sessionId: string, ids: readonly string[]) => void;

	listDirectories: (path?: string) => Promise<DirectoryListing>;
	listCheckouts: (cwd: string) => Promise<CheckoutListing>;
	listWorkspace: (cwd: string) => Promise<WorkspaceListing>;
	switchSessionWorkspace: (
		sessionId: string,
		selection: { cwd: string } | { branch: string; baseBranch?: string },
	) => Promise<void>;
	deleteBranch: (
		cwd: string,
		branch: string,
		force: boolean,
		deleteUpstreamBranch: boolean,
	) => Promise<BranchDeletionOutcome>;
	gitChanges: (cwd: string) => Promise<GitChanges>;
	deleteWorktree: (
		cwd: string,
		worktreePath: string,
		deleteLocalBranch: boolean,
		deleteUpstreamBranch: boolean,
		forceDeleteLocalBranch: boolean,
		forceDeleteWorktree: boolean,
	) => Promise<WorktreeDeletionOutcome>;
	createWorktree: (
		cwd: string,
		baseBranch: string | undefined,
		name: string,
		existingBranch?: boolean,
		repositoryId?: string,
	) => Promise<WorktreeCreationResult>;
	checkoutPullRequest: (
		cwd: string,
		number: number,
		repositoryId?: string,
	) => Promise<WorktreeCreationResult>;
	moveMainCheckout: (cwd: string, repositoryId?: string) => Promise<MainCheckoutMoveResult>;
	loadModelsForDirectory: (cwd?: string, experience?: SessionExperience) => Promise<void>;
	loadSettingsForDirectory: (
		cwd: string | undefined,
		experience?: SessionExperience,
	) => Promise<void>;
	loadNewSessionDataForDirectory: (cwd: string) => Promise<void>;
	bootstrapNewSession: () => Promise<void>;
	createSession: (
		cwd?: string,
		experience?: SessionExperience,
		target?: ExecutionTarget,
		parentSessionPath?: string,
		repoRoot?: string,
		repositoryId?: string,
		ownsCheckout?: boolean,
		projectId?: string,
	) => Promise<string>;
	/** Copy a Code session's conversation into a new session that works on another PC. */
	continueOnPc: (sessionId: string, host: PcHost) => Promise<void>;
	pcHosts: PcHost[];
	pcAccess: Record<string, PcAccess>;
	/** Null until Settings has asked, and with a server too old to say. */
	githubLogin: GitHubLogin | null;
	serverUpdate: ServerUpdate | null;
	/** The PC this desktop app runs on, for the current server. Null outside the desktop app. */
	thisPc: ThisPc | null;
	thisPcError: string | null;
	revokePcAccess: (sessionId: string) => Promise<void>;
	getBranchPoints: () => Promise<BranchPoint[]>;
	consumeRestoredDraft: () => string | null;
	branch: (entryId: string) => Promise<void>;
	loadModels: () => Promise<void>;
	loadProviderAuth: () => Promise<void>;
	startProviderLogin: (provider: string) => Promise<ProviderAuthStartResult>;
	submitProviderLogin: (flowId: string, input: string) => Promise<ProviderAuthSubmitResult>;
	cancelProviderLogin: (flowId: string) => Promise<void>;
	removeProvider: (provider: string) => Promise<void>;
	setProviderAuthLoginInput: (input: string) => void;
	setHiddenModels: (hidden: string[]) => Promise<void>;
	setSessionFolders: (folders: SessionFolder[]) => Promise<void>;
	/** Change one session's archive status on every paired device. */
	setSessionArchived: (sessionId: string, archived: boolean) => Promise<void>;
	/** `remember` stops this exact call — same tool, same arguments — being asked about again. */
	resolveApproval: (approvalId: string, allow: boolean, remember?: boolean) => Promise<void>;
	/** Answer whether the selected session's repository may load what it brings along. */
	setProjectTrust: (trusted: boolean) => Promise<void>;
	setApprovalGate: (enabled: boolean) => Promise<void>;
	/** Drop every decision this session remembered, leaving the gate on. */
	forgetApprovals: () => Promise<void>;

	/** Ask for the slash commands. Normally unnecessary — the server pushes them. */
	loadCommands: () => Promise<void>;
	/** Re-read the slash commands for the folder a new session is being prepared in. */
	loadCommandsForDirectory: () => Promise<void>;
	loadServiceDefinitions: () => Promise<void>;
	saveServiceDefinition: (definition: {
		id?: string;
		name: string;
		command: string;
		cwd?: string;
	}) => Promise<ServiceDefinition>;
	deleteServiceDefinition: (definitionId: string) => Promise<void>;
	startService: (definitionId: string) => Promise<void>;
	/**
	 * Read a slice of a subagent's transcript.
	 *
	 * Throws rather than banners: the transcript modal shows its own failure and stays
	 * open, since a failed poll should not close what the user is reading.
	 */
	fetchSubagentTranscript: (subagentId: string, fromByte?: number) => Promise<SubagentTranscript>;
	loadToolResult: (toolCallId: string) => Promise<void>;
	/** Name a session. Throws so the caller can keep its editor open on failure. */
	renameSession: (sessionId: string, title: string) => Promise<void>;
	/**
	 * Delete a session and everything omp kept beside it.
	 *
	 * Throws so the confirmation dialog can stay open and say why — a delete that
	 * quietly does nothing is the worst outcome for a destructive action.
	 */
	deleteSession: (sessionId: string) => Promise<void>;

	/**
	 * Enter, pause or leave plan mode.
	 *
	 * Resolves once the server has recorded the transition. Throws so a toggle can
	 * report a refusal rather than silently look as if it worked.
	 */
	setPlanMode: (
		mode: PlanMode,
		options?: { workflow?: PlanWorkflow; sessionId?: string },
	) => Promise<void>;
	/** Fetch the saved plan without changing its lifecycle. */
	loadPlan: () => Promise<PlanState | undefined>;
	/** Fetch the configured execution roles for the selected session. */
	loadPlanModelRoles: () => Promise<ModelRole[]>;
	/** Answer the plan waiting on this session. Throws so the panel can stay open and say why. */
	resolvePlanApproval: (approvalId: string, decision: PlanDecision) => Promise<void>;

	/**
	 * omp's settings, generated from its schema and read from disk.
	 *
	 * Not per session: the schema is global and the values are two files. The snapshot
	 * does depend on the selected session's directory, so it is refetched on open.
	 */
	settings: SettingsSnapshot | null;
	/** Cwd represented by `settings`, or null when no snapshot is loaded. */
	settingsCwd: string | null;
	settingsExperience: SessionExperience;
	settingsError: string | null;
	loadSettings: () => Promise<void>;
	setSetting: (scope: SettingScope, key: string, value: unknown) => Promise<void>;
	setSettingForDirectory: (
		cwd: string | undefined,
		scope: SettingScope,
		key: string,
		value: unknown,
		experience?: SessionExperience,
	) => Promise<void>;
	setModel: (
		provider: string,
		modelId: string,
		options?: { thinkingLevel?: ThinkingLevel },
		sessionId?: string,
	) => Promise<void>;
	cycleModel: () => Promise<void>;
	setThinkingLevel: (level: ThinkingLevel) => Promise<void>;
	compact: (instructions?: string) => Promise<void>;
	setAutoCompaction: (enabled: boolean) => Promise<void>;
	loadStats: () => Promise<void>;
	/** Provider quota for this machine, kept from the last read that worked. */
	usage: UsageReport[];
	usageLoading: boolean;
	usageError: string | null;
	loadUsage: (force?: boolean) => Promise<void>;
	/** The stored series of quota readings, oldest first, for the trend view. */
	quotaSamples: QuotaSample[];
	/** Turns from every session, which is what an account-wide reading has to be judged against. */
	quotaSampleTurns: TurnUsageRecord[];
	quotaSamplesLoading: boolean;
	quotaSamplesError: string | null;
	loadQuotaSamples: () => Promise<void>;
	/** Spend per day, session, and model, read from the transcripts on disk. */
	usageHistory: UsageHistoryResult | null;
	usageHistoryLoading: boolean;
	usageHistoryError: string | null;
	loadUsageHistory: (days?: number) => Promise<void>;
	/** Finished turns for the selected session, so a run can find the turn it belongs to. */
	turnRecords: TurnUsageRecord[];
	/** The turn whose revert dialog is open, with what it would change. */
	revertTurnId: string | null;
	revertPreview: RevertPreview | null;
	revertBusy: boolean;
	revertError: string | null;
	loadTurnRecords: () => Promise<void>;
	openRevert: (turnId: string) => Promise<void>;
	closeRevert: () => void;
	applyRevert: (paths: string[], rewindConversation: boolean) => Promise<void>;
	/**
	 * Answer the question this session is waiting on.
	 *
	 * The whole batch goes at once. Rejected when somebody else answered first, which is
	 * how a second device learns it lost.
	 */
	answerAsk: (askId: string, answers: AskAnswer[], note?: string) => Promise<void>;
	/** Decline the list and ask to talk it through instead. */
	chatAboutAsk: (askId: string) => Promise<void>;
	steer: (text: string, images?: ImagePart[], files?: PromptFile[]) => Promise<void>;
	/** Queue a message for after the current turn. */
	followUp: (
		text: string,
		images?: ImagePart[],
		files?: PromptFile[],
		targetSessionId?: string,
	) => Promise<void>;
};

export function asProtocolError(error: unknown): ProtocolError {
	if (error instanceof CommandError) return error.protocolError;
	return {
		code: "internal",
		message: error instanceof Error ? error.message : String(error),
		retryable: false,
	};
}

function providerAuthLoginFromStart(result: ProviderAuthStartResult): ProviderAuthLoginState {
	return {
		provider: result.provider,
		flowId: result.flowId,
		...(result.url ? { url: result.url } : {}),
		...(result.instructions ? { instructions: result.instructions } : {}),
		...(result.prompt ? { prompt: result.prompt } : {}),
		input: "",
		busy: false,
	};
}

/**
 * How many events one session's replay log keeps.
 *
 * The log exists so a history page can be committed with the events that arrived while
 * it was being read replayed over it, and it is cleared whenever the transcript resets.
 * A long-lived revision never resets, though, so it grew for as long as the session did.
 *
 * The oldest entries are the safe ones to drop: they are furthest behind any page a read
 * can return, so they were already carried by the page rather than replayed over it.
 */
const SESSION_EVENT_LOG_LIMIT = 2_000;

/** Append to a session's replay log, dropping the oldest once it is full. */
function appendToEventLog(
	log: readonly SessionEventLogEntry[] | undefined,
	entry: SessionEventLogEntry,
): SessionEventLogEntry[] {
	const held = log ?? [];
	const next = [...held, entry];
	return next.length > SESSION_EVENT_LOG_LIMIT
		? next.slice(next.length - SESSION_EVENT_LOG_LIMIT)
		: next;
}

export type SessionLoadState = "idle" | "loading" | "connecting" | "ready" | "error";

type SelectionOptions = {
	fresh?: boolean;
	attach?: "deferred" | "immediate";
	skipConnectionRecovery?: boolean;
};

type HistoryRequest = {
	fresh: boolean;
	token: number;
	epoch: number;
	client: MicaClient;
	sessionId: string;
	revision: string | undefined;
	baseline: Timeline;
	eventOrdinal: number;
	/** Journal position when the read was asked for. See `replayEventsAfter`. */
	eventSequence: number;
	anchor: number | undefined;
	suppressCommit: boolean;
	staleRestarted: boolean;
	queuedFresh?: Promise<MessagePage>;
	promise: Promise<MessagePage>;
};

type RecoveryJob = {
	gate: Promise<void>;
	blocked: boolean;
	release: () => void;
};

type PendingLiveSelection = {
	sessionId: string;
	generation: number;
	onlyIfRunning: boolean;
	resolve: () => void;
};
type ModelRequest = {
	client: MicaClient;
	revision: number;
	promise: Promise<ModelInfo[]>;
};
export const useStore = create<Store>((set, get) => {
	const SESSION_ATTACH_DEBOUNCE_MS = 200;
	let selectionGeneration = 0;
	let selectionIntent = 0;
	let connectionEpoch = 0;
	let connectionRecovery: RecoveryJob | null = null;
	let attachTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingLive: PendingLiveSelection | null = null;
	let liveQueue: Promise<void> = Promise.resolve();
	let ownedServerSubscription: string | null = null;
	let observedClient: MicaClient | null = null;
	const historyRequests = new Map<string, HistoryRequest>();
	const warmRequests = new Map<string, Promise<void>>();
	const historySyncedForSubscription = new Map<
		string,
		{ client: MicaClient; epoch: number; revision: number }
	>();
	const historyTokens = new Map<string, number>();
	const compactedHistoryTokens = new Map<string, number>();
	const resetRevisions = new Map<string, string>();
	let nextEventOrdinal = 0;
	const activityEventOrdinals = new Map<string, number>();
	let nextArchiveEventOrdinal = 0;
	/*
	 * Folder edits send the whole list, so the next edit builds on what the sidebar shows.
	 * While a write is in flight, list reloads and broadcasts would show an older list,
	 * and the edit after that would save it.
	 */
	let folderEvents = 0;
	let pendingFolderWrites = 0;
	/** The server's latest list for a connection; an edit is refused until there is one. */
	let confirmedFolders: { revision: number; folders: SessionFolder[] } | null = null;
	const archiveEventOrdinals = new Map<string, { ordinal: number; archived: boolean }>();
	let nextGitHubLinksOrdinal = 0;
	const gitHubLinksEvents = new Map<string, { ordinal: number; links: GitHubRef[] }>();
	let nextAwaitingEventOrdinal = 0;
	const awaitingEventOrdinals = new Map<string, number>();
	let nextUnseenResultEventOrdinal = 0;
	const unseenResultEventOrdinals = new Map<string, number>();
	/*
	 * Sessions whose retained transcript is known to be behind the server's.
	 *
	 * `historyLoaded` means "we fetched this once on this connection", which is not the
	 * same as "this is current" — and the difference is exactly a session the agent
	 * worked on while the client was watching something else. Every socket receives the
	 * global activity events for every session, so the client already knows which ones
	 * moved; this is where that is written down.
	 */
	const staleHistory = new Set<string>();
	const cachedOnly = new Set<string>();
	/*
	 * Whether a turn is still being written. The timeline and the activity flag each learn it
	 * from their own event, and a page read before the attach has a timeline that is not
	 * streaming yet, so a turn is over only once both say so.
	 */
	const turnRunning = (state: Store, sessionId: string): boolean =>
		state.timelines[sessionId]?.streaming === true || state.activity[sessionId] === true;
	const saveCachedTranscript = (sessionId: string): void => {
		const state = get();
		const profileId = state.activeConnection?.id;
		const timeline = state.timelines[sessionId];
		if (
			!profileId ||
			!timeline ||
			!state.historyLoaded[sessionId] ||
			cachedOnly.has(sessionId) ||
			staleHistory.has(sessionId)
		)
			return;
		let messages = timelineMessages(timeline);
		const running = turnRunning(state, sessionId);
		if (running)
			messages = messages.slice(
				0,
				Math.max(
					0,
					messages.findLastIndex((message) => message.role === "user"),
				),
			);
		const session = state.sessions.find((session) => session.id === sessionId);
		void transcriptCache.saveTranscript({
			profileId,
			sessionId,
			messages,
			hasOlder: state.hasOlder[sessionId] ?? false,
			totalMessages: session?.messageCount ?? messages.length,
			persistedModel: state.persistedModels[sessionId],
			modelChanges: timeline.modelChanges,
			agentRuns: state.historyAgentRuns[sessionId],
			// A copy without its running turn matches no state of the session on the server.
			modifiedAt: running ? undefined : session?.modifiedAt,
			messageCount: session?.messageCount,
			savedAt: Date.now(),
		});
	};
	const persistSessionList = (): void => {
		const { activeConnection, sessions, archivedSessionIds, sessionFolders, projects } = get();
		if (!activeConnection) return;
		void transcriptCache.saveSessionList(
			activeConnection.id,
			sessions,
			archivedSessionIds,
			sessionFolders,
			projects,
		);
		void transcriptCache.prune(
			activeConnection.id,
			sessions.map((session) => session.id),
		);
	};
	/** How long a copy known to miss the end leaves the first draw to the server's page. */
	const STALE_COPY_GRACE_MS = 1_000;
	/** The end of a turn is timed here when it is watched, and by the file on the server. */
	const COPY_CLOCK_SLACK_MS = 1_000;
	const hydrateCachedTranscript = async (sessionId: string): Promise<void> => {
		const { activeConnection, connectionRevision } = get();
		if (!activeConnection || get().historyLoaded[sessionId]) return;
		const cached = await transcriptCache
			.readTranscript(activeConnection.id, sessionId)
			.catch(() => undefined);
		if (!cached) return;
		const heldTimeline = get().timelines[sessionId];
		const draw = (): void => {
			if (
				get().connectionRevision !== connectionRevision ||
				get().selectedSessionId !== sessionId ||
				get().historyLoaded[sessionId] ||
				// Live events that arrived during the wait are newer than the copy.
				get().timelines[sessionId] !== heldTimeline
			)
				return;
			cachedOnly.add(sessionId);
			staleHistory.add(sessionId);
			set((state) => ({
				timelines: {
					...state.timelines,
					[sessionId]: applyHistory(emptyTimeline(), cached.messages, cached.modelChanges ?? []),
				},
				historyLoaded: { ...state.historyLoaded, [sessionId]: true },
				hasOlder: { ...state.hasOlder, [sessionId]: cached.hasOlder },
				activeHasOlder: { ...state.activeHasOlder, [sessionId]: cached.hasOlder },
				persistedModels: {
					...state.persistedModels,
					...(cached.persistedModel ? { [sessionId]: cached.persistedModel } : {}),
				},
				historyAgentRuns: { ...state.historyAgentRuns, [sessionId]: cached.agentRuns ?? {} },
			}));
			setLoadState(sessionId, selectionGeneration, get().sessionLoadStates[sessionId] ?? "ready");
		};
		/*
		 * A copy that misses the end is drawn only when the page is not there soon, or the
		 * older end shows first and the last turn is added a moment later. Nothing waits for
		 * this: the page is asked for meanwhile and is drawn the moment it arrives.
		 */
		const { status, activity, sessions } = get();
		const modifiedAt = sessions.find((session) => session.id === sessionId)?.modifiedAt ?? 0;
		const behind =
			activity[sessionId] === true ||
			cached.modifiedAt === undefined ||
			modifiedAt > cached.modifiedAt + COPY_CLOCK_SLACK_MS;
		if (behind && status === "open") setTimeout(draw, STALE_COPY_GRACE_MS);
		else draw();
	};
	queueMicrotask(() => {
		useStore.subscribe((state, previous) => {
			for (const id of Object.keys(state.timelines))
				if (turnRunning(previous, id) && !turnRunning(state, id)) saveCachedTranscript(id);
		});
		if (typeof window === "undefined") return;
		const saveSelected = () => {
			const id = get().selectedSessionId;
			if (id) saveCachedTranscript(id);
		};
		window.addEventListener("pagehide", saveSelected);
		document.addEventListener("visibilitychange", () => {
			if (document.visibilityState === "hidden") saveSelected();
		});
	});
	/*
	 * Sessions this socket follows passively: not selected, but with an agent still
	 * attached and a transcript already held here, so it is kept current by the same
	 * events the selected one gets. Coming back to one then shows what is held, with
	 * nothing to read. Only `subscribedSessionId` is ever a watcher on the server.
	 */
	const followed = new Set<string>();
	// Six inactive transcripts cover quick backtracking without keeping an afternoon's tool output.
	const RETAINED_TRANSCRIPTS = 6;
	const viewedSessions = new Set<string>();
	/*
	 * Sessions whose transcript was forgotten and not opened since. Checked by name rather
	 * than through `historyTokens`, because a resync bumps those tokens too, and a queued
	 * fresh read that a resync is relying on must still run.
	 */
	const evictedSessions = new Set<string>();
	/** Whether the retained transcript can be shown without asking the server again. */
	const historyIsCurrent = (sessionId: string, fresh: boolean): boolean =>
		get().historyLoaded[sessionId] === true && !fresh && !staleHistory.has(sessionId);
	let nextActivityEventOrdinal = 0;
	const clearActiveWorkStatsLoads = (): void => {
		activeWorkStatsInitialLoads.clear();
	};
	const activeWorkStatsInitialLoads = new Set<string>();
	const modelRequests = new Map<string, ModelRequest>();
	let providerAuthToken = 0;
	const planTokens = new Map<string, number>();
	let directoryModelToken = 0;
	let directoryModelScope: [cwd?: string, experience?: SessionExperience] | undefined;
	let settingsToken = 0;

	const providerAuthRequestIsCurrent = (
		client: MicaClient,
		revision: number,
		epoch: number,
		token: number,
	): boolean =>
		providerAuthToken === token &&
		connectionEpoch === epoch &&
		connectionIsCurrent(client, revision);

	const settingsRequestIsCurrent = (
		cwd: string | undefined,
		client: MicaClient,
		epoch: number,
		token: number,
		experience: SessionExperience = "code",
	): boolean =>
		settingsToken === token &&
		connectionEpoch === epoch &&
		get().client === client &&
		get().settingsCwd === (cwd ?? null) &&
		get().settingsExperience === experience;
	const connectionIsCurrent = (client: MicaClient, revision: number): boolean =>
		get().client === client && get().connectionRevision === revision;
	const nextPlanToken = (sessionId: string): number => {
		const token = (planTokens.get(sessionId) ?? 0) + 1;
		planTokens.set(sessionId, token);
		return token;
	};
	const planRequestIsCurrent = (
		sessionId: string,
		client: MicaClient,
		revision: number,
		epoch: number,
		token: number,
	): boolean =>
		planTokens.get(sessionId) === token &&
		connectionEpoch === epoch &&
		connectionIsCurrent(client, revision);
	const hasSyncedSubscriptionHistory = (sessionId: string, client: MicaClient): boolean => {
		const marker = historySyncedForSubscription.get(sessionId);
		return (
			get().subscribedSessionId === sessionId &&
			marker?.client === client &&
			marker.epoch === connectionEpoch &&
			marker.revision === get().connectionRevision
		);
	};

	const markSubscriptionHistorySynced = (
		sessionId: string,
		client: MicaClient,
		epoch: number,
		revision: number,
	): void => {
		if (
			get().subscribedSessionId === sessionId &&
			connectionEpoch === epoch &&
			connectionIsCurrent(client, revision)
		) {
			historySyncedForSubscription.set(sessionId, { client, epoch, revision });
		}
	};

	/**
	 * Fetch this session's stats, at most once per connection unless asked again.
	 *
	 * Named for the stats rather than for the active-work panel that used to be its
	 * only caller. The header reads context and tokens from the same figures, and it
	 * sat blank for every session that had never delegated or run a project action.
	 *
	 * Safe to call on any selection now. The server reads an idle session from its own
	 * transcript instead of attaching an agent to it, so this costs a file read.
	 */
	const refreshSessionStats = (sessionId: string, initial = false): void => {
		if (get().selectedSessionId !== sessionId) return;
		if (initial) {
			if (Object.hasOwn(get().stats, sessionId)) return;
			const key = `${get().connectionRevision}:${sessionId}`;
			if (activeWorkStatsInitialLoads.has(key)) return;
			activeWorkStatsInitialLoads.add(key);
		}
		void get()
			.loadStats()
			.catch(() => undefined);
	};

	const isCurrent = (sessionId: string, generation: number): boolean =>
		get().selectedSessionId === sessionId && selectionGeneration === generation;

	const setLoadState = (sessionId: string, generation: number, value: SessionLoadState): void => {
		if (cachedOnly.has(sessionId) && (value === "loading" || value === "connecting"))
			value = "ready";
		if (isCurrent(sessionId, generation)) {
			if (get().sessionLoadStates[sessionId] !== value)
				trace("loadState", { sessionId: sessionId.slice(0, 8), value });
			set((state) => ({
				sessionLoadStates: { ...state.sessionLoadStates, [sessionId]: value },
			}));
		}
	};

	const queueLive = <T>(operation: () => Promise<T>): Promise<T> => {
		const next = liveQueue.then(operation, operation);
		liveQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	};

	/*
	 * How long a reconnect resync may hold every other command back.
	 *
	 * Recovery runs `listSessions` and a fresh selection. Both are ordinary requests, so
	 * a server that accepts the socket and then stops answering leaves them pending for
	 * as long as the socket stays open. Everything that waits for recovery waits with
	 * them, which is what made a reconnected tab look alive and do nothing.
	 *
	 * When the wait runs out the gate opens and the socket is dropped, so the client's
	 * own retry can build a new one.
	 */
	const CONNECTION_RECOVERY_TIMEOUT_MS = 15_000;

	const waitForConnectionRecovery = async (): Promise<void> => {
		while (connectionRecovery?.blocked) {
			await connectionRecovery.gate;
		}
	};

	const clearPendingLive = (): void => {
		if (attachTimer) clearTimeout(attachTimer);
		attachTimer = null;
		pendingLive?.resolve();
		pendingLive = null;
	};
	const invalidateHistory = (sessionId: string): void => {
		historyTokens.set(sessionId, (historyTokens.get(sessionId) ?? 0) + 1);
		const pending = historyRequests.get(sessionId);
		if (pending) pending.suppressCommit = true;
		compactedHistoryTokens.set(sessionId, (compactedHistoryTokens.get(sessionId) ?? 0) + 1);
	};
	const historyReadIsOwned = (request: HistoryRequest): boolean =>
		request.client === get().client &&
		request.epoch === connectionEpoch &&
		request.token === historyTokens.get(request.sessionId);

	const historyRequestIsCurrent = (
		sessionId: string,
		page: MessagePage,
		request: HistoryRequest,
	): boolean => {
		if (
			request.suppressCommit ||
			evictedSessions.has(sessionId) ||
			request.sessionId !== sessionId ||
			!historyReadIsOwned(request)
		)
			return false;
		const currentRevision = get().timelineRevisions[sessionId];
		if (
			request.revision !== undefined &&
			currentRevision !== undefined &&
			request.revision !== currentRevision
		)
			return false;
		if (
			page.revision !== undefined &&
			((request.revision !== undefined && page.revision !== request.revision) ||
				(currentRevision !== undefined && page.revision !== currentRevision))
		)
			return false;
		return true;
	};

	const readCompactedHistory = async (
		sessionId: string,
		fresh = false,
		before?: number,
	): Promise<CompactedMessagePage> => {
		const client = get().client;
		const revision = get().connectionRevision;
		if (!client) throw new Error("not connected");
		const token = (compactedHistoryTokens.get(sessionId) ?? 0) + 1;
		compactedHistoryTokens.set(sessionId, token);
		const page = await client.send<CompactedMessagePage>({
			command: "getCompactedMessages",
			sessionId,
			...(before !== undefined ? { before } : {}),
		});
		if (
			!connectionIsCurrent(client, revision) ||
			token !== compactedHistoryTokens.get(sessionId) ||
			evictedSessions.has(sessionId)
		)
			return page;
		set((state) => {
			const held = state.compactedHistory[sessionId]?.messages ?? [];
			const merged = fresh
				? page.messages
				: [
						...new Map(
							[...held, ...page.messages].map((message) => [message.id, message]),
						).values(),
					];
			merged.sort((left, right) => left.index - right.index);
			const activeHasOlder = state.activeHasOlder[sessionId] === true;
			return {
				compactedHistory: {
					...state.compactedHistory,
					[sessionId]: { messages: merged, hasOlder: page.hasOlder, loaded: true },
				},
				hasOlder: { ...state.hasOlder, [sessionId]: activeHasOlder || page.hasOlder },
			};
		});
		return page;
	};

	/**
	 * Commit a fresh page by replacing old messages. Merge an older page into its
	 * baseline. Replay accepted events that arrived during the read.
	 */
	const commitHistoryPage = (
		sessionId: string,
		page: MessagePage,
		request: HistoryRequest,
	): void => {
		if (!historyRequestIsCurrent(sessionId, page, request)) return;
		const state = get();
		const revision = page.revision ?? request.revision ?? state.timelineRevisions[sessionId];
		const replacing = request.fresh && request.anchor === undefined;
		let timeline = applyHistory(request.baseline, page.messages, page.modelChanges ?? [], {
			replaceMessages: replacing,
		});
		if (revision !== undefined) {
			timeline = replayEventsAfter(
				timeline,
				state.sessionEventLog[sessionId] ?? [],
				request.eventOrdinal,
				revision,
				page.sequence,
				request.eventSequence,
			);
		}
		{
			const before = timelineFor(state.timelines, sessionId).order;
			const after = timeline.order;
			const beforeSet = new Set(before);
			const afterSet = new Set(after);
			trace("history.commit", {
				sessionId: sessionId.slice(0, 8),
				replacing,
				anchor: request.anchor ?? null,
				pageMessages: page.messages.length,
				pageRevision: page.revision ?? null,
				pageSequence: page.sequence,
				before: before.length,
				after: after.length,
				dropped: before.filter((id) => !afterSet.has(id)),
				added: after.filter((id) => !beforeSet.has(id)),
				replayedLog: (state.sessionEventLog[sessionId] ?? []).length,
				desynced: timeline.desynced,
			});
		}
		let committed = false;
		set((current) => {
			if (!historyRequestIsCurrent(sessionId, page, request)) return current;
			committed = true;
			const errors = { ...current.errors };
			delete errors[sessionId];
			const persistedModels = { ...current.persistedModels };
			if (page.persistedModel !== undefined) {
				if (page.persistedModel) persistedModels[sessionId] = page.persistedModel;
				else delete persistedModels[sessionId];
			}
			const historyAgentRuns =
				page.agentRuns === undefined
					? current.historyAgentRuns
					: { ...current.historyAgentRuns, [sessionId]: page.agentRuns };
			const currentStreaming = current.timelines[sessionId]?.streaming;
			const committedTimeline =
				currentStreaming === undefined || currentStreaming === timeline.streaming
					? timeline
					: { ...timeline, streaming: currentStreaming };
			staleHistory.delete(sessionId);
			// A read that began before a copy was drawn builds on nothing, so it replaces it too.
			if (request.anchor === undefined) cachedOnly.delete(sessionId);
			/*
			 * The compacted page is not dropped for a replace. It was, and the re-read
			 * that follows an attach then took the pre-compaction half of the transcript
			 * off screen for a round trip before putting back what it already had. A real
			 * compaction resets the timeline, which clears this explicitly.
			 */
			const compactedHistory = current.compactedHistory;
			const compactedHasOlder = current.compactedHistory[sessionId]?.hasOlder === true;
			return {
				timelines: { ...current.timelines, [sessionId]: committedTimeline },
				timelineRevisions: {
					...current.timelineRevisions,
					...(revision !== undefined ? { [sessionId]: revision } : {}),
				},
				activeHasOlder: { ...current.activeHasOlder, [sessionId]: page.hasOlder },
				compactedHistory,
				hasOlder: {
					...current.hasOlder,
					[sessionId]: page.hasOlder || compactedHasOlder,
				},
				...(request.anchor === undefined
					? { historyLoaded: { ...current.historyLoaded, [sessionId]: true } }
					: {}),
				persistedModels,
				historyAgentRuns,
				errors,
			};
		});
		// Test doubles hand in a bare `send`; a page from one of those has no cursor to move.
		if (committed && page.revision !== undefined && get().client === request.client) {
			request.client.advanceSessionCursor?.(sessionId, page.revision, page.sequence);
		}
		if (committed) saveCachedTranscript(sessionId);
	};
	const observeClient = (client: MicaClient | null): void => {
		if (client === observedClient) return;
		observedClient = client;
		connectionRecovery?.release();
		connectionRecovery = null;
		connectionEpoch += 1;
		clearPendingLive();
		ownedServerSubscription = null;
		historyRequests.clear();
		warmRequests.clear();
		historySyncedForSubscription.clear();
		historyTokens.clear();
		compactedHistoryTokens.clear();
		resetRevisions.clear();
		staleHistory.clear();
		cachedOnly.clear();
		followed.clear();
		nextEventOrdinal = 0;
		activityEventOrdinals.clear();
		nextActivityEventOrdinal = 0;
		nextArchiveEventOrdinal = 0;
		nextUnseenResultEventOrdinal = 0;
		unseenResultEventOrdinals.clear();
		archiveEventOrdinals.clear();
		nextGitHubLinksOrdinal = 0;
		gitHubLinksEvents.clear();
		nextAwaitingEventOrdinal = 0;
		awaitingEventOrdinals.clear();
		modelRequests.clear();
		providerAuthToken += 1;
		directoryModelToken += 1;
		directoryModelScope = undefined;
		clearActiveWorkStatsLoads();
		settingsToken += 1;
		set({
			subscribedSessionId: null,
			timelineRevisions: {},
			sessionEventLog: {},
			hiddenModels: [],
			providerAuth: [],
			providerAuthLoading: false,
			providerAuthError: null,
			providerAuthLogin: null,
			modelSwitching: {},
			newSessionCwd: undefined,
			newSessionModels: [],
			newSessionCommands: [],
			newSessionDefaultModel: undefined,
			newSessionDefaultThinkingLevel: undefined,
			serviceDefinitions: {},
			serviceDefinitionLoading: {},
			serviceDefinitionErrors: {},
			branchPoints: {},
			actionRuns: {},
			settings: null,
			settingsCwd: null,
			settingsError: null,
		});
	};

	const isStaleCursor = (error: unknown): boolean =>
		error instanceof CommandError && error.protocolError.code === "stale_cursor";

	const readHistory = (
		sessionId: string,
		fresh = false,
		before?: number,
		staleRestarted = false,
	): Promise<MessagePage> => {
		if (cachedOnly.has(sessionId) && before === undefined) fresh = true;
		const existing = historyRequests.get(sessionId);
		if (existing) {
			if (!fresh || (existing.fresh && !existing.suppressCommit)) return existing.promise;
			if (existing.queuedFresh) return existing.queuedFresh;
			existing.suppressCommit = true;
			const retry = () => {
				if (evictedSessions.has(sessionId)) return existing.promise;
				if (existing.client !== get().client || existing.epoch !== connectionEpoch)
					throw new Error("history request invalidated");
				if (historyRequests.get(sessionId) === existing) historyRequests.delete(sessionId);
				return readHistory(sessionId, true);
			};
			existing.queuedFresh = existing.promise.then(retry, retry);
			return existing.queuedFresh;
		}

		const client = get().client;
		if (!client) return Promise.reject(new Error("not connected"));
		const token = (historyTokens.get(sessionId) ?? 0) + 1;
		historyTokens.set(sessionId, token);
		const baseline = timelineFor(get().timelines, sessionId);
		const log = get().sessionEventLog[sessionId] ?? [];
		const eventOrdinal = Math.max(nextEventOrdinal, ...log.map((entry) => entry.ordinal), 0);
		const requestRevision = get().timelineRevisions[sessionId];
		/*
		 * The journal position now, so events that name no message can be replayed from
		 * here rather than from the page's own position. Only events of this revision
		 * count; an older one says nothing about where this revision has reached.
		 */
		const eventSequence = Math.max(
			0,
			...log
				.filter((entry) => !entry.snapshot && entry.revision === requestRevision)
				.map((entry) => entry.sequence),
		);
		const request: HistoryRequest = {
			fresh,
			token,
			epoch: connectionEpoch,
			client,
			sessionId,
			revision: requestRevision,
			baseline,
			eventOrdinal,
			eventSequence,
			anchor: before,
			suppressCommit: false,
			staleRestarted,
			promise: Promise.resolve({
				revision: "",
				sequence: 0,
				messages: [],
				hasOlder: false,
				totalMessages: 0,
			}),
		};
		const promise = client
			.send<MessagePage>({
				command: "getMessages",
				sessionId,
				...(before !== undefined ? { before } : {}),
			})
			.then(async (page) => {
				commitHistoryPage(sessionId, page, request);
				if (
					!page.hasOlder &&
					historyRequestIsCurrent(sessionId, page, request) &&
					get().compactedHistory[sessionId]?.loaded !== true
				)
					await readCompactedHistory(sessionId, true).catch(() => undefined);
				return page;
			})
			.catch((error) => {
				if (
					isStaleCursor(error) &&
					!request.staleRestarted &&
					!request.suppressCommit &&
					historyReadIsOwned(request)
				) {
					request.staleRestarted = true;
					request.suppressCommit = true;
					if (historyRequests.get(sessionId) === request) historyRequests.delete(sessionId);
					request.queuedFresh = readHistory(sessionId, true, undefined, true);
					return request.queuedFresh;
				}
				if (!isStaleCursor(error) && historyReadIsOwned(request) && !request.suppressCommit) {
					set((state) => ({
						errors: { ...state.errors, [sessionId]: asProtocolError(error) },
					}));
				}
				throw error;
			})
			.finally(() => {
				if (historyRequests.get(sessionId) === request) historyRequests.delete(sessionId);
			});
		request.promise = promise;
		historyRequests.set(sessionId, request);
		return promise;
	};
	const loadBranchPointsFor = async (sessionId: string, client: MicaClient): Promise<void> => {
		const revision = get().connectionRevision;
		try {
			const points = await client.send<BranchPoint[]>({ command: "getBranchPoints", sessionId });
			if (!connectionIsCurrent(client, revision) || evictedSessions.has(sessionId)) return;
			set((state) => ({ branchPoints: { ...state.branchPoints, [sessionId]: points } }));
		} catch {
			// Branch controls are optional. Keep history usable when no points are available.
		}
	};

	const applyPlan = (sessionId: string, plan: PlanState): void => {
		const approval =
			plan.awaitingApproval && plan.content !== undefined
				? {
						approvalId: plan.awaitingApproval.approvalId,
						title: plan.awaitingApproval.title,
						planContent: plan.content,
					}
				: undefined;
		set((state) => {
			const planApprovals = { ...state.planApprovals };
			if (approval) planApprovals[sessionId] = approval;
			else delete planApprovals[sessionId];
			return {
				plans: { ...state.plans, [sessionId]: plan },
				planApprovals,
			};
		});
	};
	const readPlanFor = async (
		sessionId: string,
		client: MicaClient,
		revision: number,
		epoch: number,
		token: number,
	): Promise<PlanState | undefined> => {
		const plan = await client.send<PlanState>({ command: "getPlan", sessionId });
		if (!planRequestIsCurrent(sessionId, client, revision, epoch, token)) return undefined;
		applyPlan(sessionId, plan);
		return plan;
	};
	const loadPlanFor = async (sessionId: string, client: MicaClient): Promise<void> => {
		const revision = get().connectionRevision;
		const epoch = connectionEpoch;
		const token = nextPlanToken(sessionId);
		try {
			await readPlanFor(sessionId, client, revision, epoch, token);
		} catch {
			// PlanView keeps its retained document and exposes its own retry.
		}
	};

	const loadModelsFor = (
		sessionId: string,
		client: MicaClient,
		force = false,
	): Promise<ModelInfo[]> => {
		const revision = get().connectionRevision;
		const existing = modelRequests.get(sessionId);
		if (existing?.client === client && existing.revision === revision && !force)
			return existing.promise;
		if (existing) modelRequests.delete(sessionId);

		const cached = get().models[sessionId];
		const hasCached = Object.hasOwn(get().models, sessionId);
		if (!force && hasCached && get().modelLoadStates[sessionId] === "ready") {
			return Promise.resolve(cached ?? []);
		}

		set((state) => ({
			modelLoadStates: {
				...state.modelLoadStates,
				[sessionId]: hasCached ? "refreshing" : "loading",
			},
		}));

		const request = { client, revision } as ModelRequest;
		let response: Promise<ModelInfo[] | ModelCatalogResult>;
		try {
			response = client.send<ModelInfo[] | ModelCatalogResult>({
				command: "listModels",
				sessionId,
			});
		} catch (error) {
			response = Promise.reject(error);
		}
		const promise = response
			.then((payload) => {
				const result = Array.isArray(payload)
					? { models: payload, status: "ready" as const, hidden: undefined }
					: payload;
				if (modelRequests.get(sessionId) !== request || !connectionIsCurrent(client, revision))
					return result.models;
				set((state) => ({
					hiddenModels: result.hidden ?? state.hiddenModels,
					models: { ...state.models, [sessionId]: result.models },
					modelLoadStates: {
						...state.modelLoadStates,
						[sessionId]:
							result.status === "failed"
								? "error"
								: result.status === "refreshing"
									? "refreshing"
									: "ready",
					},
				}));
				return result.models;
			})
			.catch((error) => {
				if (modelRequests.get(sessionId) === request && connectionIsCurrent(client, revision)) {
					set((state) => ({
						errors: { ...state.errors, [sessionId]: asProtocolError(error) },
						modelLoadStates: { ...state.modelLoadStates, [sessionId]: "error" },
					}));
				}
				throw error;
			})
			.finally(() => {
				if (modelRequests.get(sessionId) === request) modelRequests.delete(sessionId);
			});
		request.promise = promise;
		modelRequests.set(sessionId, request);
		return promise;
	};
	const loadModelsForDirectory = async (
		cwd?: string,
		experience?: SessionExperience,
	): Promise<void> => {
		const client = get().client;
		const revision = get().connectionRevision;
		/*
		 * Not while the socket is down. The request would fail at once and be recorded
		 * as an error, emptying the picker; recovery asks again when the socket is
		 * open. What is held is still good, so nothing is cleared either.
		 */
		if (client && get().status !== "open") return;
		directoryModelScope = [cwd, experience];
		const token = ++directoryModelToken;
		const epoch = connectionEpoch;
		if (!client) {
			set({
				newSessionModels: [],
				newSessionDefaultModel: undefined,
				newSessionDefaultThinkingLevel: undefined,
				newSessionModelLoadState: "error",
			});
			return;
		}
		/*
		 * The list is the server's and is the same for every directory, so the held one
		 * stays put while a newer answer is fetched. Clearing it meant a request that
		 * was superseded, or answered across a reconnect, left the picker with nothing,
		 * and the composer draws the model in use whatever the list says — so an empty
		 * list read as a catalog holding exactly one model.
		 *
		 * Which model is chosen by default *is* the directory's, so that is dropped:
		 * keeping it would show the last folder's default against this one.
		 */
		set({
			newSessionDefaultModel: undefined,
			newSessionDefaultThinkingLevel: undefined,
			newSessionModelLoadState: "loading",
		});
		try {
			const result = await client.send<ModelCatalogResult>({
				command: "listModelsForDirectory",
				...(cwd !== undefined ? { cwd } : {}),
				...(experience !== undefined ? { experience } : {}),
			});
			if (
				directoryModelToken !== token ||
				connectionEpoch !== epoch ||
				!connectionIsCurrent(client, revision)
			)
				return;
			set({
				hiddenModels: result.hidden,
				newSessionModels: result.models,
				newSessionDefaultModel: result.status === "failed" ? undefined : result.defaultModel,
				newSessionDefaultThinkingLevel:
					result.status === "failed" ? undefined : result.defaultThinkingLevel,
				newSessionModelLoadState:
					result.status === "failed"
						? "error"
						: result.status === "refreshing"
							? "refreshing"
							: "ready",
			});
		} catch {
			if (
				directoryModelToken !== token ||
				connectionEpoch !== epoch ||
				!connectionIsCurrent(client, revision)
			)
				return;
			set({
				newSessionModels: [],
				newSessionDefaultModel: undefined,
				newSessionDefaultThinkingLevel: undefined,
				newSessionModelLoadState: "error",
			});
		}
	};
	const loadSettingsForDirectory = async (
		cwd: string | undefined,
		experience: SessionExperience = "code",
	): Promise<void> => {
		const client = get().client;
		const revision = get().connectionRevision;
		const token = ++settingsToken;
		const epoch = connectionEpoch;
		set({
			settings: null,
			settingsCwd: cwd ?? null,
			settingsExperience: experience,
			settingsError: null,
		});
		if (!client) {
			set({ settingsError: "not connected" });
			return;
		}
		/*
		 * An answer that arrives too late is dropped, and which kind of "too late" it is
		 * decides whether anybody hears about it.
		 *
		 * A newer request owning the slot is ordinary: that one fills the panel, so this
		 * one leaves quietly. A connection that went away underneath it is not — the
		 * panel was cleared before the request went out, nothing else is coming, and
		 * saying nothing left it reading "Loading settings…" until something unrelated
		 * happened to reload it.
		 */
		const abandoned = (): boolean =>
			!connectionIsCurrent(client, revision) || connectionEpoch !== epoch;
		try {
			const snapshot = await client.send<SettingsSnapshot>({
				command: "getSettingsForDirectory",
				...(cwd !== undefined ? { cwd } : {}),
				...(experience === "chat" ? { experience } : {}),
			});
			if (settingsToken !== token) return;
			if (get().settingsCwd !== (cwd ?? null) || get().settingsExperience !== experience) return;
			if (abandoned()) {
				set({ settingsError: "The connection dropped while settings were loading." });
				return;
			}
			set({ settings: snapshot, settingsError: null });
		} catch (error) {
			if (settingsToken !== token) return;
			if (get().settingsCwd !== (cwd ?? null) || get().settingsExperience !== experience) return;
			if (abandoned()) {
				set({ settingsError: "The connection dropped while settings were loading." });
				return;
			}
			set({ settingsError: asProtocolError(error).message });
		}
	};

	/**
	 * Fetch the slash commands a folder offers, for the new-session composer.
	 *
	 * Thrown on rather than written onto anything, like the session-scoped read below.
	 * The list is cleared first: showing the previous folder's skills under a newly
	 * picked folder would be worse than showing none.
	 */
	const loadCommandsForDirectory = async (cwd: string): Promise<void> => {
		const client = get().client;
		const revision = get().connectionRevision;
		if (!client) return;
		const commands = await client.send<SlashCommand[]>({
			command: "listCommandsForDirectory",
			cwd,
		});
		if (!connectionIsCurrent(client, revision) || get().newSessionCwd !== cwd) return;
		set({ newSessionCommands: commands });
	};

	const loadNewSessionDataForDirectory = async (cwd: string): Promise<void> => {
		set({
			newSessionCwd: cwd,
			newSessionCommands: [],
			settings: null,
			settingsCwd: null,
			settingsError: null,
		});
		await Promise.all([
			loadModelsForDirectory(cwd),
			loadSettingsForDirectory(cwd),
			// Best effort: an empty palette must not fail the whole screen.
			loadCommandsForDirectory(cwd).catch(() => undefined),
		]);
	};

	/**
	 * Fetch one session's slash commands.
	 *
	 * A failure is thrown, never written onto the session. omp runs one ordinary command
	 * at a time and a `/skill:…` turn holds that queue for its whole turn, so a read
	 * issued mid-turn simply waits out its deadline. That is a palette that has not
	 * filled in yet, not a session that has gone wrong, and a red banner reading
	 * "Timeout waiting for response to get_available_commands" said the opposite. The
	 * background callers swallow it and the palette shows its own state.
	 */
	const loadCommandsFor = async (
		sessionId: string,
		client: MicaClient,
	): Promise<SlashCommand[]> => {
		if (get().sessions.find((session) => session.id === sessionId)?.experience === "chat")
			return [];
		const revision = get().connectionRevision;
		const commands = await client.send<SlashCommand[]>({ command: "listCommands", sessionId });
		if (!connectionIsCurrent(client, revision)) return [];
		set((state) => ({ commands: { ...state.commands, [sessionId]: commands } }));
		return commands;
	};
	const loadServiceDefinitionsFor = async (
		sessionId: string,
		client: MicaClient,
	): Promise<ServiceDefinition[]> => {
		const session = get().sessions.find(({ id }) => id === sessionId);
		// Saved commands run on the server, where a session on a PC does not work.
		if (session?.experience === "chat" || session?.target) return [];
		const revision = get().connectionRevision;
		set((state) => {
			const errors = { ...state.serviceDefinitionErrors };
			delete errors[sessionId];
			return {
				serviceDefinitionLoading: { ...state.serviceDefinitionLoading, [sessionId]: true },
				serviceDefinitionErrors: errors,
			};
		});
		try {
			const result = ServiceDefinitionsResultSchema.parse(
				await client.send({ command: "listServiceDefinitions", sessionId }),
			);
			if (!connectionIsCurrent(client, revision)) return [];
			set((state) => ({
				serviceDefinitions: { ...state.serviceDefinitions, [sessionId]: result.definitions },
				serviceDefinitionLoading: { ...state.serviceDefinitionLoading, [sessionId]: false },
			}));
			return result.definitions;
		} catch (error) {
			if (!connectionIsCurrent(client, revision)) throw error;
			set((state) => ({
				serviceDefinitionLoading: { ...state.serviceDefinitionLoading, [sessionId]: false },
				serviceDefinitionErrors: {
					...state.serviceDefinitionErrors,
					[sessionId]: asProtocolError(error),
				},
			}));
			throw error;
		}
	};
	const bestEffortUnsubscribe = async (
		sessionId: string,
		client: MicaClient,
		epoch: number,
	): Promise<void> => {
		const revision = get().connectionRevision;
		if (
			epoch !== connectionEpoch ||
			get().status !== "open" ||
			!connectionIsCurrent(client, revision)
		)
			return;
		followed.delete(sessionId);
		await client.send({ command: "unsubscribe", sessionId }).catch(() => undefined);
	};

	/**
	 * Stop watching a session, and keep following it if an agent is still attached.
	 *
	 * Unsubscribing outright is what split a background session in two: its events were
	 * no longer seen, so the copy held here fell behind and coming back to it rebuilt
	 * the transcript from a history read. A follower sees every event, so the copy stays
	 * the truth. A follow the server declines (no agent any more) falls back to leaving.
	 */
	const unsubscribeNow = async (
		sessionId: string,
		client: MicaClient,
		epoch: number,
		follow = true,
	): Promise<void> => {
		const revision = get().connectionRevision;
		historySyncedForSubscription.delete(sessionId);
		if (get().subscribedSessionId === sessionId && connectionIsCurrent(client, revision))
			set({ subscribedSessionId: null });
		if (
			epoch !== connectionEpoch ||
			get().status !== "open" ||
			!connectionIsCurrent(client, revision)
		)
			return;
		if (
			follow &&
			get().attachments[sessionId] === "attached" &&
			get().historyLoaded[sessionId] === true
		) {
			const result = await client
				.send<{ subscribed?: boolean }>({ command: "subscribe", sessionId, passive: true })
				.catch(() => ({ subscribed: false }));
			if (result.subscribed !== false && epoch === connectionEpoch) {
				followed.add(sessionId);
				return;
			}
		}
		followed.delete(sessionId);
		try {
			await client.send({ command: "unsubscribe", sessionId });
		} catch (error) {
			if (!connectionIsCurrent(client, revision)) return;
			set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
		}
	};

	/**
	 * Follow a session that started working while nobody here watched it.
	 *
	 * Only one whose transcript is already held: following a session never opened here
	 * would build half a timeline for nothing, since opening it reads the page anyway.
	 * The subscription goes first and the read second, so the read and the events after
	 * it share one journal and the gap before the follow is filled by the page.
	 */
	const followSession = async (sessionId: string): Promise<void> => {
		const client = get().client;
		if (!client || get().status !== "open" || get().historyLoaded[sessionId] !== true) return;
		const epoch = connectionEpoch;
		const revision = get().connectionRevision;
		const started = await queueLive(async () => {
			if (get().subscribedSessionId === sessionId || followed.has(sessionId)) return false;
			if (epoch !== connectionEpoch || !connectionIsCurrent(client, revision)) return false;
			const result = await client
				.send<{ subscribed?: boolean }>({ command: "subscribe", sessionId, passive: true })
				.catch(() => ({ subscribed: false }));
			if (result.subscribed === false || epoch !== connectionEpoch) return false;
			followed.add(sessionId);
			return true;
		});
		if (started && !historyIsCurrent(sessionId, false))
			await readHistory(sessionId, true).catch(() => undefined);
	};

	/** A followed session lost its agent, so there is nothing left to follow. */
	const unfollowSession = (sessionId: string): void => {
		if (!followed.has(sessionId)) return;
		const client = get().client;
		const epoch = connectionEpoch;
		if (!client) {
			followed.delete(sessionId);
			return;
		}
		void queueLive(async () => {
			if (!followed.has(sessionId) || get().subscribedSessionId === sessionId) return;
			await bestEffortUnsubscribe(sessionId, client, epoch);
		});
	};

	const evictRetainedTranscripts = (): void => {
		const state = get();
		const candidates = [...new Set([...Object.keys(state.timelines), ...viewedSessions])].filter(
			(id) =>
				id !== state.selectedSessionId &&
				id !== state.subscribedSessionId &&
				!state.timelines[id]?.streaming &&
				!state.activity[id] &&
				!state.outgoing[id]?.length &&
				!state.queued[id]?.length &&
				!state.asks[id] &&
				!state.timelines[id]?.approvals.length &&
				!state.planApprovals[id] &&
				!warmRequests.has(id),
		);
		const viewOrder = [...viewedSessions];
		candidates.sort((a, b) => viewOrder.indexOf(a) - viewOrder.indexOf(b));
		for (const id of candidates.slice(0, Math.max(0, candidates.length - RETAINED_TRANSCRIPTS))) {
			unfollowSession(id);
			invalidateHistory(id);
			historyRequests.delete(id);
			historySyncedForSubscription.delete(id);
			resetRevisions.delete(id);
			staleHistory.delete(id);
			viewedSessions.delete(id);
			evictedSessions.add(id);
			set((current) => {
				const patch: Partial<Store> = {};
				for (const key of [
					"timelines",
					"historyLoaded",
					"timelineRevisions",
					"sessionEventLog",
					"compactedHistory",
					"hasOlder",
					"activeHasOlder",
					"historyAgentRuns",
					"branchPoints",
					"sessionLoadStates",
				] as const) {
					const entries = { ...current[key] };
					delete entries[id];
					Object.assign(patch, { [key]: entries });
				}
				return patch;
			});
		}
	};

	const releaseSubscription = async (sessionId?: string, follow = true): Promise<void> => {
		const target = sessionId ?? get().subscribedSessionId;
		const client = get().client;
		const epoch = connectionEpoch;
		if (!target || !client) {
			if (!target) return;
			historySyncedForSubscription.delete(target);
			if (get().subscribedSessionId === target) set({ subscribedSessionId: null });
			return;
		}
		await queueLive(() => unsubscribeNow(target, client, epoch, follow));
	};

	const subscribeNow = async (
		sessionId: string,
		onlyIfRunning: boolean,
		generation?: number,
	): Promise<{ subscribed: boolean; state?: SessionState }> => {
		const client = get().client;
		const revision = get().connectionRevision;
		const epoch = connectionEpoch;
		return queueLive(async () => {
			if (epoch !== connectionEpoch || (client && !connectionIsCurrent(client, revision)))
				return { subscribed: false };
			if (!client) throw new Error("not connected");
			if (generation !== undefined && !isCurrent(sessionId, generation))
				return { subscribed: false };
			const previous = get().subscribedSessionId;
			if (previous && previous !== sessionId) await unsubscribeNow(previous, client, epoch);
			if (epoch !== connectionEpoch || !connectionIsCurrent(client, revision))
				return { subscribed: false };
			if (get().subscribedSessionId === sessionId) return { subscribed: true };

			let result: { subscribed?: boolean; state?: SessionState };
			try {
				result = await client.send<{ subscribed?: boolean; state?: SessionState }>({
					command: "subscribe",
					sessionId,
					...(onlyIfRunning ? { onlyIfRunning: true } : {}),
				});
			} catch (error) {
				await bestEffortUnsubscribe(sessionId, client, epoch);
				throw error;
			}
			if (result.subscribed === false) return { subscribed: false };
			if (
				epoch !== connectionEpoch ||
				!connectionIsCurrent(client, revision) ||
				(generation !== undefined && !isCurrent(sessionId, generation))
			) {
				await bestEffortUnsubscribe(sessionId, client, epoch);
				return { subscribed: false };
			}
			let subscribedState: SessionState | undefined;
			set((state) => {
				subscribedState = result.state
					? mergeSessionState(state.states[sessionId], result.state)
					: undefined;
				return {
					subscribedSessionId: sessionId,
					attachments: { ...state.attachments, [sessionId]: "attached" },
					...(subscribedState
						? {
								states: { ...state.states, [sessionId]: subscribedState },
								...withServerQueue(state, sessionId, subscribedState.queuedMessages),
							}
						: {}),
				};
			});
			followed.delete(sessionId);
			return { subscribed: true, ...(subscribedState ? { state: subscribedState } : {}) };
		});
	};

	const reconcileLive = async (
		sessionId: string,
		generation: number,
		onlyIfRunning: boolean,
	): Promise<boolean> => {
		if (!isCurrent(sessionId, generation)) return false;
		const client = get().client;
		const epoch = connectionEpoch;
		const revision = get().connectionRevision;
		const selectionIsCurrent = () =>
			isCurrent(sessionId, generation) &&
			epoch === connectionEpoch &&
			client !== null &&
			connectionIsCurrent(client, revision);
		setLoadState(sessionId, generation, "connecting");
		try {
			if (get().subscribedSessionId === sessionId) {
				if (client && !hasSyncedSubscriptionHistory(sessionId, client)) {
					await readHistory(sessionId, true);
					if (!selectionIsCurrent()) return false;
					markSubscriptionHistorySynced(sessionId, client, epoch, revision);
				}
				if (client && get().modelLoadStates[sessionId] === undefined) {
					void loadModelsFor(sessionId, client).catch(() => undefined);
				}
				setLoadState(sessionId, generation, "ready");
				return true;
			}

			const result = await subscribeNow(sessionId, onlyIfRunning, generation);
			if (!selectionIsCurrent()) return false;
			if (!result.subscribed) {
				/*
				 * Declined because the session is no longer busy — which, when we came
				 * here because it *was*, means the turn finished during the attach
				 * debounce. There is no subscription to replay over, so the only way to
				 * see how it ended is to read it.
				 */
				if (!historyIsCurrent(sessionId, false)) await readHistory(sessionId, true);
				setLoadState(sessionId, generation, "ready");
				return false;
			}
			const currentClient = get().client;
			if (currentClient) {
				void loadCommandsFor(sessionId, currentClient).catch(() => undefined);
				void loadModelsFor(sessionId, currentClient).catch(() => undefined);
			}
			if (!historyIsCurrent(sessionId, false)) await readHistory(sessionId, true);
			if (currentClient) {
				markSubscriptionHistorySynced(sessionId, currentClient, epoch, revision);
				void loadBranchPointsFor(sessionId, currentClient);
			}
			setLoadState(sessionId, generation, "ready");
			return true;
		} catch (error) {
			if (!selectionIsCurrent()) return false;
			if (isStaleCursor(error)) {
				setLoadState(sessionId, generation, get().historyLoaded[sessionId] ? "ready" : "loading");
				return get().subscribedSessionId === sessionId;
			}
			set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			setLoadState(sessionId, generation, "error");
			return false;
		}
	};

	const drainLiveSelection = async (): Promise<void> => {
		const pending = pendingLive;
		pendingLive = null;
		if (!pending) return;
		try {
			if (isCurrent(pending.sessionId, pending.generation)) {
				await reconcileLive(pending.sessionId, pending.generation, pending.onlyIfRunning);
			}
		} finally {
			pending.resolve();
		}
	};

	const scheduleLiveSelection = (
		sessionId: string,
		generation: number,
		immediate: boolean,
		onlyIfRunning: boolean,
	): Promise<void> => {
		clearPendingLive();
		const promise = new Promise<void>((resolve) => {
			pendingLive = { sessionId, generation, onlyIfRunning, resolve };
		});
		if (immediate) {
			void drainLiveSelection();
		} else {
			attachTimer = setTimeout(() => {
				attachTimer = null;
				void drainLiveSelection();
			}, SESSION_ATTACH_DEBOUNCE_MS);
		}
		return promise;
	};

	const resetCoordinator = (): void => {
		connectionRecovery?.release();
		connectionRecovery = null;
		selectionGeneration += 1;
		connectionEpoch += 1;
		historyRequests.clear();
		warmRequests.clear();
		historySyncedForSubscription.clear();
		historyTokens.clear();
		compactedHistoryTokens.clear();
		resetRevisions.clear();
		/*
		 * Every retained transcript is suspect after a drop: sessions can have moved
		 * while the socket was down, and the global events that would have said so were
		 * not delivered. Marking rather than discarding costs nothing — a mark is only
		 * acted on when that session is next opened.
		 */
		for (const sessionId of Object.keys(get().historyLoaded)) staleHistory.add(sessionId);
		followed.clear();
		clearPendingLive();
		ownedServerSubscription = null;
		modelRequests.clear();
		providerAuthToken += 1;
		settingsToken += 1;
		clearActiveWorkStatsLoads();
		const activeActionRuns = Object.fromEntries(
			Object.entries(get().actionRuns).filter(([, run]) => run?.status === "running"),
		);
		const errors = { ...get().errors };
		for (const [sessionId, error] of Object.entries(errors)) {
			if (error?.code === "stale_cursor") delete errors[sessionId];
		}
		set({
			/*
			 * Dropped with the transport's replay cursors, which the client clears on
			 * every socket close. The two describe the same thing — how far this
			 * connection got — so keeping one without the other left a log from before
			 * the drop to be replayed over a page read after it.
			 */
			sessionEventLog: {},
			sessionLoadStates: {},
			subscribedSessionId: null,
			providerAuthLoading: false,
			providerAuthError: null,
			providerAuthLogin: null,
			modelLoadStates: {},
			modelSwitching: {},
			/*
			 * The new-conversation surface keeps what it has. The model list is the
			 * server's and does not change with a reconnect; clearing it here, and
			 * marking the load idle, made the view ask again while the socket was down,
			 * which failed at once and left an empty picker until the next full reload.
			 * A load that was in flight is abandoned by the epoch check and the state
			 * says so; recovery reloads the surface once the socket is back.
			 */
			newSessionModelLoadState: get().newSessionModelLoadState === "ready" ? "ready" : "idle",
			branching: {},
			actionRuns: activeActionRuns,
			// Keep the last settings snapshot across reconnects so the settings panel does not
			// flash back to defaults while the server is unavailable.
			errors,
		});
	};

	const observeSelectedSession = async (sessionId: string): Promise<void> => {
		const generation = selectionGeneration;
		if (!isCurrent(sessionId, generation)) return;
		if (get().activity[sessionId] === true) {
			clearPendingLive();
			await reconcileLive(sessionId, generation, true);
			if (
				isCurrent(sessionId, generation) &&
				!get().historyLoaded[sessionId] &&
				get().subscribedSessionId === sessionId
			) {
				await readHistory(sessionId, true);
			}
			return;
		}
		if (!get().historyLoaded[sessionId]) {
			try {
				await readHistory(sessionId);
			} catch {
				return;
			}
		}
	};

	/**
	 * A turn finished on the session being viewed. Settle it, re-reading only if behind.
	 *
	 * This used to release the subscription, which detached the child. Every caller
	 * fires only for the selected session, so it tore down the agent for the chat the
	 * user was looking at, and the next message paid for a fresh one. The spawn itself
	 * is quick; the real cost is that the new child rebuilds the conversation and the
	 * provider's prompt cache is cold, so a long session re-processes everything.
	 *
	 * The child is still reclaimed, but the server owns that decision alone: neither
	 * unsubscribing nor closing the socket stops one, so the idle timeout is what
	 * eventually takes it.
	 */
	const finishSelectedSession = async (sessionId: string): Promise<void> => {
		const generation = selectionGeneration;
		const queuedAtStart = new Set(get().queued[sessionId] ?? []);
		clearPendingLive();
		/*
		 * A working agent is left alone — but only while there is still a transcript
		 * to leave alone.
		 *
		 * This guard is here so a re-read does not fight a live turn, and for a
		 * settle that follows an ordinary event that is right. A `transcript.reset`
		 * is not ordinary: it has just emptied the timeline and marked the history
		 * unloaded, so returning here leaves nothing on screen and nothing on its way
		 * — and the banner reads `!historyLoaded`, so it says "Loading session
		 * history" over an empty column for as long as the session lives.
		 *
		 * Compaction is the case that bites, because it resets the transcript *during*
		 * a run by definition. The one moment the re-read is mandatory was the one
		 * moment this skipped it.
		 */
		if (
			mayLeaveHistoryAlone({
				holdingTranscript: get().historyLoaded[sessionId] === true,
				busy:
					get().activity[sessionId] === true || get().actionRuns[sessionId]?.status === "running",
			})
		) {
			setLoadState(sessionId, generation, "ready");
			return;
		}
		const client = get().client;
		const epoch = connectionEpoch;
		const revision = get().connectionRevision;
		try {
			/*
			 * Not merely because the turn ended. A subscription whose history was synced
			 * has seen every event of the turn, and `message.end` carries each message
			 * whole, so the page could only repeat what is on screen, and it came back
			 * with tool results deferred, rewriting finished cards. Read only when the
			 * copy is known to be behind, or was never synced to this subscription.
			 */
			const synced = client !== null && hasSyncedSubscriptionHistory(sessionId, client);
			if (
				!historyIsCurrent(sessionId, false) ||
				(get().subscribedSessionId === sessionId && !synced)
			) {
				// A completion after an earlier read needs a page requested after the completion.
				const pendingHistory = historyRequests.get(sessionId);
				if (pendingHistory) pendingHistory.suppressCommit = true;
				await readHistory(sessionId, true);
			}
			if (get().subscribedSessionId !== sessionId) {
				setLoadState(sessionId, generation, "ready");
				return;
			}
			if (
				client &&
				queuedAtStart.size > 0 &&
				isCurrent(sessionId, generation) &&
				get().subscribedSessionId === sessionId &&
				connectionEpoch === epoch &&
				connectionIsCurrent(client, revision)
			) {
				try {
					const state = await client.send<SessionState>({ command: "getState", sessionId });
					if (
						state.queuedMessageCount === 0 &&
						isCurrent(sessionId, generation) &&
						get().subscribedSessionId === sessionId &&
						connectionEpoch === epoch &&
						connectionIsCurrent(client, revision)
					) {
						set((current) => ({
							queued: {
								...current.queued,
								[sessionId]: (current.queued[sessionId] ?? []).filter(
									(entry) => !queuedAtStart.has(entry),
								),
							},
						}));
					}
				} catch {
					// A state read is a best-effort queue reconciliation.
				}
			}
			if (client) {
				markSubscriptionHistorySynced(sessionId, client, epoch, revision);
				await loadBranchPointsFor(sessionId, client);
			}
			setLoadState(sessionId, generation, "ready");
		} catch (error) {
			if (isStaleCursor(error)) {
				setLoadState(sessionId, generation, get().historyLoaded[sessionId] ? "ready" : "loading");
				return;
			}
			set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			setLoadState(sessionId, generation, "error");
		}
	};

	const attachLiveSession = async (
		sessionId: string,
		expectedClient?: MicaClient,
		options: { speculative?: boolean; generation?: number } = {},
	): Promise<void> => {
		const speculative = options.speculative === true;
		const client = expectedClient ?? get().client;
		observeClient(client);
		if (!client || get().client !== client) throw new Error("not connected");
		// A session made live is wanted again, so its reads may commit.
		evictedSessions.delete(sessionId);
		const generation = options.generation ?? selectionGeneration;
		const revision = get().connectionRevision;
		const epoch = connectionEpoch;
		if (!speculative) setLoadState(sessionId, generation, "connecting");
		try {
			const result = await subscribeNow(sessionId, false, speculative ? generation : undefined);
			if (epoch !== connectionEpoch || !connectionIsCurrent(client, revision))
				throw new Error("connection changed");
			if (!result.subscribed) {
				if (speculative) return;
				throw new Error("the session did not attach");
			}
			/*
			 * Attaching to a session whose transcript is already held is not a reason to
			 * replace it. A fresh page rebuilds the timeline wholesale and drops the tool
			 * map with it, so the settled transcript visibly re-lays-out and lands on what
			 * it already showed. Divergence is reported, not guessed at: a turn that ran
			 * while nobody was subscribed marks the history stale, a reconnect marks every
			 * session stale, and a revision change resets and re-reads from the sync.
			 */
			if (!historyIsCurrent(sessionId, false)) await readHistory(sessionId, true);
			if (epoch !== connectionEpoch || !connectionIsCurrent(client, revision))
				throw new Error("connection changed");
			markSubscriptionHistorySynced(sessionId, client, epoch, revision);
			if (!speculative) setLoadState(sessionId, generation, "ready");
		} catch (error) {
			if (epoch !== connectionEpoch || !connectionIsCurrent(client, revision)) throw error;
			if (isStaleCursor(error)) {
				if (!speculative) {
					setLoadState(sessionId, generation, get().historyLoaded[sessionId] ? "ready" : "loading");
				}
			} else {
				if (!speculative) {
					set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
					setLoadState(sessionId, generation, "error");
				}
				throw error;
			}
		}
		if (!speculative) {
			const liveClient = get().client;
			if (liveClient) {
				void loadCommandsFor(sessionId, liveClient).catch(() => undefined);
				void loadModelsFor(sessionId, liveClient).catch(() => undefined);
			}
		}
	};

	/**
	 * A new transcript revision arrived, so the old one is no longer the truth.
	 *
	 * What that costs the reader depends on why. Branching and switching session put a
	 * *different* conversation on screen, so the column is emptied and the loading state
	 * is honest. A compaction does not: it is the same conversation, shortened, and the
	 * work above the boundary is still real and still worth reading.
	 *
	 * So compaction keeps what is on screen and re-reads underneath it. Blanking there
	 * threw the session's whole history off the screen mid-run and rebuilt it a moment
	 * later, which read as the conversation being lost and then found.
	 *
	 * The event log is cleared either way: it belongs to the revision that just ended,
	 * and replaying it over the next page would be replaying another transcript's events.
	 */
	const resetTimelineForRevision = (
		sessionId: string,
		revision: string,
		reason: "compact" | "branch" | "session-switch",
	): boolean => {
		if (resetRevisions.get(sessionId) === revision) return false;
		resetRevisions.set(sessionId, revision);
		trace("timeline.reset", { sessionId: sessionId.slice(0, 8), revision, reason });
		invalidateHistory(sessionId);
		if (resetKeepsTranscript(reason)) {
			set((state) => {
				const held = state.compactedHistory[sessionId];
				return {
					timelineRevisions: { ...state.timelineRevisions, [sessionId]: revision },
					sessionEventLog: { ...state.sessionEventLog, [sessionId]: [] },
					/*
					 * Still drawn, but stale: the compaction just moved turns out of the
					 * context and into the archive. Marked so the page read below fetches
					 * it again, or those turns would be in neither half.
					 */
					...(held
						? {
								compactedHistory: {
									...state.compactedHistory,
									[sessionId]: { ...held, loaded: false },
								},
							}
						: {}),
				};
			});
			/*
			 * The archive first, then the page. Page first would drop the newly archived
			 * turns from the live half before the archive held them, and they would blink
			 * out. Meanwhile both halves hold them, and `mergeTranscript` draws them once.
			 *
			 * Read now rather than waiting for a settle. The transcript still looks
			 * loaded, which is the point, and `mayLeaveHistoryAlone` would take that as
			 * permission to skip the read for as long as the turn runs.
			 */
			void readCompactedHistory(sessionId, true)
				.catch(() => undefined)
				.then(() => readHistory(sessionId, true))
				.catch(() => undefined);
			return true;
		}
		set((state) => {
			const compactedHistory = { ...state.compactedHistory };
			delete compactedHistory[sessionId];
			return {
				timelines: { ...state.timelines, [sessionId]: emptyTimeline() },
				timelineRevisions: { ...state.timelineRevisions, [sessionId]: revision },
				sessionEventLog: { ...state.sessionEventLog, [sessionId]: [] },
				historyLoaded: { ...state.historyLoaded, [sessionId]: false },
				activeHasOlder: { ...state.activeHasOlder, [sessionId]: false },
				compactedHistory,
				hasOlder: { ...state.hasOlder, [sessionId]: false },
				...(state.selectedSessionId === sessionId
					? { sessionLoadStates: { ...state.sessionLoadStates, [sessionId]: "loading" as const } }
					: {}),
			};
		});
		return true;
	};

	const requestSessionResync = (sessionId: string): void => {
		trace("resync", {
			sessionId: sessionId.slice(0, 8),
			stack: new Error().stack?.split("\n")[2]?.trim(),
		});
		invalidateHistory(sessionId);
		void readHistory(sessionId, true).catch(() => undefined);
	};

	/*
	 * A sync that requires a reset is not a reason to blank the transcript.
	 *
	 * The server says so whenever it cannot replay from our cursor: the journal fell
	 * more than `JOURNAL_LIMIT` frames behind while we watched something else, or it
	 * was swept idle and minted a new revision. Both are routine on coming back to a
	 * session, and neither means what is on screen is wrong, only that it is behind.
	 * Emptying the timeline here put the loading mark up and then re-entered every
	 * message the page brought back, most of them identical. The retained transcript
	 * stays up; the fresh page replaces it in place, and unchanged rows keep their
	 * identity through `stabilizeList`. A `transcript.reset` event still blanks, since
	 * a branch or revert really does change what should be shown.
	 */
	const handleSessionSync = (
		sessionId: string,
		sync: { revision: string; sequence: number; resetRequired: boolean },
	): void => {
		const currentRevision = get().timelineRevisions[sessionId];
		const changed = currentRevision !== undefined && currentRevision !== sync.revision;
		trace("session.sync", {
			sessionId: sessionId.slice(0, 8),
			resetRequired: sync.resetRequired,
			changed,
			hadRevision: currentRevision !== undefined,
		});
		if (sync.resetRequired || changed || currentRevision === undefined) {
			invalidateHistory(sessionId);
			if (sync.resetRequired) staleHistory.add(sessionId);
			set((state) => ({
				timelineRevisions: { ...state.timelineRevisions, [sessionId]: sync.revision },
				...(sync.resetRequired
					? { sessionEventLog: { ...state.sessionEventLog, [sessionId]: [] } }
					: {}),
			}));
		}
		if (sync.resetRequired || changed) {
			const client = get().client;
			const epoch = connectionEpoch;
			queueMicrotask(() => {
				if (client && client === get().client && epoch === connectionEpoch)
					void readHistory(sessionId, true).catch(() => undefined);
			});
		}
	};
	const ensureLiveSession = (sessionId: string, expectedClient?: MicaClient): Promise<void> => {
		const recovery = connectionRecovery;
		if (recovery?.blocked) {
			return recovery.gate.then(() => {
				if (expectedClient && get().client !== expectedClient)
					throw new Error("connection changed");
				return ensureLiveSession(sessionId, expectedClient);
			});
		}
		const client = expectedClient ?? get().client;
		if (client !== observedClient) warmRequests.clear();
		if (client && hasSyncedSubscriptionHistory(sessionId, client)) return Promise.resolve();
		const pending = warmRequests.get(sessionId);
		if (pending) {
			return pending.then(
				() =>
					client && hasSyncedSubscriptionHistory(sessionId, client)
						? undefined
						: attachLiveSession(sessionId, expectedClient),
				() => attachLiveSession(sessionId, expectedClient),
			);
		}
		return attachLiveSession(sessionId, expectedClient);
	};

	const warmSession = (sessionId: string): Promise<void> => {
		const recovery = connectionRecovery;
		if (recovery?.blocked) return recovery.gate.then(() => warmSession(sessionId));
		const client = get().client;
		if (
			!client ||
			get().status !== "open" ||
			get().selectedSessionId !== sessionId ||
			get().subscribedSessionId === sessionId
		)
			return Promise.resolve();
		if (client !== observedClient) warmRequests.clear();
		const pending = warmRequests.get(sessionId);
		if (pending) return pending;
		const request = attachLiveSession(sessionId, client, {
			speculative: true,
			generation: selectionGeneration,
		});
		warmRequests.set(sessionId, request);
		const clear = (): void => {
			if (warmRequests.get(sessionId) === request) warmRequests.delete(sessionId);
		};
		request.then(clear, clear);
		return request;
	};
	const bootstrapNewSession = async (): Promise<void> => {
		const client = get().client;
		observeClient(client);
		if (!client) return;
		const epoch = connectionEpoch;
		try {
			const connectionId = get().activeConnection?.id;
			const path = connectionId
				? await safeStorage().getItem(`mica.last-session-folder.${connectionId}`)
				: null;
			const listing = await client
				.send<DirectoryListing>({ command: "listDirectories", ...(path ? { path } : {}) })
				.catch((error) => {
					if (!path) throw error;
					return client.send<DirectoryListing>({ command: "listDirectories" });
				});
			if (connectionEpoch !== epoch || get().client !== client) return;
			if (readExperience() === "chat") return;
			if (get().newSessionCwd) return;
			await loadNewSessionDataForDirectory(listing.path);
		} catch {
			if (connectionEpoch !== epoch || get().client !== client) return;
			if (readExperience() === "chat") return;
			if (get().newSessionCwd) return;
			set({
				newSessionCwd: undefined,
				newSessionModels: [],
				newSessionCommands: [],
				settings: null,
				settingsCwd: null,
				settingsError: null,
			});
		}
	};
	const clearServerState = (): void => {
		resetCoordinator();
		set({
			currentDeviceId: null,
			devicesLoading: false,
			devicesError: null,
			sessions: [],
			pcHosts: [],
			pcAccess: {},
			githubLogin: null,
			serverUpdate: null,
			thisPc: null,
			thisPcError: null,
			githubWatches: {},
			sessionsError: null,
			sessionsLoaded: false,
			skippedProjects: 0,
			selectedSessionId: null,
			historyLoaded: {},
			timelineRevisions: {},
			sessionEventLog: {},
			sessionLoadStates: {},
			subscribedSessionId: null,
			timelines: {},
			attachments: {},
			fileStatuses: {},
			states: {},
			persistedModels: {},
			historyAgentRuns: {},
			errors: {},
			extensionNotices: {},
			mcpStatus: {},
			mcpLog: {},
			activeHasOlder: {},
			compactedHistory: {},
			pending: {},
			branching: {},
			outgoing: {},
			queued: {},
			asks: {},
			hasOlder: {},
			activity: {},
			awaiting: {},
			unseenSessionResults: {},
			archivedSessionIds: [],
			sessionFolders: [],
			projects: [],
			loadingOlder: false,
			providerAuth: [],
			providerAuthLogin: null,
			providerAuthLoading: false,
			providerAuthError: null,
			models: {},
			modelLoadStates: {},
			newSessionModels: [],
			newSessionCommands: [],
			newSessionCwd: undefined,
			newSessionDefaultModel: undefined,
			newSessionDefaultThinkingLevel: undefined,
			newSessionModelLoadState: "idle",
			modelSwitching: {},
			stats: {},
			commands: {},
			branchPoints: {},
			actionRuns: {},
			plans: {},
			planFilePaths: {},
			planApprovals: {},
			planExecutionTransition: null,
			planModelRoles: {},
			settings: null,
			settingsCwd: null,
			settingsError: null,
			restoredDraft: null,
			returnedMessage: null,
		});
	};
	const loadSessions = async (isCurrent: () => boolean): Promise<void> => {
		const client = get().client;
		const revision = get().connectionRevision;
		observeClient(client);
		if (!client) return;
		const epoch = connectionEpoch;
		const activityEventOrdinal = nextActivityEventOrdinal;
		const archiveEventOrdinal = nextArchiveEventOrdinal;
		const requestedFolderEvents = folderEvents;
		const gitHubLinksOrdinal = nextGitHubLinksOrdinal;
		const awaitingEventOrdinal = nextAwaitingEventOrdinal;
		const unseenResultEventOrdinal = nextUnseenResultEventOrdinal;
		try {
			const result = await client.send<SessionListResult>({ command: "listSessions" });
			if (!isCurrent() || epoch !== connectionEpoch || !connectionIsCurrent(client, revision))
				return;
			const snapshotActiveSessionIds = result.streamingSessionIds ?? [];
			const snapshotArchivedSessionIds = new Set(result.archivedSessionIds ?? []);
			const sessionIds = new Set(result.sessions.map((session) => session.id));
			const snapshotUnseenSessionResults = Object.fromEntries(
				Object.entries(result.unseenSessionResults ?? {}).filter(([sessionId]) =>
					sessionIds.has(sessionId),
				),
			);
			for (const [sessionId, event] of archiveEventOrdinals) {
				if (event.ordinal <= archiveEventOrdinal) continue;
				if (event.archived) snapshotArchivedSessionIds.add(sessionId);
				else snapshotArchivedSessionIds.delete(sessionId);
			}
			const listFolders =
				requestedFolderEvents === folderEvents ? (result.sessionFolders ?? []) : undefined;
			if (listFolders) confirmedFolders = { revision, folders: listFolders };
			set((state) => {
				const activeSessionIds = new Set(snapshotActiveSessionIds);
				for (const [sessionId, ordinal] of activityEventOrdinals) {
					if (ordinal <= activityEventOrdinal) continue;
					if (state.activity[sessionId]) activeSessionIds.add(sessionId);
					else activeSessionIds.delete(sessionId);
				}
				const awaiting = Object.fromEntries(
					(result.awaitingSessionIds ?? []).map((id) => [id, true]),
				);
				for (const [sessionId, ordinal] of awaitingEventOrdinals) {
					if (ordinal > awaitingEventOrdinal)
						awaiting[sessionId] = state.awaiting[sessionId] === true;
				}
				const unseenSessionResults = { ...snapshotUnseenSessionResults };
				for (const [sessionId, ordinal] of unseenResultEventOrdinals) {
					if (ordinal <= unseenResultEventOrdinal) continue;
					const current = state.unseenSessionResults[sessionId];
					if (current !== undefined) unseenSessionResults[sessionId] = current;
					else delete unseenSessionResults[sessionId];
				}
				return {
					sessions: result.sessions.map((session) => {
						const update = gitHubLinksEvents.get(session.id);
						return update && update.ordinal > gitHubLinksOrdinal
							? { ...session, githubLinks: update.links }
							: session;
					}),
					archivedSessionIds: [...snapshotArchivedSessionIds],
					sessionFolders:
						listFolders && pendingFolderWrites === 0 ? listFolders : state.sessionFolders,
					projects: result.projects ?? [],
					skippedProjects: result.skippedProjects,
					activity: Object.fromEntries([...activeSessionIds].map((id) => [id, true])),
					awaiting,
					timelines: reconcileTimelineActivity(state.timelines, activeSessionIds),
					sessionsError: null,
					sessionsLoaded: true,
					unseenSessionResults,
				};
			});
			persistSessionList();
		} catch (error) {
			if (!isCurrent() || epoch !== connectionEpoch || !connectionIsCurrent(client, revision))
				return;
			// no sessions when we simply failed to ask.
			set({ sessionsError: asProtocolError(error), sessionsLoaded: true });
		}
	};
	let sessionRefresh:
		| { epoch: number; revision: number; again: boolean; bypass: boolean; done: Promise<void> }
		| undefined;
	const refreshSessionsNow = (): Promise<void> => {
		const epoch = connectionEpoch;
		const revision = get().connectionRevision;
		if (
			sessionRefresh?.epoch === epoch &&
			sessionRefresh.revision === revision &&
			!sessionRefresh.bypass
		) {
			sessionRefresh.again = true;
			return sessionRefresh.done;
		}
		const result = Promise.withResolvers<void>();
		const pending = { epoch, revision, again: false, bypass: false, done: result.promise };
		sessionRefresh = pending;
		const load = async () => {
			try {
				while (
					sessionRefresh === pending &&
					connectionEpoch === epoch &&
					get().connectionRevision === revision
				) {
					pending.again = false;
					await loadSessions(() => sessionRefresh === pending);
					if (!pending.again) break;
				}
			} finally {
				if (sessionRefresh === pending) sessionRefresh = undefined;
			}
		};
		void load().then(result.resolve, result.reject);
		return pending.done;
	};
	const resyncNow = async (): Promise<{ sessionId: string } | undefined> => {
		const client = get().client;
		const revision = get().connectionRevision;
		if (!client) return;
		observeClient(client);
		/*
		 * The socket this recovery belongs to.
		 *
		 * Every status change bumps the epoch, so a drop part-way through recovery is
		 * visible here even though the client object stays the same. Without this check
		 * a recovery could finish against a socket that had already gone and report a
		 * session as re-selected on it.
		 */
		const epoch = connectionEpoch;
		const selectionAtStart = selectionGeneration;
		await refreshSessionsNow();
		if (
			epoch !== connectionEpoch ||
			!connectionIsCurrent(client, revision) ||
			selectionGeneration !== selectionAtStart
		)
			return;
		const sessionId = get().selectedSessionId;
		/*
		 * Whatever the page was showing from the server's side of things is read
		 * again on the new socket: the new-conversation surface for the folder it was
		 * on, and the settings for the folder the panel had. Neither is cleared on a
		 * drop, so until these answer the page shows what it had.
		 */
		const newSessionCwd = get().newSessionCwd;
		if (readExperience() === "chat") {
			void loadModelsForDirectory(undefined, "chat");
			if (get().settingsExperience === "chat")
				void loadSettingsForDirectory(undefined, "chat").catch(() => undefined);
		} else if (newSessionCwd !== undefined)
			void loadNewSessionDataForDirectory(newSessionCwd).catch(() => undefined);
		else if (get().settingsCwd !== null) {
			const settingsCwd = get().settingsCwd;
			if (settingsCwd !== null) void loadSettingsForDirectory(settingsCwd).catch(() => undefined);
		}
		if (!sessionId) {
			if (readExperience() !== "chat") await bootstrapNewSession();
			return;
		}
		const selectionBeforeResync = selectionGeneration;
		await get().selectSession(sessionId, {
			fresh: true,
			attach:
				get().activity[sessionId] === true || get().actionRuns[sessionId]?.status === "running"
					? "immediate"
					: "deferred",
			skipConnectionRecovery: true,
		});
		if (
			epoch !== connectionEpoch ||
			!connectionIsCurrent(client, revision) ||
			selectionGeneration !== selectionBeforeResync + 1 ||
			get().selectedSessionId !== sessionId
		)
			return;
		// A drop ended every follow; pick back up the ones still working.
		for (const [id, working] of Object.entries(get().activity)) {
			if (working && id !== sessionId) void followSession(id);
		}
		return { sessionId };
	};

	return {
		client: null,
		status: "closed",
		connectionRevision: 0,
		activeConnection: null,
		connectionFailure: null,
		devices: [],
		currentDeviceId: null,
		devicesLoading: false,
		devicesError: null,

		sessions: [],
		pcHosts: [],
		pcAccess: {},
		githubLogin: null,
		serverUpdate: null,
		thisPc: null,
		thisPcError: null,
		continueOnPc: async (sessionId, host) => {
			const session = get().sessions.find((candidate) => candidate.id === sessionId);
			if (!session) return;
			const target: ExecutionTarget = {
				kind: "pc",
				deviceId: host.deviceId,
				deviceName: host.name,
				cwd: host.home,
			};
			await get()
				.createSession(undefined, undefined, target, session.path)
				.catch((error: unknown) =>
					set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } })),
				);
		},
		revokePcAccess: async (sessionId) => {
			await get().client?.send({ command: "revokePcAccess", sessionId });
		},
		githubWatches: {},
		setGitHubLinks: (sessionId, links) => {
			gitHubLinksEvents.set(sessionId, { ordinal: ++nextGitHubLinksOrdinal, links });
			set((state) => ({
				sessions: state.sessions.map((session) =>
					session.id === sessionId ? { ...session, githubLinks: links } : session,
				),
			}));
		},
		sessionsError: null,
		sessionsLoaded: false,
		skippedProjects: 0,
		selectedSessionId: null,
		historyLoaded: {},
		timelineRevisions: {},
		sessionEventLog: {},
		sessionLoadStates: {},
		subscribedSessionId: null,
		timelines: {},
		attachments: {},
		fileStatuses: {},
		states: {},
		persistedModels: {},
		historyAgentRuns: {},
		errors: {},
		extensionNotices: {},
		mcpStatus: {},
		mcpLog: {},
		pending: {},
		branching: {},
		activeHasOlder: {},
		compactedHistory: {},
		outgoing: {},
		queued: {},
		asks: {},
		hasOlder: {},
		activity: {},
		awaiting: {},
		unseenSessionResults: {},
		archivedSessionIds: [],
		sessionFolders: [],
		projects: [],
		loadingOlder: false,
		hiddenModels: [],
		providerAuth: [],
		providerAuthLoading: false,
		providerAuthError: null,
		providerAuthLogin: null,
		models: {},
		modelLoadStates: {},
		newSessionCwd: undefined,
		newSessionModels: [],
		newSessionCommands: [],
		newSessionDefaultModel: undefined,
		newSessionDefaultThinkingLevel: undefined,
		newSessionModelLoadState: "idle",
		modelSwitching: {},
		stats: {},
		usage: [],
		usageLoading: false,
		usageError: null,
		quotaSamples: [],
		quotaSampleTurns: [],
		quotaSamplesLoading: false,
		quotaSamplesError: null,
		usageHistory: null,
		usageHistoryLoading: false,
		usageHistoryError: null,
		turnRecords: [],
		revertTurnId: null,
		revertPreview: null,
		revertBusy: false,
		revertError: null,
		commands: {},
		branchPoints: {},
		serviceDefinitions: {},
		serviceDefinitionLoading: {},
		serviceDefinitionErrors: {},
		actionRuns: {},
		plans: {},
		planFilePaths: {},
		planApprovals: {},
		planExecutionTransition: null,
		planModelRoles: {},
		settings: null,
		settingsCwd: null,
		settingsExperience: "code",
		settingsError: null,

		connect: (profile: ConnectionProfile, options?: ConnectOptions) => {
			const revision = get().connectionRevision + 1;
			const previousClient = get().client;
			set({
				connectionRevision: revision,
				activeConnection: profile,
				connectionFailure: null,
				client: null,
				status: "connecting",
			});
			clearServerState();
			void transcriptCache
				.readSessionList(profile.id)
				.catch(() => undefined)
				.then((cached) => {
					if (cached && get().connectionRevision === revision && !get().sessionsLoaded)
						set({
							sessions: cached.sessions,
							archivedSessionIds: cached.archivedSessionIds,
							sessionFolders: cached.sessionFolders,
							projects: cached.projects,
							sessionsLoaded: true,
						});
				});
			useFilesStore.getState().forgetConnection(revision);
			useGitStore.getState().forget();
			useTerminalStore.getState().forgetConnection();
			useBrowserStore.getState().forgetConnection();
			useArtifactsStore.getState().forgetConnection();
			useMemoryStore.getState().forgetConnection();
			// The revision is already visible, so callbacks from this socket cannot
			// re-enter the new connection while it is being torn down.
			previousClient?.close();

			let client!: MicaClient;
			const isCurrentConnection = (): boolean =>
				get().client === client && get().connectionRevision === revision;

			/*
			 * Store the new state, then carry out whatever the reducer asked for.
			 *
			 * The follow-ups are deferred a tick because both of them fetch, and a fetch
			 * started from inside an event callback would run against the state as it was
			 * before this update landed.
			 */
			const apply = (reduced: Reduced, extra: Partial<Store> = {}) => {
				if (!isCurrentConnection()) return;
				set({ ...reduced.patch, ...extra });
				for (const effect of reduced.effects) {
					queueMicrotask(() => {
						if (!isCurrentConnection()) return;
						if (effect.kind === "refreshSessions") void get().refreshSessions();
						/*
						 * A child attaching to a transcript that is already current is not a
						 * reason to read it again. Every page the server serves is checked
						 * against the file, so the re-read returned what was on screen and only
						 * redrew it. Typing in a finished conversation warms it, which attaches,
						 * which landed here; that was the rewrite on the first keystroke. A
						 * transcript marked stale still reads.
						 */
						if (effect.kind === "refetchSession" && !historyIsCurrent(effect.sessionId, false))
							void readHistory(effect.sessionId, true).catch(() => undefined);
						if (effect.kind === "loadPlan") {
							const currentClient = get().client;
							if (currentClient) void loadPlanFor(effect.sessionId, currentClient);
						}
						if (effect.kind === "selectSession" && get().selectedSessionId === effect.sessionId) {
							void get().selectSession(effect.sessionId, {
								...(effect.fresh !== undefined ? { fresh: effect.fresh } : {}),
								...(effect.attach !== undefined ? { attach: effect.attach } : {}),
							});
						}
					});
				}
			};
			client = new MicaClient(
				{
					onStatusChange: (status) => {
						if (!isCurrentConnection()) return;
						if (status === "connecting" || status === "closed") {
							resetCoordinator();
						}
						set({
							status,
							...(status === "connecting" || status === "open" ? { connectionFailure: null } : {}),
						});
						if (status !== "open") set({ pcHosts: [] });
						else {
							void get()
								.client?.send({ command: "listPcHosts" })
								.then((data) => {
									const result = PcHostsResultSchema.safeParse(data);
									if (result.success && isCurrentConnection() && get().status === "open") {
										set({ pcHosts: result.data.hosts, pcAccess: result.data.access });
									}
								})
								.catch(() => undefined);
						}
						/*
						 * Resync on every open, not just the first.
						 *
						 * A reconnect gets a brand-new socket, so the server-side subscription is
						 * gone. Refreshing only the session list left the selected session
						 * silently receiving nothing — the UI looked connected and idle while the
						 * agent carried on without it.
						 */
						if (status === "open")
							void get()
								.resync()
								.catch(() => undefined);
						if (status === "open" && hasThisPc())
							void openThisPc(client, profile)
								.catch((error: unknown) => ({ thisPcError: messageOf(error) }))
								.then((opened) => {
									if (isCurrentConnection()) set(opened);
								});
					},
					onConnectionFailure: (failure) => {
						if (!isCurrentConnection()) return;
						set({ connectionFailure: failure, status: "closed" });
					},

					onSessionSync: (
						sessionId: string,
						sync: { revision: string; sequence: number; resetRequired: boolean },
					) => {
						if (!isCurrentConnection()) return;
						handleSessionSync(sessionId, sync);
					},
					onSessionResync: (sessionId: string) => {
						if (!isCurrentConnection()) return;
						requestSessionResync(sessionId);
					},
					onSessionEvent: (
						sessionId: string,
						event: SessionEvent,
						meta: { revision: string; sequence: number; snapshot: boolean },
					) => {
						if (!isCurrentConnection()) return;
						const currentRevision = get().timelineRevisions[sessionId];
						if (
							currentRevision !== undefined &&
							currentRevision !== meta.revision &&
							(event.type !== "transcript.reset" || meta.sequence !== 1)
						) {
							requestSessionResync(sessionId);
							return;
						}
						if (event.type === "transcript.reset") {
							resetTimelineForRevision(sessionId, meta.revision, event.reason);
						} else if (currentRevision === undefined) {
							set((state) => ({
								timelineRevisions: {
									...state.timelineRevisions,
									[sessionId]: meta.revision,
								},
							}));
						}

						const existing = get().sessionEventLog[sessionId] ?? [];
						const latest = existing.reduce(
							(max, entry) =>
								!entry.snapshot && entry.revision === meta.revision
									? Math.max(max, entry.sequence)
									: max,
							0,
						);
						if (meta.snapshot === false && meta.sequence <= latest) return;
						if (!meta.snapshot) useArtifactsStore.getState().receive(sessionId, event);
						const ordinal =
							Math.max(nextEventOrdinal, ...existing.map((entry) => entry.ordinal), 0) + 1;
						nextEventOrdinal = ordinal;
						const entry: SessionEventLogEntry = {
							revision: meta.revision,
							sequence: meta.sequence,
							snapshot: meta.snapshot,
							ordinal,
							event,
						};
						if (event.type === "state") {
							planDebug("session state received", {
								sessionId,
								model: event.state.model ?? null,
								thinking: event.state.thinkingLevel ?? null,
								planMode: event.state.plan?.mode ?? null,
							});
						} else if (event.type === "plan.state") {
							planDebug("plan state received", {
								sessionId,
								mode: event.state.mode,
								hasAwaitingApproval: event.state.awaitingApproval !== undefined,
							});
						} else if (event.type === "plan.approval.requested") {
							planDebug("plan approval requested", {
								sessionId,
								approvalId: event.approval.approvalId,
								hasPlanContent: event.approval.planContent.length > 0,
							});
						} else if (event.type === "plan.approval.settled") {
							planDebug("plan approval settled event", {
								sessionId,
								approvalId: event.result.approvalId,
								decision: event.result.decision,
								executionDispatched: event.result.executionDispatched,
							});
						}
						if (
							event.type === "plan.state" ||
							event.type === "plan.approval.requested" ||
							event.type === "plan.approval.settled"
						) {
							nextPlanToken(sessionId);
						}
						const before = get();
						const reduced = reduceSessionEvent(before, sessionId, event);
						if (
							event.type !== "part.delta" &&
							event.type !== "state" &&
							event.type !== "tool.update"
						)
							trace("event", {
								sessionId: sessionId.slice(0, 8),
								type: event.type,
								sequence: meta.sequence,
								snapshot: meta.snapshot,
								...("message" in event && typeof event.message === "object"
									? { id: event.message.id, role: event.message.role }
									: {}),
								...("messageId" in event ? { id: event.messageId } : {}),
							});
						apply(reduced, {
							timelineRevisions: {
								...before.timelineRevisions,
								[sessionId]: meta.revision,
							},
							sessionEventLog: {
								...before.sessionEventLog,
								[sessionId]: appendToEventLog(before.sessionEventLog[sessionId], entry),
							},
						});
						const after = get();
						if (sessionId === after.selectedSessionId) {
							/* Legacy action completions can change usage figures. */
							if (
								event.type === "action.updated" &&
								event.run.status !== "running" &&
								before.actionRuns[sessionId]?.status === "running"
							)
								refreshSessionStats(sessionId);
						}
						/*
						 * A reset leaves the transcript marked as not loaded, so the session has
						 * to be settled again and not merely re-read. Branching and reverting
						 * both reset, and both used to leave "Loading session history" on screen
						 * over a transcript that was already correct. Settling also re-reads the
						 * branch points, which the switcher counts.
						 */
						/*
						 * A turn's record is written a moment after the turn ends, so reading
						 * records when the turn ended finds nothing. This says they are there.
						 * Without it a fresh session's only turn offered no way to undo it
						 * until something else happened to refetch.
						 */
						if (event.type === "turn.recorded" && sessionId === get().selectedSessionId) {
							void get().loadTurnRecords();
						}
						if (event.type === "transcript.reset" && sessionId === get().selectedSessionId) {
							void finishSelectedSession(sessionId);
						} else if (event.type === "transcript.reset" && !resetKeepsTranscript(event.reason)) {
							// A compaction's reset already read both halves again.
							void readHistory(sessionId, true).catch(() => undefined);
						}
						if (
							event.type === "action.updated" &&
							event.run.status !== "running" &&
							sessionId === get().selectedSessionId
						) {
							void finishSelectedSession(sessionId);
						}
					},
					onTerminalEvent: (terminalId, event) => {
						if (!isCurrentConnection()) return;
						useTerminalStore.getState().receive(terminalId, event);
					},
					/*
					 * Frames only arrive while a pane is attached, and the pane attaches when it
					 * opens. So there is nothing to load on selection here: a session with a
					 * browser it is not watching costs nothing on the wire.
					 */
					onBrowserEvent: (tabId, event) => {
						if (!isCurrentConnection()) return;
						useBrowserStore.getState().receive(tabId, event);
					},
					onGlobalEvent: (event: GlobalEvent) => {
						if (!isCurrentConnection()) return;
						if (event.type === "pc.hosts.changed") {
							set({ pcHosts: event.hosts });
							return;
						}
						if (event.type === "github.login.changed") {
							set({ githubLogin: event.login });
							return;
						}
						if (event.type === "server.update.changed") {
							set({ serverUpdate: event.update });
							return;
						}
						if (event.type === "pc.access.changed") {
							set((state) => ({
								pcAccess: { ...state.pcAccess, [event.sessionId]: event.access },
							}));
							return;
						}
						if (event.type === "github.session.changed") {
							const { sessionId, links, watches } = event;
							if (links) get().setGitHubLinks(sessionId, links);
							if (watches) {
								awaitingEventOrdinals.set(sessionId, ++nextAwaitingEventOrdinal);
								set((state) => ({
									githubWatches: { ...state.githubWatches, [sessionId]: watches },
									awaiting: { ...state.awaiting, [sessionId]: watches.some(isAwaited) },
								}));
							}
							return;
						}
						const before = get();
						if (event.type === "plan.execution.started") {
							const current = get();
							planDebug("plan execution started event", {
								planningSessionId: event.planningSessionId,
								approvalId: event.approvalId,
								executionSessionId: event.executionSessionId,
								selectedSessionId: current.selectedSessionId,
								matchedSelectedSource: current.selectedSessionId === event.planningSessionId,
								matchedTransition:
									current.planExecutionTransition?.planningSessionId === event.planningSessionId &&
									current.planExecutionTransition.approvalId === event.approvalId,
							});
						}
						if (event.type === "artifact.removed")
							useArtifactsStore.getState().removeArtifact(event.ownerId, event.artifactId);
						if (
							event.type === "session.activity" ||
							(event.type === "session.attachment" && event.attachment !== "attached")
						) {
							nextActivityEventOrdinal += 1;
							activityEventOrdinals.set(event.sessionId, nextActivityEventOrdinal);
						}
						if (event.type === "session.archive.changed") {
							nextArchiveEventOrdinal += 1;
							archiveEventOrdinals.set(event.sessionId, {
								ordinal: nextArchiveEventOrdinal,
								archived: event.archived,
							});
						}
						if (event.type === "session.folders.changed") {
							folderEvents += 1;
							if (confirmedFolders?.revision === get().connectionRevision)
								confirmedFolders = { ...confirmedFolders, folders: event.folders };
							if (pendingFolderWrites > 0) return;
						}
						if (
							event.type === "session.viewed" ||
							event.type === "session.removed" ||
							(event.type === "session.notice" &&
								(event.kind === "turn.finished" || event.kind === "turn.failed"))
						) {
							nextUnseenResultEventOrdinal += 1;
							unseenResultEventOrdinals.set(event.sessionId, nextUnseenResultEventOrdinal);
						}
						/*
						 * A turn started or finished on a session nobody here watches or
						 * follows, so its transcript moved and the copy retained for it did
						 * not. Nothing else notices: session events only reach subscribers,
						 * and this global one arrives whether or not anyone is watching. One
						 * starting is followed from here on, so coming back to it is current.
						 */
						if (
							event.type === "session.activity" &&
							event.sessionId !== before.subscribedSessionId &&
							!followed.has(event.sessionId)
						) {
							staleHistory.add(event.sessionId);
							if (event.streaming && event.sessionId !== get().selectedSessionId)
								void followSession(event.sessionId);
						}
						if (
							event.type === "session.attachment" &&
							event.attachment !== "attached" &&
							event.sessionId !== get().subscribedSessionId
						)
							unfollowSession(event.sessionId);
						if (event.type === "session.removed") {
							activityEventOrdinals.delete(event.sessionId);
							nextArchiveEventOrdinal += 1;
							archiveEventOrdinals.set(event.sessionId, {
								ordinal: nextArchiveEventOrdinal,
								archived: false,
							});
						}
						apply(reduceGlobalEvent(get(), event));
						// Services have their own store; the reducer above leaves them alone.
						if (event.type === "service.updated")
							useServicesStore.getState().receive(event.service);
						if (event.type === "models.updated") {
							for (const sessionId of event.sessionIds) modelRequests.delete(sessionId);
							/*
							 * The held lists stay until the new ones arrive. Dropping them
							 * emptied the model lists for a moment, which collapsed the
							 * Settings page and threw its scroll back to the top.
							 */
							set((state) => {
								const modelLoadStates = { ...state.modelLoadStates };
								for (const sessionId of event.sessionIds) modelLoadStates[sessionId] = "idle";
								return { modelLoadStates };
							});
							if (
								get().selectedSessionId &&
								event.sessionIds.includes(get().selectedSessionId as string)
							) {
								void get().loadModels();
							}
							/*
							 * The catalog is one list for the server, so a refresh that
							 * finished changes the new-session list as well. It carries no
							 * session id of its own, so nothing above covers it, and the
							 * snapshot it is holding was taken before that refresh.
							 */
							if (directoryModelScope) void loadModelsForDirectory(...directoryModelScope);
						}

						if (event.type === "session.notice") {
							const notice = event;
							const named = get().sessions.find((session) => session.id === notice.sessionId);
							// The coordinator reports a finished thread, so one event raises one notification.
							if (
								notice.kind !== "turn.finished" ||
								!projectOf(get().projects, notice.sessionId)?.thread
							)
								reportNotice(notice, {
									sessionName: sessionNoticeName(named),
									selected: get().selectedSessionId === notice.sessionId,
									open: () => void get().selectSession(notice.sessionId),
								});
							if (
								(notice.kind === "turn.finished" || notice.kind === "turn.failed") &&
								get().selectedSessionId === notice.sessionId
							) {
								void get()
									.markSessionViewed(notice.sessionId)
									.catch(() => undefined);
							}
						}

						if (event.type === "session.activity" && event.sessionId === get().selectedSessionId) {
							if (event.streaming) void observeSelectedSession(event.sessionId);
							else void finishSelectedSession(event.sessionId);
						}
						if (event.type === "session.folders.changed") persistSessionList();
						if (event.type === "session.removed") {
							const wasSelected = before.selectedSessionId === event.sessionId;
							persistSessionList();
							if (before.subscribedSessionId === event.sessionId)
								void releaseSubscription(event.sessionId, false);
							else unfollowSession(event.sessionId);
							resetRevisions.delete(event.sessionId);
							viewedSessions.delete(event.sessionId);
							evictedSessions.delete(event.sessionId);
							historyTokens.delete(event.sessionId);
							compactedHistoryTokens.delete(event.sessionId);
							modelRequests.delete(event.sessionId);
							useTerminalStore.getState().removeSession(event.sessionId);
							useBrowserStore.getState().removeSession(event.sessionId);
							useArtifactsStore.getState().removeSession(event.sessionId);
							useMemoryStore.getState().removeSession(event.sessionId);
							nextPlanToken(event.sessionId);
							set((state) => {
								const timelineRevisions = { ...state.timelineRevisions };
								const sessionEventLog = { ...state.sessionEventLog };
								const pending = { ...state.pending };
								const sessionLoadStates = { ...state.sessionLoadStates };
								delete sessionLoadStates[event.sessionId];
								const persistedModels = { ...state.persistedModels };
								const branchPoints = { ...state.branchPoints };
								const branching = { ...state.branching };
								delete timelineRevisions[event.sessionId];
								delete sessionEventLog[event.sessionId];
								delete pending[event.sessionId];
								delete persistedModels[event.sessionId];
								const historyAgentRuns = { ...state.historyAgentRuns };
								delete historyAgentRuns[event.sessionId];
								delete branchPoints[event.sessionId];
								delete branching[event.sessionId];
								return {
									timelineRevisions,
									sessionLoadStates,
									sessionEventLog,
									pending,
									persistedModels,
									historyAgentRuns,
									branchPoints,
									branching,
								};
							});
							if (wasSelected) {
								selectionGeneration += 1;
								clearPendingLive();
								set({ subscribedSessionId: null });
							}
						}
					},
				},
				{
					url: socketUrlForServer(profile.serverUrl),
					credential: profile.credential,
					...(options?.initialRetries !== undefined
						? { initialRetries: options.initialRetries }
						: {}),
				},
			);

			set({ client });
			client.connect();
		},

		disconnect: () => {
			const revision = get().connectionRevision + 1;
			const client = get().client;
			set({
				connectionRevision: revision,
				activeConnection: null,
				connectionFailure: null,
				client: null,
				status: "closed",
			});
			clearServerState();
			useFilesStore.getState().forgetConnection(revision);
			useGitStore.getState().forget();
			useTerminalStore.getState().forgetConnection();
			useBrowserStore.getState().forgetConnection();
			useArtifactsStore.getState().forgetConnection();
			useMemoryStore.getState().forgetConnection();
			client?.close();
		},
		loadDevices: async () => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			set({ devicesLoading: true, devicesError: null });
			try {
				const result = await client.send<DeviceListResult>({ command: "listDevices" });
				if (!connectionIsCurrent(client, revision)) return;
				set({
					devices: result.devices,
					currentDeviceId: result.currentDeviceId,
					devicesError: null,
				});
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set({ devicesError: error instanceof Error ? error.message : String(error) });
				throw error;
			} finally {
				if (connectionIsCurrent(client, revision)) set({ devicesLoading: false });
			}
		},

		createPairingCode: async (deviceId) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			set({ devicesError: null });
			try {
				const result = await client.send<PairingCodeResult>({
					command: "createPairingCode",
					...(deviceId ? { deviceId } : {}),
				});
				if (connectionIsCurrent(client, revision)) set({ devicesError: null });
				return result;
			} catch (error) {
				if (connectionIsCurrent(client, revision))
					set({ devicesError: error instanceof Error ? error.message : String(error) });
				throw error;
			}
		},

		revokeDevice: async (deviceId: string) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			set({ devicesError: null });
			try {
				const result = await client.send<RevokeDeviceResult>({
					command: "revokeDevice",
					deviceId,
				});
				if (!connectionIsCurrent(client, revision)) return result;
				if (result.revoked) {
					set((state) => ({
						devices: state.devices.filter((device) => device.id !== deviceId),
						currentDeviceId: state.currentDeviceId === deviceId ? null : state.currentDeviceId,
						devicesError: null,
					}));
				}
				return result;
			} catch (error) {
				if (connectionIsCurrent(client, revision))
					set({ devicesError: error instanceof Error ? error.message : String(error) });
				throw error;
			}
		},

		refreshSessions: async () => {
			if (connectionRecovery) await waitForConnectionRecovery();
			await refreshSessionsNow();
		},
		markSessionViewed: async (sessionId: string) => {
			const client = get().client;
			const result = get().unseenSessionResults[sessionId];
			const markerEventOrdinal = unseenResultEventOrdinals.get(sessionId) ?? 0;
			set((state) => {
				if (!Object.hasOwn(state.unseenSessionResults, sessionId)) return state;
				const unseenSessionResults = { ...state.unseenSessionResults };
				delete unseenSessionResults[sessionId];
				return { unseenSessionResults };
			});
			if (!client) return;
			try {
				await client.send({ command: "markSessionViewed", sessionId });
			} catch (error) {
				if (
					result !== undefined &&
					(unseenResultEventOrdinals.get(sessionId) ?? 0) === markerEventOrdinal &&
					get().unseenSessionResults[sessionId] === undefined &&
					get().selectedSessionId !== sessionId
				) {
					set((state) => ({
						unseenSessionResults: {
							...state.unseenSessionResults,
							[sessionId]: result,
						},
					}));
				}
				throw error;
			}
		},

		selectSession: async (sessionId: string, options: SelectionOptions = {}) => {
			/*
			 * The browser copy is drawn before waiting out a recovery, which can take
			 * seconds. A later selection by the person, or a route that cleared this one,
			 * wins. Recovery's own reselection skips the wait and must not cancel theirs.
			 */
			const intent = options.skipConnectionRecovery === true ? selectionIntent : ++selectionIntent;
			const provisional = Boolean(get().activeConnection) && !get().historyLoaded[sessionId];
			// Cleared by the route or a removal. Recovery writing back the old selection is not.
			const abandoned = () =>
				intent !== selectionIntent || (provisional && get().selectedSessionId === null);
			if (provisional) {
				// Observed first: a client seen for the first time clears what the copy marks.
				observeClient(get().client);
				set({ selectedSessionId: sessionId });
				await hydrateCachedTranscript(sessionId);
				if (abandoned()) return;
			}
			if (options.skipConnectionRecovery !== true && connectionRecovery) {
				await waitForConnectionRecovery();
				if (abandoned()) return;
			}
			const generation = ++selectionGeneration;
			const client = get().client;
			const revision = get().connectionRevision;
			observeClient(client);
			viewedSessions.delete(sessionId);
			viewedSessions.add(sessionId);
			evictedSessions.delete(sessionId);
			const epoch = connectionEpoch;
			const selectionIsCurrent = () =>
				isCurrent(sessionId, generation) &&
				epoch === connectionEpoch &&
				client !== null &&
				connectionIsCurrent(client, revision);
			const fresh = options.fresh === true || cachedOnly.has(sessionId);
			const attach = options.attach ?? "deferred";
			const previous = get().subscribedSessionId;
			clearPendingLive();
			settingsToken += 1;
			const errors = { ...get().errors };
			if (errors[sessionId]?.code === "stale_cursor") delete errors[sessionId];
			writeSessionRoute(sessionId);
			set({
				selectedSessionId: sessionId,
				sessionLoadStates: {
					...get().sessionLoadStates,
					[sessionId]:
						get().historyLoaded[sessionId] && (!fresh || cachedOnly.has(sessionId))
							? "ready"
							: "loading",
				},
				settings: null,
				settingsCwd: null,
				settingsExperience:
					get().sessions.find((session) => session.id === sessionId)?.experience ?? "code",
				settingsError: null,
				errors,
			});
			if (get().unseenSessionResults[sessionId] !== undefined) {
				void get()
					.markSessionViewed(sessionId)
					.catch(() => undefined);
			}
			if (previous && previous !== sessionId) await releaseSubscription(previous);
			evictRetainedTranscripts();
			if (get().activeConnection && get().status !== "open") return;
			if (!client || !connectionIsCurrent(client, revision)) {
				if (!client) {
					setLoadState(
						sessionId,
						generation,
						get().historyLoaded[sessionId] && !fresh ? "ready" : "loading",
					);
				}
				return;
			}
			if (ownedServerSubscription === sessionId) {
				ownedServerSubscription = null;
				set({ subscribedSessionId: sessionId });
			}

			void loadPlanFor(sessionId, client);
			const actionWasRunning = get().actionRuns[sessionId]?.status === "running";
			const shouldAttach =
				attach === "immediate" || get().activity[sessionId] === true || actionWasRunning;
			try {
				if (shouldAttach) {
					/*
					 * Nothing on screen yet, so draw the page first and attach after it.
					 * A stopped agent takes seconds to come back, and the server reads a
					 * session with no running agent straight from its file. The page
					 * stamps the client's cursor, so the subscribe replays only what came
					 * after it, the same as a session that starts working while watched.
					 */
					if (!fresh && !get().historyLoaded[sessionId]) {
						await readHistory(sessionId).catch(() => undefined);
						if (!selectionIsCurrent()) return;
					}
					/*
					 * Subscription acquisition performs the session sync before live
					 * delivery. It must precede a fresh page so the page's revision and
					 * the event log share one journal.
					 */
					await scheduleLiveSelection(
						sessionId,
						generation,
						attach === "immediate",
						attach !== "immediate",
					);
					if (
						selectionIsCurrent() &&
						!historyIsCurrent(sessionId, fresh) &&
						get().subscribedSessionId === sessionId
					) {
						await readHistory(sessionId, true);
					}
				} else if (!historyIsCurrent(sessionId, fresh)) {
					await readHistory(sessionId, fresh);
				}
			} catch (error) {
				if (selectionIsCurrent()) {
					if (isStaleCursor(error)) {
						setLoadState(
							sessionId,
							generation,
							get().historyLoaded[sessionId] ? "ready" : "loading",
						);
					} else {
						set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
						setLoadState(sessionId, generation, "error");
					}
				}
				return;
			}
			if (!selectionIsCurrent()) return;
			void loadBranchPointsFor(sessionId, client);
			refreshSessionStats(sessionId, true);

			void loadServiceDefinitionsFor(sessionId, client).catch(() => undefined);
			if (!selectionIsCurrent()) return;
			if (shouldAttach) {
				// The user still watches this session after its live work finishes.
				// Casual browsing does not attach a session that has no live work.
				if (!connectionIsCurrent(client, revision)) return;
				void loadModelsFor(sessionId, client).catch(() => undefined);
				setLoadState(sessionId, generation, "ready");
			} else {
				void loadModelsFor(sessionId, client).catch(() => undefined);
				setLoadState(sessionId, generation, "ready");
			}
			evictRetainedTranscripts();
		},

		warmSession,

		ensureSessionLive: (sessionId: string) => ensureLiveSession(sessionId),

		sendPrompt: async (
			text: string,
			images: ImagePart[] = [],
			targetSessionId?: string,
			files: PromptFile[] = [],
		) => {
			if (connectionRecovery) await waitForConnectionRecovery();
			const { client, selectedSessionId } = get();
			const revision = get().connectionRevision;
			const sessionId = targetSessionId ?? selectedSessionId;
			if (!client) throw new Error("not connected");
			if (!sessionId) throw new Error("no session selected");
			const outgoing: OutgoingMessage = {
				text,
				images: [...images],
				files: [...files],
				mode: "prompt",
				localId: crypto.randomUUID(),
			};

			set((state) => ({
				pending: { ...state.pending, [sessionId]: true },
				outgoing: {
					...state.outgoing,
					[sessionId]: [...(state.outgoing[sessionId] ?? []), outgoing],
				},
			}));
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({
					command: "prompt",
					sessionId,
					text,
					...(outgoing.images.length > 0 ? { images: outgoing.images } : {}),
					...(outgoing.files.length > 0 ? { files: outgoing.files } : {}),
				});
				/*
				 * Nothing is coming back for this one, so stop waiting for it.
				 *
				 * The copy held here is removed when the conversation echoes it back,
				 * or when the run it started ends. A slash command that the agent
				 * answers by itself does neither: `/mcp` writes no user message and
				 * starts no run, so the entry stayed forever and the composer sat on
				 * "Starting the agent..." until the page was reloaded.
				 *
				 * The send resolves once the turn has begun, and the event that says
				 * so travels ahead of the answer on the same socket. So a session that
				 * is not streaming by now is one that never will be for this message.
				 */
				if (connectionIsCurrent(client, revision)) {
					set((state) =>
						timelineFor(state.timelines, sessionId).streaming
							? state
							: {
									outgoing: {
										...state.outgoing,
										[sessionId]: (state.outgoing[sessionId] ?? []).filter(
											(message) => message.localId !== outgoing.localId,
										),
									},
								},
					);
				}
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) throw error;
				set((state) => ({
					errors: { ...state.errors, [sessionId]: asProtocolError(error) },
					outgoing: {
						...state.outgoing,
						[sessionId]: (state.outgoing[sessionId] ?? []).filter(
							(message) => message.localId !== outgoing.localId,
						),
					},
				}));
				throw error;
			} finally {
				if (connectionIsCurrent(client, revision))
					set((state) => ({ pending: { ...state.pending, [sessionId]: false } }));
			}
		},

		abort: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "abort", sessionId });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},

		removeQueued: async (message) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId || !message.localId) return;
			try {
				const { message: removed } = await client.send<RemoveQueuedResult>({
					command: "removeQueued",
					sessionId,
					messageId: message.localId,
				});
				if (!removed || !connectionIsCurrent(client, revision)) return;
				const images = message.images.length > 0 ? message.images : removed.images;
				// Sent from elsewhere, its files are only in the text the server made of them.
				const filesElsewhere = (message.listed?.files?.length ?? 0) > message.files.length;
				const text = filesElsewhere ? removed.text : message.text;
				set({ returnedMessage: { ...message, text, images, sessionId } });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},

		stopWorkflow: async (sessionId, workflowId) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			await ensureLiveSession(sessionId, client);
			if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
			await client.send({ command: "stopWorkflow", sessionId, workflowId });
		},

		stopWorkflowWorker: async (sessionId, workflowId, workerIndex) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			await ensureLiveSession(sessionId, client);
			if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
			await client.send({ command: "stopWorkflowWorker", sessionId, workflowId, workerIndex });
		},

		dismissError: (sessionId: string) => {
			set((state) => {
				const errors = { ...state.errors };
				delete errors[sessionId];
				return { errors };
			});
		},

		dismissExtensionNotices: (sessionId: string, ids: readonly string[]) => {
			set((state) => {
				const held = state.extensionNotices[sessionId];
				if (!held) return {};
				const extensionNotices = { ...state.extensionNotices };
				const kept = held.filter((notice) => !ids.includes(notice.id));
				if (kept.length > 0) extensionNotices[sessionId] = kept;
				else delete extensionNotices[sessionId];
				return { extensionNotices };
			});
		},

		/**
		 * Bring everything back in line with the server.
		 *
		 * Runs on connect and on every reconnect. Re-selecting the current session
		 * re-subscribes it and rebuilds its timeline from scratch, since a reconnect may
		 * have missed events entirely.
		 *
		 * Every other command waits behind this, so the wait is bounded. A socket that
		 * was accepted and then went quiet cannot hold the whole client back: when the
		 * clock runs out the gate opens, and a socket that delivered nothing at all in
		 * that time is replaced.
		 */
		resync: async () => {
			if (connectionRecovery) return connectionRecovery.gate;
			const client = get().client;
			const revision = get().connectionRevision;
			if (client) observeClient(client);
			const epoch = connectionEpoch;
			const startedAt = Date.now();
			const gate = Promise.withResolvers<void>();
			let timer: ReturnType<typeof setTimeout> | null = null;
			let recoveryList: typeof sessionRefresh;
			const release = (): void => {
				if (timer !== null) clearTimeout(timer);
				timer = null;
				gate.resolve();
				job.blocked = false;
			};
			const job: RecoveryJob = { gate: gate.promise, blocked: true, release };
			connectionRecovery = job;
			timer = setTimeout(() => {
				timer = null;
				release();
				if (recoveryList) recoveryList.bypass = true;
				/*
				 * A socket that is still delivering frames is slow, not dead, so it is
				 * left alone and recovery carries on behind the open gate. One that has
				 * delivered nothing since recovery started is replaced, which rejects
				 * every request waiting on it. A prompt drawn as in flight then settles
				 * instead of hanging there.
				 */
				if (
					client &&
					epoch === connectionEpoch &&
					connectionIsCurrent(client, revision) &&
					!client.receivedSince(startedAt)
				)
					client.restart();
			}, CONNECTION_RECOVERY_TIMEOUT_MS);

			try {
				let selection: { sessionId: string } | undefined;
				try {
					const recovering = resyncNow();
					recoveryList = sessionRefresh;
					selection = await recovering;
				} finally {
					release();
				}
				if (
					!selection ||
					connectionRecovery !== job ||
					epoch !== connectionEpoch ||
					!client ||
					!connectionIsCurrent(client, revision) ||
					get().selectedSessionId !== selection.sessionId
				)
					return;
				await useTerminalStore.getState().load(selection.sessionId);
				if (
					connectionRecovery !== job ||
					epoch !== connectionEpoch ||
					!connectionIsCurrent(client, revision) ||
					get().selectedSessionId !== selection.sessionId
				)
					return;
				const activeTerminal = useTerminalStore.getState().bySession[selection.sessionId]?.activeId;
				if (activeTerminal) {
					await useTerminalStore.getState().select(selection.sessionId, activeTerminal, 80, 24);
				}
			} finally {
				if (connectionRecovery === job) connectionRecovery = null;
			}
		},

		/**
		 * Load the window of history before what is already shown.
		 *
		 * Anchored on the lowest index currently held rather than a server cursor, so
		 * there is no paging state to go stale while messages stream in.
		 */
		loadOlder: async () => {
			const state = get();
			const { client, selectedSessionId, timelines, loadingOlder } = state;
			const revision = state.connectionRevision;
			if (!client || !selectedSessionId || loadingOlder) return;
			const activeHasOlder = state.activeHasOlder[selectedSessionId] === true;
			const timeline = timelines[selectedSessionId];
			const lowestLive = timeline?.order[0] ? timeline.byId[timeline.order[0]]?.index : undefined;
			const compacted = state.compactedHistory[selectedSessionId];
			const lowestCompacted = compacted?.messages[0]?.index;
			if (cachedOnly.has(selectedSessionId)) return;
			if (activeHasOlder && (lowestLive === undefined || lowestLive === 0)) return;
			if (!activeHasOlder && compacted?.hasOlder !== true) return;
			if (!activeHasOlder && lowestCompacted === undefined) return;

			set({ loadingOlder: true });
			try {
				if (activeHasOlder) await readHistory(selectedSessionId, false, lowestLive);
				else await readCompactedHistory(selectedSessionId, false, lowestCompacted);
			} catch (error) {
				if (connectionIsCurrent(client, revision) && !isStaleCursor(error)) {
					set((current) => ({
						errors: { ...current.errors, [selectedSessionId]: asProtocolError(error) },
					}));
				}
			} finally {
				if (connectionIsCurrent(client, revision)) set({ loadingOlder: false });
			}
		},

		/**
		 * Answer a pending approval.
		 *
		 * The agent is blocked on this, so a failure has to be visible: swallowing it
		 * would leave the card gone and the turn stalled until the server's timeout.
		 */
		resolveApproval: async (approvalId: string, allow: boolean, remember?: boolean) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({
					command: "resolveApproval",
					sessionId,
					approvalId,
					allow,
					...(allow && remember ? { remember: true } : {}),
					...(allow ? {} : { reason: "denied from mica" }),
				});
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},

		setProjectTrust: async (trusted: boolean) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "setProjectTrust", sessionId, trusted });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},

		forgetApprovals: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "forgetApprovals", sessionId });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},
		setApprovalGate: async (enabled: boolean) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "setApprovalGate", sessionId, enabled });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},

		loadProviderAuth: async () => {
			const token = ++providerAuthToken;
			const client = get().client;
			const revision = get().connectionRevision;
			const epoch = connectionEpoch;
			if (!client) {
				set({
					providerAuthLoading: false,
					providerAuthError: asProtocolError(new Error("not connected")),
				});
				return;
			}
			set({ providerAuthLoading: true, providerAuthError: null });
			try {
				const result = await client.send<ProviderAuthListResult>({ command: "listProviderAuth" });
				if (!providerAuthRequestIsCurrent(client, revision, epoch, token)) return;
				set({
					providerAuth: result.providers,
					providerAuthLoading: false,
					providerAuthError: null,
				});
			} catch (error) {
				if (!providerAuthRequestIsCurrent(client, revision, epoch, token)) return;
				set({ providerAuthLoading: false, providerAuthError: asProtocolError(error) });
			}
		},
		removeProvider: async (provider: string) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			try {
				await client.send({ command: "removeProviderAuth", provider });
			} catch (error) {
				if (connectionIsCurrent(client, revision))
					set({ providerAuthError: asProtocolError(error) });
				return;
			}
			// A fresh read, so a list read before the logout cannot be the one left on screen.
			await get().loadProviderAuth();
		},
		startProviderLogin: async (provider: string) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			const activeLogin = get().providerAuthLogin;
			if (activeLogin && activeLogin.flowId !== "failed") {
				throw new Error("a provider login is already in progress");
			}

			set({
				providerAuthError: null,
				providerAuthLogin: { provider, flowId: "starting", input: "", busy: true },
			});
			try {
				const result = await client.send<ProviderAuthStartResult>({
					command: "startProviderAuth",
					provider,
				});
				if (!connectionIsCurrent(client, revision)) {
					await client
						.send({ command: "cancelProviderAuth", flowId: result.flowId })
						.catch(() => undefined);
					throw new Error("provider login is no longer current");
				}
				if (result.complete) {
					set({ providerAuthLogin: null, providerAuthError: null });
					await get().loadProviderAuth();
				} else {
					set({ providerAuthLogin: providerAuthLoginFromStart(result) });
				}
				return result;
			} catch (error) {
				if (connectionIsCurrent(client, revision)) {
					const protocolError = asProtocolError(error);
					set({
						providerAuthError: protocolError,
						providerAuthLogin: {
							provider,
							flowId: "failed",
							input: "",
							busy: false,
							error: protocolError.message,
						},
					});
				}
				throw error;
			}
		},
		submitProviderLogin: async (flowId: string, input: string) => {
			const client = get().client;
			const revision = get().connectionRevision;
			const login = get().providerAuthLogin;
			if (!client) throw new Error("not connected");
			if (!login || login.flowId !== flowId || flowId === "starting" || flowId === "failed") {
				throw new Error("provider login is no longer current");
			}
			set((state) => ({
				providerAuthLogin:
					state.providerAuthLogin?.flowId === flowId
						? { ...state.providerAuthLogin, input, busy: true, error: undefined }
						: state.providerAuthLogin,
			}));
			try {
				const result = await client.send<ProviderAuthSubmitResult>({
					command: "submitProviderAuth",
					flowId,
					input,
				});
				if (!connectionIsCurrent(client, revision)) {
					throw new Error("provider login is no longer current");
				}
				if (result.complete) {
					set({ providerAuthLogin: null, providerAuthError: null });
					await get().loadProviderAuth();
				} else {
					set((state) => ({
						providerAuthLogin:
							state.providerAuthLogin?.flowId === flowId
								? {
										...state.providerAuthLogin,
										input: "",
										busy: false,
										/*
										 * A submit answers with the step to show next, which may be
										 * an authentication step carrying a URL and no question.
										 * These replace the previous step rather than merging with
										 * it, so answering one question cannot leave the text of it
										 * on screen beside the next one.
										 */
										url: result.url,
										instructions: result.instructions,
										prompt: result.prompt,
									}
								: state.providerAuthLogin,
					}));
				}
				return result;
			} catch (error) {
				if (connectionIsCurrent(client, revision)) {
					const protocolError = asProtocolError(error);
					set((state) => ({
						providerAuthError: protocolError,
						providerAuthLogin:
							state.providerAuthLogin?.flowId === flowId
								? {
										...state.providerAuthLogin,
										flowId: "failed",
										busy: false,
										error: protocolError.message,
									}
								: state.providerAuthLogin,
					}));
				}
				throw error;
			}
		},
		cancelProviderLogin: async (flowId: string) => {
			const client = get().client;
			const login = get().providerAuthLogin;
			if (!login || login.flowId !== flowId || flowId === "starting" || flowId === "failed") return;
			set({ providerAuthLogin: null });
			if (!client) return;
			try {
				await client.send({ command: "cancelProviderAuth", flowId });
			} finally {
				if (get().providerAuthLogin?.flowId === flowId) set({ providerAuthLogin: null });
			}
		},

		/**
		 * A session-scoped command with shared error handling.
		 *
		 * Every one of these needs an attached child, so a failure is worth showing
		 * rather than swallowing — the user just asked for something that did not happen.
		 */
		loadModels: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await loadModelsFor(sessionId, client);
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},
		setProviderAuthLoginInput: (input: string) => {
			set((state) => ({
				providerAuthLogin: state.providerAuthLogin ? { ...state.providerAuthLogin, input } : null,
			}));
		},
		setHiddenModels: async (hidden: string[]) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) return;
			const result = await client.send<HiddenModelsResult>({
				command: "setHiddenModels",
				hidden,
			});
			if (!connectionIsCurrent(client, revision)) return;
			set({ hiddenModels: result.hidden });
		},
		setSessionFolders: async (folders) => {
			const { client, connectionRevision } = get();
			if (!client) throw new Error("not connected");
			if (confirmedFolders?.revision !== connectionRevision)
				throw new Error("folders have not loaded yet");
			pendingFolderWrites += 1;
			set({ sessionFolders: folders });
			try {
				const result = await client.send<SessionFolder[]>({
					command: "setSessionFolders",
					folders,
				});
				pendingFolderWrites -= 1;
				if (!connectionIsCurrent(client, connectionRevision)) return;
				confirmedFolders = { revision: connectionRevision, folders: result };
				if (pendingFolderWrites > 0) return;
				set({ sessionFolders: result });
				persistSessionList();
			} catch (error) {
				pendingFolderWrites -= 1;
				if (
					connectionIsCurrent(client, connectionRevision) &&
					pendingFolderWrites === 0 &&
					confirmedFolders
				) {
					set({ sessionFolders: confirmedFolders.folders });
					persistSessionList();
				}
				throw error;
			}
		},
		setSessionArchived: async (sessionId: string, archived: boolean) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			// The server broadcasts this change before returning. The global event owns the list.
			await client.send<SessionArchiveResult>({
				command: "setSessionArchived",
				sessionId,
				archived,
			});
		},
		loadCommands: async () => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) return;
			// Thrown on to whoever asked, so the palette can say it did not work.
			await ensureLiveSession(sessionId, client);
			await loadCommandsFor(sessionId, client);
		},
		loadCommandsForDirectory: async () => {
			const cwd = get().newSessionCwd;
			if (!cwd) return;
			await loadCommandsForDirectory(cwd);
		},
		loadServiceDefinitions: async () => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) return;
			await loadServiceDefinitionsFor(sessionId, client);
		},
		saveServiceDefinition: async (definition) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) throw new Error("no session selected");
			try {
				await ensureLiveSession(sessionId, client);
				const result = await client.send<{ definition: ServiceDefinition }>({
					command: "saveServiceDefinition",
					sessionId,
					definition,
				});
				set((state) => {
					const existing = state.serviceDefinitions[sessionId] ?? [];
					const others = existing.filter((item) => item.id !== result.definition.id);
					return {
						serviceDefinitions: {
							...state.serviceDefinitions,
							[sessionId]: [...others, result.definition],
						},
					};
				});
				return result.definition;
			} catch (error) {
				set((state) => ({
					serviceDefinitionErrors: {
						...state.serviceDefinitionErrors,
						[sessionId]: asProtocolError(error),
					},
				}));
				throw error;
			}
		},
		deleteServiceDefinition: async (definitionId) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) throw new Error("no session selected");
			await ensureLiveSession(sessionId, client);
			await client.send({ command: "deleteServiceDefinition", sessionId, definitionId });
			set((state) => ({
				serviceDefinitions: {
					...state.serviceDefinitions,
					[sessionId]: (state.serviceDefinitions[sessionId] ?? []).filter(
						(definition) => definition.id !== definitionId,
					),
				},
			}));
		},
		startService: async (definitionId) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) throw new Error("no session selected");
			await ensureLiveSession(sessionId, client);
			await client.send({ command: "startService", sessionId, definitionId });
		},
		/**
		 * Name a session.
		 *
		 * Errors propagate rather than landing in the session banner, so the sidebar's
		 * inline editor can show the failure and stay open with the typed text intact.
		 * The server announces the change, so nothing is set locally here.
		 */
		renameSession: async (sessionId: string, title: string) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			await client.send({ command: "renameSession", sessionId, title });
		},

		/**
		 * Delete a session.
		 *
		 * Nothing is removed locally here. The server announces `session.removed` once the
		 * files are actually gone, and the reducer for that event does the clearing — so
		 * this tab takes the same path as every other one, and a delete that failed leaves
		 * the session exactly where it was rather than making it vanish optimistically and
		 * reappear on the next listing.
		 */
		deleteSession: async (sessionId: string) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			await client.send({ command: "deleteSession", sessionId });
		},

		/*
		 * Both of these set the plan from the reply rather than waiting for the pushed
		 * frame. The server has already settled the operation by the time it answers, so
		 * taking the reply removes a window where the control has finished but the UI still
		 * shows the old mode. The frame arrives too and is idempotent.
		 */
		loadPlan: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) throw new Error("no session selected");
			const epoch = connectionEpoch;
			const token = nextPlanToken(sessionId);
			return readPlanFor(sessionId, client, revision, epoch, token);
		},
		loadPlanModelRoles: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) throw new Error("no session selected");
			const { roles } = await client.send<{ roles: ModelRole[] }>({
				command: "listModelRoles",
				sessionId,
			});
			if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
			planDebug("approval roles response", {
				sessionId,
				roles: roles.map((role) => ({
					role: role.role,
					model: role.model,
					thinking: role.thinking ?? null,
					scope: role.scope,
				})),
			});
			set((state) => ({ planModelRoles: { ...state.planModelRoles, [sessionId]: roles } }));
			return roles;
		},

		setPlanMode: async (mode, options) => {
			const { client, selectedSessionId, connectionRevision: revision } = get();
			const sessionId = options?.sessionId ?? selectedSessionId;
			if (!client || !sessionId) throw new Error("no session selected");
			const epoch = connectionEpoch;
			const token = nextPlanToken(sessionId);
			planDebug("plan mode requested", {
				sessionId,
				mode,
				workflow: options?.workflow ?? null,
			});
			try {
				const plan = await client.send<PlanState>({
					command: "setPlanMode",
					sessionId,
					mode,
					...(options?.workflow ? { workflow: options.workflow } : {}),
				});
				if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
				planDebug("plan mode completed", { sessionId, mode: plan.mode });
				if (planRequestIsCurrent(sessionId, client, revision, epoch, token))
					set((state) => ({ plans: { ...state.plans, [sessionId]: plan } }));
			} catch (error) {
				planDebug("plan mode failed", { sessionId, mode, error: String(error) });
				if (connectionIsCurrent(client, revision))
					set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
				throw error;
			}
		},

		resolvePlanApproval: async (approvalId: string, decision: PlanDecision) => {
			const { client, selectedSessionId, planApprovals } = get();
			const revision = get().connectionRevision;
			if (!client || !selectedSessionId) throw new Error("no session selected");
			const planningSessionId = selectedSessionId;
			nextPlanToken(planningSessionId);
			const pendingApproval = planApprovals[planningSessionId];
			const waiting = pendingApproval?.approvalId === approvalId ? pendingApproval : undefined;
			const transition =
				decision.decision === "approve" && decision.preserveContext === false && waiting
					? {
							planningSessionId,
							approvalId,
							planTitle: waiting.title,
						}
					: null;
			if (transition) set({ planExecutionTransition: transition });
			planDebug("approval RPC dispatch", {
				planningSessionId,
				approvalId,
				decision: decision.decision,
				preserveContext:
					decision.decision === "approve" ? (decision.preserveContext ?? true) : null,
				compactBeforeExecute:
					decision.decision === "approve" ? (decision.compactBeforeExecute ?? false) : null,
				executionModelRole:
					decision.decision === "approve" ? (decision.executionModelRole ?? null) : null,
				transitionStarted: transition !== null,
			});

			try {
				// Discarding is the server's alone; only running the plan needs the agent.
				if (decision.decision !== "reject") await ensureLiveSession(planningSessionId, client);
				const resolution = await client.send<{ plan: PlanState }>({
					command: "resolvePlanApproval",
					sessionId: planningSessionId,
					approvalId,
					decision,
				});
				if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
				planDebug("approval RPC result", {
					planningSessionId,
					approvalId,
					planMode: resolution.plan.mode,
				});
				if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
				set((state) => {
					const currentId =
						state.planApprovals[planningSessionId]?.approvalId ??
						state.plans[planningSessionId]?.awaitingApproval?.approvalId;
					if (currentId && currentId !== approvalId) return {};
					const planApprovals = { ...state.planApprovals };
					// Clear only the one just answered, so a newer request is not thrown away.
					if (
						decision.decision !== "refine" &&
						planApprovals[planningSessionId]?.approvalId === approvalId
					)
						delete planApprovals[planningSessionId];
					return {
						plans: { ...state.plans, [planningSessionId]: resolution.plan },
						planApprovals,
					};
				});
			} catch (error) {
				planDebug("approval RPC failed", {
					planningSessionId,
					approvalId,
					error: String(error),
				});
				throw error;
			} finally {
				if (transition && connectionIsCurrent(client, revision)) {
					const ownsTransition =
						get().planExecutionTransition?.planningSessionId === planningSessionId &&
						get().planExecutionTransition?.approvalId === approvalId;
					planDebug("approval transition finalizing", {
						planningSessionId,
						approvalId,
						transitionOwned: ownsTransition,
					});
					set((state) =>
						state.planExecutionTransition?.planningSessionId === planningSessionId &&
						state.planExecutionTransition.approvalId === approvalId
							? { planExecutionTransition: null }
							: {},
					);
				}
			}
		},

		/**
		 * Read the settings schema and both scopes' values.
		 *
		 * Errors go to a settings-specific slot rather than the session banner: a failure to
		 * read config says nothing about the conversation, and putting it there would leave
		 * the panel blank with the explanation somewhere else.
		 */
		loadSettings: async () => {
			const { client, selectedSessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !selectedSessionId) return;
			const cwd = get().sessions.find((session) => session.id === selectedSessionId)?.cwd;
			const token = ++settingsToken;
			const epoch = connectionEpoch;
			set({
				settings: null,
				settingsCwd: cwd ?? null,
				settingsExperience:
					get().sessions.find((session) => session.id === selectedSessionId)?.experience ?? "code",
				settingsError: null,
			});
			try {
				const snapshot = await client.send<SettingsSnapshot>({
					command: "getSettings",
					sessionId: selectedSessionId,
				});
				if (
					settingsToken !== token ||
					!connectionIsCurrent(client, revision) ||
					get().client !== client ||
					get().selectedSessionId !== selectedSessionId
				)
					return;
				set({ settings: snapshot });
			} catch (error) {
				if (
					settingsToken !== token ||
					connectionEpoch !== epoch ||
					!connectionIsCurrent(client, revision) ||
					get().selectedSessionId !== selectedSessionId
				)
					return;
				set({ settingsError: asProtocolError(error).message });
			}
		},

		/**
		 * Write one setting, or clear it with `null`.
		 *
		 * The server answers with a fresh snapshot because one write can change which scope
		 * wins for that key — cheaper than making the client model the precedence rules and
		 * risk disagreeing with the server about what is in effect.
		 */
		setSetting: async (scope: SettingScope, key: string, value: unknown) => {
			const { client, selectedSessionId } = get();
			const revision = get().connectionRevision;
			/*
			 *
			 * A silent return here is what made a whole settings panel look alive while
			 * every write went nowhere: the controls were live, the snapshot was real, and
			 * nothing reached the server or the screen.
			 */
			if (!client) {
				set({ settingsError: "not connected" });
				return;
			}
			if (!selectedSessionId) {
				set({ settingsError: "no session is selected, so there is no project to write to" });
				return;
			}
			const cwd = get().sessions.find((session) => session.id === selectedSessionId)?.cwd;
			const token = ++settingsToken;
			const epoch = connectionEpoch;
			set({
				settingsError: null,
				settingsCwd: cwd ?? null,
				settingsExperience:
					get().sessions.find((session) => session.id === selectedSessionId)?.experience ?? "code",
			});
			try {
				const snapshot = await client.send<SettingsSnapshot>({
					command: "setSetting",
					sessionId: selectedSessionId,
					scope,
					key,
					value,
				});
				if (
					settingsToken !== token ||
					connectionEpoch !== epoch ||
					!connectionIsCurrent(client, revision) ||
					get().selectedSessionId !== selectedSessionId
				)
					return;
				set({ settings: snapshot });
			} catch (error) {
				if (
					settingsToken !== token ||
					connectionEpoch !== epoch ||
					!connectionIsCurrent(client, revision) ||
					get().selectedSessionId !== selectedSessionId
				)
					return;
				set({ settingsError: asProtocolError(error).message });
			}
		},
		setSettingForDirectory: async (
			cwd: string | undefined,
			scope: SettingScope,
			key: string,
			value: unknown,
			experience: SessionExperience = "code",
		) => {
			const client = get().client;
			const revision = get().connectionRevision;
			const token = ++settingsToken;
			const epoch = connectionEpoch;
			if (!client) {
				set({ settingsError: "not connected" });
				return;
			}
			try {
				const snapshot = await client.send<SettingsSnapshot>({
					command: "setSettingForDirectory",
					...(cwd !== undefined ? { cwd } : {}),
					...(experience === "chat" ? { experience } : {}),
					scope,
					key,
					value,
				});
				if (
					!settingsRequestIsCurrent(cwd, client, epoch, token, experience) ||
					!connectionIsCurrent(client, revision)
				)
					return;
				set({ settings: snapshot, settingsError: null });
			} catch (error) {
				if (
					!settingsRequestIsCurrent(cwd, client, epoch, token, experience) ||
					!connectionIsCurrent(client, revision)
				)
					return;
				set({ settingsError: asProtocolError(error).message });
			}
		},

		fetchSubagentTranscript: async (subagentId: string, fromByte?: number) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) throw new Error("not connected");
			return client.send<SubagentTranscript>({
				command: "getSubagentTranscript",
				sessionId,
				subagentId,
				...(fromByte !== undefined ? { fromByte } : {}),
			});
		},

		loadToolResult: async (toolCallId: string) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) return;
			const result = await client.send<{ message: ToolResultMessage | null }>({
				command: "getToolResult",
				sessionId,
				toolCallId,
			});
			if (result.message) {
				set((state) => ({
					timelines: {
						...state.timelines,
						[sessionId]: applyLoadedToolResult(
							timelineFor(state.timelines, sessionId),
							result.message as ToolResultMessage,
						),
					},
				}));
			}
		},

		setModel: async (
			provider: string,
			modelId: string,
			options?: { thinkingLevel?: ThinkingLevel },
			targetSessionId?: string,
		) => {
			const { client, selectedSessionId } = get();
			const revision = get().connectionRevision;
			const sessionId = targetSessionId ?? selectedSessionId;
			if (!client || !sessionId) return;
			observeClient(client);
			set((state) => ({ modelSwitching: { ...state.modelSwitching, [sessionId]: true } }));
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({
					command: "setModel",
					sessionId,
					provider,
					modelId,
					...(options?.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
				});
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			} finally {
				if (connectionIsCurrent(client, revision))
					set((state) => ({ modelSwitching: { ...state.modelSwitching, [sessionId]: false } }));
			}
		},

		cycleModel: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			observeClient(client);
			set((state) => ({ modelSwitching: { ...state.modelSwitching, [sessionId]: true } }));
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "cycleModel", sessionId });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			} finally {
				if (connectionIsCurrent(client, revision))
					set((state) => ({ modelSwitching: { ...state.modelSwitching, [sessionId]: false } }));
			}
		},

		setThinkingLevel: async (level: ThinkingLevel) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "setThinkingLevel", sessionId, level });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},
		compact: async (instructions?: string) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({
					command: "compact",
					sessionId,
					...(instructions ? { instructions } : {}),
				});
				await get().selectSession(sessionId, {
					fresh: true,
					attach: get().activity[sessionId] === true ? "immediate" : "deferred",
				});
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},
		setAutoCompaction: async (enabled: boolean) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({ command: "setAutoCompaction", sessionId, enabled });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			}
		},

		/*
		 * A session's figures, asked for without waking it.
		 *
		 * This used to attach first. The server needed a live agent to answer, so every
		 * reading spawned a child holding roughly a gigabyte and left the next turn with
		 * a cold prompt cache. It now reads an idle session's own transcript, so asking
		 * costs a file read and a selection stays history-first.
		 */
		loadStats: async () => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			const epoch = connectionEpoch;
			if (!client) throw new Error("not connected");
			if (!sessionId) throw new Error("no session selected");
			try {
				const stats = await client.send<SessionStats>({ command: "getStats", sessionId });
				if (
					epoch !== connectionEpoch ||
					!connectionIsCurrent(client, revision) ||
					get().selectedSessionId !== sessionId
				) {
					throw new Error("stats request is no longer current");
				}
				set((state) => ({ stats: { ...state.stats, [sessionId]: stats } }));
			} catch (error) {
				if (
					epoch === connectionEpoch &&
					connectionIsCurrent(client, revision) &&
					get().selectedSessionId === sessionId
				) {
					set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
				}
				throw error;
			}
		},

		/*
		 * Provider quota for this machine.
		 *
		 * No session and no directory: one credential store answers for all of them. A
		 * failed read keeps the last good reports on screen, because a stale number
		 * beside its age is more use than an empty panel.
		 */
		loadUsage: async (force?: boolean) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) {
				set({ usageLoading: false, usageError: "not connected" });
				return;
			}
			set({ usageLoading: true, usageError: null });
			try {
				const reports = await client.send<UsageReport[]>({
					command: "getUsage",
					...(force === true ? { refresh: true } : {}),
				});
				if (!connectionIsCurrent(client, revision)) return;
				set({ usage: reports, usageLoading: false, usageError: null });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set({ usageLoading: false, usageError: asProtocolError(error).message });
			}
		},

		/*
		 * The stored series of quota readings, and the turns to put beside it.
		 *
		 * Both are read together because neither is useful alone: a reading says what the
		 * account had used, a turn says what it spent, and only the join says anything
		 * about the two together. Read on opening the trend view rather than kept fresh,
		 * since a series that is minutes old is a series all the same.
		 *
		 * Turns come from every session here, not the selected one. The reading is
		 * account-wide, so anything that ran in the window has to be visible for an
		 * interval to be judged usable.
		 */
		loadQuotaSamples: async () => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) {
				set({ quotaSamplesLoading: false, quotaSamplesError: "not connected" });
				return;
			}
			set({ quotaSamplesLoading: true, quotaSamplesError: null });
			try {
				const [samples, turns] = await Promise.all([
					client.send<QuotaSample[]>({ command: "getQuotaSamples" }),
					client.send<TurnUsageRecord[]>({ command: "getTurnUsage" }),
				]);
				if (!connectionIsCurrent(client, revision)) return;
				set({
					quotaSamples: samples,
					quotaSampleTurns: turns,
					quotaSamplesLoading: false,
					quotaSamplesError: null,
				});
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set({
					quotaSamplesLoading: false,
					quotaSamplesError: asProtocolError(error).message,
				});
			}
		},

		/*
		 * Spend across every transcript on this machine.
		 *
		 * Read on demand, because the server parses session files to answer and nothing
		 * on the chat surface needs the figure. A failed read keeps the last good one on
		 * screen for the same reason the quota read does.
		 */
		loadUsageHistory: async (days?: number) => {
			const client = get().client;
			const revision = get().connectionRevision;
			if (!client) {
				set({ usageHistoryLoading: false, usageHistoryError: "not connected" });
				return;
			}
			set({ usageHistoryLoading: true, usageHistoryError: null });
			try {
				const history = await client.send<UsageHistoryResult>({
					command: "getUsageHistory",
					...(days !== undefined ? { days } : {}),
				});
				if (!connectionIsCurrent(client, revision)) return;
				set({ usageHistory: history, usageHistoryLoading: false, usageHistoryError: null });
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set({ usageHistoryLoading: false, usageHistoryError: asProtocolError(error).message });
			}
		},

		/*
		 * Finished turns for the selected session.
		 *
		 * Read rather than streamed: a record is written when a turn ends, and the only
		 * thing that reads them is a control the person has to hover to see.
		 */
		loadTurnRecords: async () => {
			const client = get().client;
			const sessionId = get().selectedSessionId;
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			try {
				const records = await client.send<TurnUsageRecord[]>({
					command: "getTurnUsage",
					sessionId,
				});
				if (!connectionIsCurrent(client, revision) || get().selectedSessionId !== sessionId) return;
				set({ turnRecords: records });
			} catch {
				// A missing history costs a control, not a session.
			}
		},

		openRevert: async (turnId: string) => {
			const client = get().client;
			const sessionId = get().selectedSessionId;
			const revision = get().connectionRevision;
			if (!client || !sessionId) return;
			set({ revertTurnId: turnId, revertPreview: null, revertError: null, revertBusy: true });
			try {
				const preview = await client.send<RevertPreview>({
					command: "previewRevert",
					sessionId,
					turnId,
				});
				if (!connectionIsCurrent(client, revision) || get().revertTurnId !== turnId) return;
				set({ revertPreview: preview, revertBusy: false });
			} catch (error) {
				if (!connectionIsCurrent(client, revision) || get().revertTurnId !== turnId) return;
				set({ revertBusy: false, revertError: asProtocolError(error).message });
			}
		},

		closeRevert: () => {
			set({ revertTurnId: null, revertPreview: null, revertError: null, revertBusy: false });
		},

		applyRevert: async (paths: string[], rewindConversation: boolean) => {
			const client = get().client;
			const sessionId = get().selectedSessionId;
			const turnId = get().revertTurnId;
			const revision = get().connectionRevision;
			if (!client || !sessionId || !turnId) return;
			set({ revertBusy: true, revertError: null });
			try {
				/*
				 * Settled before the transcript is allowed to change under us, which is what
				 * branching has always done. Reverting can start the child itself, and a
				 * rewind arriving while the subscription was still catching up gave the
				 * transcript a new revision the client could not commit a page of. The
				 * conversation was right on the server and stale on screen until reopened.
				 */
				await ensureLiveSession(sessionId, client);
				const result = await client.send<RevertResult>({
					command: "revertTurn",
					sessionId,
					turnId,
					paths,
					filesOnly: !rewindConversation,
				});
				if (!connectionIsCurrent(client, revision)) return;
				set({
					revertTurnId: null,
					revertPreview: null,
					revertBusy: false,
					/*
					 * The rewind goes past the prompt, so the question left the transcript with
					 * the rest of the turn. It is offered back in the composer, which is where
					 * somebody who has just undone a turn usually looks next.
					 */
					...(result.promptText && rewindConversation ? { restoredDraft: result.promptText } : {}),
				});
				/*
				 * The conversation was rewound underneath us, so the transcript on screen
				 * describes a branch that is no longer active. Read it again.
				 *
				 * Read directly rather than through selecting the session, which only
				 * re-reads while the subscription is settled. Reverting can start the child
				 * itself, and the subscription is still catching up at that moment, so the
				 * refresh was skipped and the undone turn stayed on screen until a reload.
				 *
				 * Keyed on what happened rather than what was asked for: a rewind the child
				 * refused leaves the transcript exactly as it is.
				 */
				/*
				 * Keyed on what happened rather than what was asked for: a rewind the child
				 * refused leaves the transcript exactly as it is.
				 *
				 * Known gap. When the revert had to start the child itself, this does not
				 * refresh the view. The server answers the reads that follow with the
				 * rewound transcript, and they are dropped because the rewind gave the
				 * transcript a new revision while the old one is still held. Reopening the
				 * session shows the right thing. The files and the conversation on the
				 * server are already correct either way.
				 */
				if (result.conversationRewound) requestSessionResync(sessionId);
				await get().loadTurnRecords();
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set({ revertBusy: false, revertError: asProtocolError(error).message });
			}
		},

		steer: async (text: string, images: ImagePart[] = [], files: PromptFile[] = []) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			if (!sessionId) throw new Error("no session selected");
			const outgoing: OutgoingMessage = {
				text,
				images: [...images],
				files: [...files],
				mode: "steer",
				localId: crypto.randomUUID(),
			};
			set((state) => ({
				outgoing: {
					...state.outgoing,
					[sessionId]: [...(state.outgoing[sessionId] ?? []), outgoing],
				},
			}));
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({
					command: "steer",
					sessionId,
					messageId: outgoing.localId,
					text,
					...(outgoing.images.length > 0 ? { images: outgoing.images } : {}),
					...(outgoing.files.length > 0 ? { files: outgoing.files } : {}),
				});
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) throw error;
				set((state) => ({
					errors: { ...state.errors, [sessionId]: asProtocolError(error) },
					outgoing: {
						...state.outgoing,
						[sessionId]: (state.outgoing[sessionId] ?? []).filter(
							(message) => message.localId !== outgoing.localId,
						),
					},
				}));
				throw error;
			}
		},
		followUp: async (
			text: string,
			images: ImagePart[] = [],
			files: PromptFile[] = [],
			targetSessionId?: string,
		) => {
			const { client, selectedSessionId } = get();
			const sessionId = targetSessionId ?? selectedSessionId;
			const revision = get().connectionRevision;
			if (!client) throw new Error("not connected");
			if (!sessionId) throw new Error("no session selected");
			const message: OutgoingMessage = {
				text,
				images: [...images],
				files: [...files],
				mode: "followUp",
				localId: crypto.randomUUID(),
			};
			/*
			 * The queued copy goes on screen before omp is asked to take it. A queue is
			 * the one place a message can wait for minutes, and showing nothing for that
			 * whole time reads as the message having been dropped.
			 */
			set((state) => ({
				queued: {
					...state.queued,
					[sessionId]: [...(state.queued[sessionId] ?? []), message],
				},
			}));
			const dropQueued = (): void => {
				set((state) => ({
					queued: {
						...state.queued,
						[sessionId]: (state.queued[sessionId] ?? []).filter(
							(entry) => entry.localId !== message.localId,
						),
					},
				}));
			};
			try {
				await ensureLiveSession(sessionId, client);
				await client.send({
					command: "followUp",
					sessionId,
					messageId: message.localId,
					text,
					...(message.images.length > 0 ? { images: message.images } : {}),
					...(message.files.length > 0 ? { files: message.files } : {}),
				});
			} catch (error) {
				dropQueued();
				if (!connectionIsCurrent(client, revision)) throw error;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
				throw error;
			}
		},
		answerAsk: async (askId: string, answers: AskAnswer[], note?: string) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client) throw new Error("not connected");
			if (!sessionId) throw new Error("no session selected");
			try {
				await client.send({
					command: "answerAsk",
					sessionId,
					askId,
					answers,
					...(note !== undefined && note.trim().length > 0 ? { note: note.trim() } : {}),
				});
			} catch (error) {
				if (
					asProtocolError(error).code === "invalid_state" &&
					get().asks[sessionId]?.askId === askId
				) {
					set((state) => ({ asks: { ...state.asks, [sessionId]: null } }));
				}
				throw error;
			}
		},
		chatAboutAsk: async (askId: string) => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client) throw new Error("not connected");
			if (!sessionId) throw new Error("no session selected");
			await client.send({ command: "answerAsk", sessionId, askId, answers: [], chat: true });
		},
		listDirectories: async (path?: string) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<DirectoryListing>({
				command: "listDirectories",
				...(path ? { path } : {}),
			});
		},
		listCheckouts: async (cwd: string) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<CheckoutListing>({ command: "listWorkspace", cwd, checkoutsOnly: true });
		},
		listWorkspace: async (cwd: string) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<WorkspaceListing>({ command: "listWorkspace", cwd });
		},
		switchSessionWorkspace: async (sessionId, selection) => {
			const { client } = get();
			if (!client) throw new Error("not connected");
			if (connectionRecovery) await waitForConnectionRecovery();
			if (client !== get().client) throw new Error("Connection changed");
			await client.send<{ session: SessionSummary }>({
				command: "switchSessionWorkspace",
				sessionId,
				...selection,
			});
		},
		deleteBranch: async (cwd, branch, force, deleteUpstreamBranch) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<BranchDeletionOutcome>({
				command: "deleteBranch",
				cwd,
				branch,
				force,
				deleteUpstreamBranch,
			});
		},
		gitChanges: async (cwd: string) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<GitChanges>({ command: "gitChanges", cwd });
		},
		createWorktree: async (
			cwd: string,
			baseBranch: string | undefined,
			name: string,
			existingBranch?: boolean,
			repositoryId?: string,
		) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<WorktreeCreationResult>({
				command: "createWorktree",
				cwd,
				...(baseBranch ? { baseBranch } : {}),
				name,
				...(existingBranch ? { existingBranch } : {}),
				...(repositoryId !== undefined ? { repositoryId } : {}),
			});
		},
		checkoutPullRequest: async (cwd, number, repositoryId) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<WorktreeCreationResult>({
				command: "checkoutPullRequest",
				cwd,
				number,
				repositoryId,
			});
		},
		moveMainCheckout: async (cwd, repositoryId) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<MainCheckoutMoveResult>({
				command: "moveMainCheckout",
				cwd,
				repositoryId,
			});
		},
		deleteWorktree: async (
			cwd: string,
			worktreePath: string,
			deleteLocalBranch: boolean,
			deleteUpstreamBranch: boolean,
			forceDeleteLocalBranch: boolean,
			forceDeleteWorktree: boolean,
		) => {
			const client = get().client;
			if (!client) throw new Error("not connected");
			return client.send<WorktreeDeletionOutcome>({
				command: "deleteWorktree",
				cwd,
				worktreePath,
				deleteLocalBranch,
				deleteUpstreamBranch,
				forceDeleteLocalBranch,
				forceDeleteWorktree,
			});
		},
		loadModelsForDirectory,
		loadSettingsForDirectory,
		loadNewSessionDataForDirectory,
		bootstrapNewSession,

		/**
		 * Create a session and select it.
		 *
		 * The server subscribes the creating client automatically, so this only has to
		 * select it locally. Errors propagate so the start surface can show them and
		 * stay open rather than closing on a failure.
		 */
		createSession: async (
			cwd,
			experience,
			target,
			parentSessionPath,
			repoRoot,
			repositoryId,
			ownsCheckout,
			projectId,
		) => {
			const client = get().client;
			const revision = get().connectionRevision;
			observeClient(client);
			if (!client) throw new Error("not connected");

			const { sessionId } = await client.send<{ sessionId: string; path: string }>({
				command: "newSession",
				...(target ? { target } : cwd !== undefined ? { cwd } : {}),
				...(parentSessionPath ? { parentSessionPath } : {}),
				...(ownsCheckout ? { ownsCheckout } : {}),
				...(repoRoot !== undefined ? { repoRoot } : {}),
				...(repositoryId !== undefined ? { repositoryId } : {}),
				...(experience !== undefined ? { experience } : {}),
				...(projectId !== undefined ? { projectId } : {}),
			});
			if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
			const connectionId = get().activeConnection?.id;
			if (!target && connectionId && cwd && experience !== "chat") {
				await safeStorage().setItem(`mica.last-session-folder.${connectionId}`, repoRoot ?? cwd);
			}
			// dispatch.newSession already registered this socket; selection must consume
			// that ownership instead of issuing a duplicate subscribe.
			ownedServerSubscription = sessionId;
			await get().selectSession(sessionId, { fresh: true, attach: "immediate" });
			if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
			await get().refreshSessions();
			if (!connectionIsCurrent(client, revision)) throw new Error("connection changed");
			return sessionId;
		},

		getBranchPoints: async () => {
			const { client, selectedSessionId: sessionId } = get();
			if (!client || !sessionId) return [];
			const points = await client.send<BranchPoint[]>({ command: "getBranchPoints", sessionId });
			if (connectionIsCurrent(client, get().connectionRevision)) {
				set((state) => ({ branchPoints: { ...state.branchPoints, [sessionId]: points } }));
			}
			return points;
		},

		/**
		 * Text handed back by the last branch, for the composer to pick up.
		 *
		 * The selected user turn stays available as a draft. The user can edit it and
		 * send a new sibling without typing the whole turn again.
		 */
		restoredDraft: null,
		returnedMessage: null,
		consumeRestoredDraft: () => {
			const draft = get().restoredDraft;
			if (draft !== null) set({ restoredDraft: null });
			return draft;
		},

		/** Move the active leaf to a point in this session's tree. */
		branch: async (entryId: string) => {
			const { client, selectedSessionId: sessionId } = get();
			const revision = get().connectionRevision;
			if (!client || !sessionId || get().branching[sessionId]) return;

			set((state) => ({
				branching: { ...state.branching, [sessionId]: true },
			}));

			try {
				let points = get().branchPoints[sessionId] ?? [];
				if (!points.some((point) => point.entryId === entryId)) {
					points = await client.send<BranchPoint[]>({ command: "getBranchPoints", sessionId });
				}
				const selectedText = points.find((point) => point.entryId === entryId)?.text ?? "";
				await ensureLiveSession(sessionId, client);
				const result = await client.send<{
					cancelled: boolean;
					text: string;
					branchPoints: BranchPoint[];
				}>({
					command: "branch",
					sessionId,
					entryId,
				});
				if (!connectionIsCurrent(client, revision)) return;
				if (result.cancelled) {
					set((state) => ({
						errors: {
							...state.errors,
							[sessionId]: {
								code: "invalid_state",
								message: "omp declined to rewind, usually because a turn is still running",
								retryable: true,
							},
						},
					}));
					return;
				}

				await readHistory(sessionId, true);
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({
					branchPoints: {
						...state.branchPoints,
						[sessionId]: result.branchPoints,
					},
					restoredDraft:
						selectedText.length > 0 ? selectedText : result.text.length > 0 ? result.text : null,
				}));
			} catch (error) {
				if (!connectionIsCurrent(client, revision)) return;
				set((state) => ({ errors: { ...state.errors, [sessionId]: asProtocolError(error) } }));
			} finally {
				if (connectionIsCurrent(client, revision)) {
					set((state) => ({
						branching: { ...state.branching, [sessionId]: false },
					}));
				}
			}
		},
	};
});

export const selectTimeline =
	(sessionId: string | null) =>
	(state: Store): Timeline =>
		sessionId ? timelineFor(state.timelines, sessionId) : emptyTimeline();

/*
 * Reload the page instead of hot-swapping this module.
 *
 * The store is created once when this module runs, and it owns the WebSocket. A hot
 * swap runs the module again, so the components read a second, fresh store whose
 * `client` is still null while the live socket stays with the old one. Every action
 * that starts with `if (!client) return` then does nothing at all: no request, no
 * error, no change on screen. Reloading costs the open panel and the scroll position,
 * which is far cheaper than a UI that looks alive and answers nothing.
 */
import.meta.hot?.accept(() => {
	window.location.reload();
});
