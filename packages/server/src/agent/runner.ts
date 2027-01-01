import {
	HostCommandError,
	type HostSessionClient,
	type HostToolSpec,
	type SessionCommandInput,
} from "@mica/agent-host";
import type {
	GitHubWatchDeliveryState,
	OpenSessionCommand,
	QueuedInput,
	ResponseData,
} from "@mica/agent-host/wire";
import {
	type ChatMessage,
	type ContentPart,
	type GitHubWatch,
	type ImagePart,
	isSlashCommandText,
	type McpLogEntry,
	type McpStatus,
	MicaError,
	type ModelInfo,
	type ModelRef,
	type ModelRole,
	type ProjectTrustQuestion,
	type RemoveQueuedResult,
	type SessionEvent,
	type SessionExperience,
	type SessionState,
	type SessionStats,
	type SlashCommand,
	type SubagentTranscript,
	sessionHasBackgroundWork,
	type ThinkingLevel,
} from "@mica/protocol";
import { authorizeBridgedCwd } from "../approvals/policy.ts";
import type { DiagnosticLogger } from "../logging.ts";
import { pageByTurns, type UnpositionedMessagePage } from "../sessions/paging.ts";
import { readSubagentTranscript, subagentOutputPath } from "../subagents/transcript.ts";
import type { OperationPreview, PreparedOperation } from "../tools/prepared.ts";
import { isWorthTitling, normalizeTitle, titleFromFirstMessage } from "./titles.ts";

/** The built-in tools exposed by base Pi. */
const BUILTIN_TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
/*
 * What a session is actually offered.
 *
 * `find` and `ls` are left out because our `glob` answers both questions and skips
 * what git ignores, which those two do not. Leaving them in place would leave the
 * choice to habit, and habit is what sent searches into `node_modules`. Naming a
 * tool here is the only way to withhold it: `excludeTools` filters the active name
 * list that a host tool of the same name shares, so it would remove ours as well.
 */
const OFFERED_BUILTINS = BUILTIN_TOOLS.filter((name) => name !== "find" && name !== "ls");
const DEFAULT_PAGE_LIMIT = 100;
const MCP_LOG_LIMIT = 50;

export type HostToolResult =
	| string
	| {
			output: string;
			details?: unknown;
			isError?: boolean;
			/**
			 * Pictures for the model, which `details` is not.
			 *
			 * An image costs context in proportion to its pixels, so a tool sends one
			 * only when the model asked to look rather than on every capture.
			 */
			images?: ImagePart[];
			/** End the agent loop after this call, so the model is not asked for another reply. */
			terminate?: boolean;
			handoff?: (leafId: string) => void;
	  };

export type HostToolExecutionContext = {
	/** Child runtime that made the call, when the host routed one. */
	agentId?: string;
	/** Effective cwd of the runtime that made the call. */
	cwd?: string;
};

export type HostToolRegistration = HostToolSpec & {
	prepare?: (params: unknown, context?: HostToolExecutionContext) => Promise<PreparedOperation>;
	execute: (
		params: unknown,
		signal: AbortSignal,
		context?: HostToolExecutionContext,
		/** Show progress while the call runs, such as a command's output so far. */
		update?: (output: string) => void,
	) => Promise<HostToolResult> | HostToolResult;
};

export type HostApprovalRequest = {
	toolName: string;
	input: unknown;
	scope?: string;
	effectiveOperation?: unknown;
	version?: unknown;
	preview?: OperationPreview;
};

export type AgentRunnerOptions = {
	/** Working directory for the host session. */
	cwd: string;
	experience?: SessionExperience;
	/** The paired PC this session's shell and file tools run on. */
	pc?: OpenSessionCommand["pc"];
	project?: OpenSessionCommand["project"];
	/** Whether the folder's own extensions, MCP servers and settings load. */
	projectTrusted?: boolean;
	/** Shown with the state until a person answers it. */
	projectTrust?: ProjectTrustQuestion | undefined;
	/** The session transport owned by the per-project host pool. */
	host: HostSessionClient;
	/** Existing transcript to attach. Omit when the caller is creating a session. */
	sessionPath?: string;
	/** Parent transcript when creating a fresh session as a fork. */
	parentSessionPath?: string;
	/** `provider/model`, for example `anthropic/claude-sonnet-5`. */
	model?: string;
	/** Optional server-owned local title generator. */
	generateTitle?: (message: string) => Promise<string | null>;
	thinkingLevel?: ThinkingLevel;
	modelRoles?: ModelRole[];
	getModelRoles?: () => Promise<ModelRole[]>;
	/** Tools implemented by the server and advertised to base Pi. */
	customTools?: HostToolRegistration[];
	/** Additional tool policy supplied by the supervisor. */
	tools?: string[];
	excludeTools?: string[];
	readOnly?: boolean;
	planning?: boolean;
	approvalGate?: boolean;
	/** Structured server diagnostics. */
	diagnostics?: DiagnosticLogger;
	/** Resolve an approval request emitted by the host's extension hook. */
	onApprovalRequest?: (
		request: HostApprovalRequest,
	) => Promise<{ allow: boolean; reason?: string }> | { allow: boolean; reason?: string };
	/** Emitted for every protocol event. */
	onEvent: (event: SessionEvent) => void;
	/**
	 * Emitted when the branch this session reads changes.
	 *
	 * `undefined` means the newest entry, which is where a child starts and where an
	 * append puts it back. The child keeps this in memory only, so somebody outside has
	 * to write it down for it to outlive the child.
	 */
	onLeafChange?: (leafId: string | null | undefined) => void;
	/** The branch this session was left on, applied while opening. */
	initialLeafId?: string | null;
	/** The remembered branch is not in the file any more, so it should be forgotten. */
	onLeafUnavailable?: (leafId: string | null) => void;
};

export type NewSessionCommit = (state: SessionState) => void | Promise<void>;

type TreeNavigationReport = {
	requestId?: string;
	leafId?: string | null;
	cancelled?: boolean;
	error?: string;
};

type PendingTool = { controller: AbortController };
type PendingTurn = { resolve: () => void };
type SelectedModelState = { model?: ModelRef; thinkingLevel?: ThinkingLevel };
/**
 * One host command with its session key removed.
 *
 * Taken from the client rather than restated here. A plain
 * `Omit<SessionCommand, "sessionKey">` collapses the union into its common
 * keys, which is only `type`, so every other field would be rejected as
 * unknown. The client's version distributes over the union properly.
 */
type SessionRequest = SessionCommandInput;

export class AgentRunner {
	#options: AgentRunnerOptions;
	#host: HostSessionClient;
	#started = false;
	#stopped = false;
	#dead = false;
	#hostOpened = false;
	#sink: (event: SessionEvent) => void;
	#unsubscribers: Array<() => void> = [];
	#sessionPath: string | undefined;
	#lastState: SessionState | undefined;
	#children = new Map<
		string,
		{ rootSessionId: string; cwd: string; allowedTools: string[] | null; deniedTools: string[] }
	>();
	#selectedModelState: SelectedModelState | undefined;
	#inFlight: ChatMessage | null = null;
	#turnActive = false;
	#stopping = false;
	#pendingTurns = new Set<PendingTurn>();
	#pendingTools = new Map<string, PendingTool>();
	#customTools: HostToolRegistration[];
	/**
	 * Every host tool ever offered, by name. A host session can only activate tools it
	 * registered at open, so a reopen must register this superset, not the narrowed
	 * `#customTools` (`propose_plan` comes and goes with planning).
	 */
	#registeredTools = new Map<string, HostToolRegistration>();
	#handoffs = new Map<string, (leafId: string) => void>();
	#toolExecutors = new Map<string, HostToolRegistration["execute"]>();
	#activeTreeLeafId: string | null | undefined;
	/** The last MCP snapshot this session's adapter published, for a late subscriber. */
	#mcpStatus: McpStatus | undefined;
	/** The adapter's own notices, so a late subscriber still sees why a server failed. */
	#mcpLog: McpLogEntry[] = [];
	#autoTitleTried = false;
	#autoTitleInFlight = false;
	#autoTitleRetryRequested = false;
	#autoTitleGeneration = 0;
	#transcriptResetCount = 0;
	#treeNavigationWaiters = new Map<string, (report: TreeNavigationReport) => void>();
	#subagentTranscriptCursors = new Map<
		string,
		{ sessionFile: string; nextByte: number; nextIndex: number }
	>();
	#onDied: ((runner: AgentRunner, reason: string) => void) | null = null;

	constructor(options: AgentRunnerOptions) {
		this.#options = options;
		this.#host = options.host;
		this.#sink = options.onEvent;
		this.#customTools = [...(options.customTools ?? [])];
		for (const tool of this.#customTools) {
			this.#toolExecutors.set(tool.name, tool.execute);
			this.#registeredTools.set(tool.name, tool);
		}
	}

	setEventSink(sink: (event: SessionEvent) => void): void {
		this.#sink = sink;
	}

	get started(): boolean {
		return this.#started;
	}

	get isStreaming(): boolean {
		return (
			!this.#stopped && !this.#dead && (this.#turnActive || this.#lastState?.isStreaming === true)
		);
	}

	/** Whether what ran was told to stop, and nothing has started since. */
	get isStopping(): boolean {
		return this.#stopping;
	}

	get hasBackgroundWork(): boolean {
		return !this.#stopped && !this.#dead && sessionHasBackgroundWork(this.#lastState);
	}

	get hasQueuedMessages(): boolean {
		return !this.#stopped && !this.#dead && (this.#lastState?.queuedMessageCount ?? 0) > 0;
	}

	/** Whether the user stopped the agent, so what waits needs a new message from them. */
	get queueParked(): boolean {
		return this.hasQueuedMessages && this.#lastState?.queueParked === true;
	}

	get activeTreeLeafId(): string | null | undefined {
		return this.#activeTreeLeafId;
	}

	get experience(): SessionExperience {
		return this.#options.experience ?? "code";
	}

	get pc(): AgentRunnerOptions["pc"] {
		return this.#options.pc;
	}

	get project(): AgentRunnerOptions["project"] {
		return this.#options.project;
	}

	/**
	 * What the MCP adapter last said about this session's servers.
	 *
	 * Held because the adapter publishes on change, and a browser that subscribes
	 * afterwards would otherwise see nothing until a server happened to move.
	 */
	get mcpStatus(): McpStatus | undefined {
		return this.#mcpStatus;
	}

	get mcpLog(): readonly McpLogEntry[] {
		return this.#mcpLog;
	}

	/** Record the branch being read, and tell whoever is keeping it for us. */
	#setActiveTreeLeaf(leafId: string | null | undefined): void {
		if (this.#activeTreeLeafId === leafId) return;
		this.#activeTreeLeafId = leafId;
		this.#options.onLeafChange?.(leafId);
	}

	resolveTreeNavigation(report: TreeNavigationReport): void {
		if (report.leafId !== undefined) this.#setActiveTreeLeaf(report.leafId);
		if (!report.requestId) return;
		const waiter = this.#treeNavigationWaiters.get(report.requestId);
		if (!waiter) return;
		this.#treeNavigationWaiters.delete(report.requestId);
		waiter(report);
	}

	get inFlightMessage(): ChatMessage | null {
		return this.#inFlight;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#stopped = false;
		this.#dead = false;
		this.#installHostListeners();
		const startedAt = performance.now();
		try {
			const initialLeafId = this.#options.initialLeafId;
			const opened = await this.#host.open({
				...this.#openOptions(),
				...(initialLeafId === undefined ? {} : { initialLeafId }),
			});
			const openedAt = performance.now();
			if (this.#dead)
				throw new MicaError("agent_unavailable", "the agent host went away while opening");
			this.#hostOpened = true;
			if (initialLeafId !== undefined) {
				if (opened.leafId === undefined) await this.#applyInitialLeaf();
				else if (!opened.state.isStreaming) this.#setActiveTreeLeaf(opened.leafId);
			}
			const leafAt = performance.now();
			this.#started = true;
			this.#sessionPath = opened.sessionPath ?? opened.state.sessionPath;
			this.#lastState = opened.state;
			this.#rememberSelectedModel(opened.state);
			this.#turnActive = opened.state.isStreaming;
			this.#safeSink({ type: "state", state: this.#stateWithSelectedRoute(opened.state) });
			/*
			 * Split, because the total said nothing about which half was slow. One of
			 * these took sixty seconds on a real server and the other twenty-three
			 * milliseconds, and the one number they were reported as could not say so.
			 */
			this.#options.diagnostics?.info("agent.host.ready", {
				durationMs: Math.round(performance.now() - startedAt),
				openMs: Math.round(openedAt - startedAt),
				leafMs: Math.round(leafAt - openedAt),
				...opened.stages,
				cwd: this.#options.cwd,
			});
		} catch (error) {
			this.#removeHostListeners();
			this.#options.diagnostics?.error("agent.host.open_failed", {
				errorMessage: error instanceof Error ? error.message : String(error),
				durationMs: Math.round(performance.now() - startedAt),
			});
			if (error instanceof MicaError) throw error;
			throw new MicaError("agent_unavailable", "the agent host failed to open the session", {
				cause: error,
				retryable: true,
			});
		}
	}

	/**
	 * Fall back for hosts that cannot restore the branch during open, and report a
	 * saved entry that is no longer in the transcript.
	 */
	async #applyInitialLeaf(): Promise<void> {
		const leafId = this.#options.initialLeafId;
		if (leafId === undefined) return;
		try {
			await this.#send<"ok">({ type: "session.setLeaf", leafId, restore: true });
		} catch (error) {
			/*
			 * Only a missing entry is worth forgetting. Anything else means the host could
			 * not do it just now, and treating that as proof the branch is gone would undo
			 * a revert somebody asked for once and meant.
			 */
			const gone = (error as { code?: string } | undefined)?.code === "bad_request";
			if (gone) this.#options.onLeafUnavailable?.(leafId);
			this.#options.diagnostics?.info("agent.leaf.unavailable", {
				leafId,
				forgotten: gone,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async closeForHandoff(): Promise<void> {
		// A retry joins an in-flight close or confirms that the writer is already gone.
		const close = () =>
			this.#host.close().catch((error: unknown) => {
				if (!(error instanceof HostCommandError && error.code === "unknown_session")) throw error;
			});
		await close()
			.catch(close)
			.catch(async (error: unknown) => {
				const closed = await this.#host.send({ type: "session.state" }).then(
					() => false,
					(status: unknown) =>
						status instanceof HostCommandError && status.code === "unknown_session",
				);
				if (!closed) throw error;
			});
		this.#hostOpened = false;
		await this.stop();
	}

	async stop(): Promise<void> {
		this.#stopped = true;
		this.#autoTitleGeneration += 1;
		this.#autoTitleRetryRequested = false;
		this.#abortPendingTools();
		this.#handoffs.clear();
		for (const pending of this.#pendingTurns) pending.resolve();
		this.#pendingTurns.clear();
		this.#started = false;
		this.#subagentTranscriptCursors.clear();
		this.#turnActive = false;
		this.#lastState = undefined;
		this.#children.clear();
		this.#inFlight = null;
		this.#removeHostListeners();
		if (!this.#hostOpened) return;
		this.#hostOpened = false;
		await this.#host.close();
	}

	setDeathHandler(onDied: (runner: AgentRunner, reason: string) => void): void {
		this.#onDied = onDied;
	}
	/** The working directory this session runs in. */
	get cwd(): string {
		return this.#options.cwd;
	}

	async setCustomTools(tools: HostToolRegistration[]): Promise<string[]> {
		this.#customTools = [...tools];
		this.#toolExecutors.clear();
		for (const tool of this.#customTools) {
			this.#toolExecutors.set(tool.name, tool.execute);
			this.#registeredTools.set(tool.name, tool);
		}
		const hostTools: HostToolSpec[] = this.#customTools.map(
			({ execute: _execute, prepare: _prepare, ...spec }) => spec,
		);
		const result = await this.#send<"toolNames">({
			type: "session.setHostTools",
			hostTools,
		});
		return result.names;
	}

	async setPlanning(planning: boolean): Promise<void> {
		await this.#send<"ok">({ type: "session.setPlanning", planning });
		this.#options.planning = planning;
	}

	async notice(text: string): Promise<void> {
		await this.#host.send<"ok">({ type: "session.notice", text });
	}

	async resumeInterrupted(
		options: Omit<Extract<SessionCommandInput, { type: "session.resumeInterrupted" }>, "type">,
	) {
		const result = await this.#host.send<"interruptedResume">({
			type: "session.resumeInterrupted",
			...options,
		});
		return result.state;
	}

	async deliverGitHubWatch(watch: GitHubWatch, probe?: boolean): Promise<GitHubWatchDeliveryState> {
		if (!this.#hostOpened || this.#stopped || this.#dead) return "deferred";
		const result = await this.#host.send<"githubWatchDelivery">({
			type: "session.deliverGitHubWatch",
			watch,
			...(probe ? { probe } : {}),
		});
		return result.state;
	}

	async prompt(text: string, images?: ImagePart[]): Promise<void> {
		await this.#startTurn({
			type: "session.prompt",
			text,
			...(images ? { images } : {}),
			...(this.#options.getModelRoles ? { modelRoles: await this.#options.getModelRoles() } : {}),
		});
	}

	async continueTurn(): Promise<void> {
		await this.#startTurn({ type: "session.continue" });
	}

	async #startTurn(
		command: Extract<SessionCommandInput, { type: "session.prompt" | "session.continue" }>,
	): Promise<void> {
		const slash = command.type === "session.prompt" && isSlashCommandText(command.text);
		const started = Promise.withResolvers<void>();
		const waiter = { resolve: started.resolve };
		this.#pendingTurns.add(waiter);
		const reply = this.#send<"ok">(command);
		const result = await Promise.race([
			reply.then(
				() => ({ kind: "reply" as const, ok: true as const }),
				(error) => ({ kind: "reply" as const, ok: false as const, error }),
			),
			started.promise.then(() => ({ kind: "turn" as const })),
		]);
		if (result.kind === "turn") {
			this.#pendingTurns.delete(waiter);
			if (slash)
				void reply.then(
					() => this.#syncState(true),
					() => undefined,
				);
			return;
		}
		this.#pendingTurns.delete(waiter);
		if (!result.ok) throw result.error;
		if (slash) await this.#syncState(true);
	}

	async listCommands(): Promise<SlashCommand[]> {
		return (await this.#send<"commands">({ type: "session.commands" })).commands;
	}

	async stopWorkflow(workflowId: string, workerIndex?: number): Promise<void> {
		if (workerIndex === undefined) {
			await this.#send<"ok">({ type: "session.stopWorkflow", workflowId });
		} else {
			await this.#send<"ok">({ type: "session.stopWorkflowWorker", workflowId, workerIndex });
		}
	}

	async previewWorkflowRecovery(runId: string) {
		return (
			await this.#send<"workflowRecoveryPreview">({
				type: "session.previewWorkflowRecovery",
				runId,
			})
		).preview;
	}

	async resumeWorkflow(runId: string, mode: "continue" | "discard") {
		return (
			await this.#send<"workflowRecoveryRun">({ type: "session.resumeWorkflow", runId, mode })
		).run;
	}

	async getSubagentTranscript(subagentId: string, fromByte?: number): Promise<SubagentTranscript> {
		const sessionId = this.#lastState?.sessionId;
		if (!sessionId) {
			throw new MicaError("session_not_attached", "no host session is attached");
		}
		const sessionFile = subagentOutputPath(this.#options.cwd, sessionId, subagentId);
		const run = this.#lastState?.agentRuns?.[subagentId];
		if (
			run?.workflowId &&
			!this.#lastState?.workflowRuns?.[run.workflowId]?.childAgentIds.includes(subagentId)
		) {
			return { sessionFile, nextByte: 0, reset: true, unavailable: true, messages: [] };
		}
		const previous = this.#subagentTranscriptCursors.get(subagentId);
		const continuing =
			fromByte !== undefined &&
			fromByte > 0 &&
			previous?.sessionFile === sessionFile &&
			previous.nextByte === fromByte;
		const result = await readSubagentTranscript(
			this.#options.cwd,
			sessionId,
			subagentId,
			fromByte,
			continuing ? previous.nextIndex : undefined,
		);
		const startIndex = result.reset ? 0 : (result.messages[0]?.index ?? previous?.nextIndex ?? 0);
		this.#subagentTranscriptCursors.set(subagentId, {
			sessionFile: result.sessionFile,
			nextByte: result.nextByte,
			nextIndex: startIndex + result.messages.length,
		});
		return result;
	}

	async rename(
		title: string,
		options: { onlyIfUnnamed?: boolean } = {},
	): Promise<{ applied: boolean; title?: string }> {
		const clean = normalizeTitle(title);
		if (clean.length === 0)
			throw new MicaError("invalid_request", "a session title cannot be blank");
		const before = await this.#send<"state">({ type: "session.state" });
		this.#lastState = before.state;
		this.#rememberSelectedModel(before.state);
		// No streaming guard: a rename appends a name, it does not touch the turn.
		if (options.onlyIfUnnamed && before.state.sessionName) {
			return { applied: false, title: before.state.sessionName };
		}
		const result = await this.#send<"rename">({ type: "session.rename", title: clean });
		await this.#syncState(true);
		return result;
	}

	/** `queued` is for a message a person typed. Only those go on after their Stop. */
	async steer(text: string, images?: ImagePart[], queued?: QueuedInput): Promise<void> {
		await this.#send<"ok">({
			type: "session.steer",
			text,
			...(images ? { images } : {}),
			...(queued ? { queued } : {}),
		});
	}

	async followUp(text: string, images?: ImagePart[], queued?: QueuedInput): Promise<void> {
		await this.#send<"ok">({
			type: "session.followUp",
			text,
			...(images ? { images } : {}),
			...(queued ? { queued } : {}),
		});
		await this.#syncState(true);
	}

	async removeQueued(messageId: string): Promise<RemoveQueuedResult> {
		const { message } = await this.#send<"queuedRemoval">({
			type: "session.removeQueued",
			messageId,
		});
		return message ? { message } : {};
	}

	/** Ends everything, unless `continueQueue` says a person pressed Stop. */
	async abort(options: { continueQueue?: boolean } = {}): Promise<void> {
		this.#stopping = true;
		// Said before the host has done it, so that a turn is not resumed if either process ends now.
		if (this.#lastState)
			this.#safeSink({ type: "state", state: this.#stateWithSelectedRoute(this.#lastState) });
		this.#abortPendingTools();
		this.#handoffs.clear();
		try {
			await this.#send<"ok">({ type: "session.abort", ...options });
		} finally {
			// The host may have sent a call before it read the abort, and it never cancels one itself.
			this.#abortPendingTools();
		}
	}

	/**
	 * Token and cost totals for this session.
	 *
	 * `TurnUsageTracker` seeds itself from this and samples it again at the end
	 * of every turn, so the per-turn ledger is the difference between two of
	 * these readings. `dispatch.ts` also answers the stats panel from it.
	 */
	async getStats(): Promise<SessionStats> {
		return (await this.#send<"stats">({ type: "session.stats" })).stats;
	}

	async getState(): Promise<SessionState> {
		const state = (await this.#send<"state">({ type: "session.state" })).state;
		this.#lastState = state;
		this.#rememberSelectedModel(state);
		return this.#stateWithSelectedRoute(state);
	}

	async getMessages(
		options: { before?: number; limit?: number } = {},
	): Promise<UnpositionedMessagePage> {
		/*
		 * The host pages by turns too, so the reply holds one page rather than the
		 * whole conversation: a long one is tens of megabytes as a single frame, past
		 * the transport's cap for the largest. Paging again here costs nothing and
		 * keeps the answer right against a host that ignores the limit; only it
		 * cannot see past the window it was given, so the host's word on whether
		 * older messages exist is kept.
		 */
		const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
		const result = await this.#send<"messages">({
			type: "session.messages",
			...(options.before !== undefined ? { before: options.before } : {}),
			limit,
		});
		const page = pageByTurns(result.messages, result.totalMessages, options, DEFAULT_PAGE_LIMIT);
		return result.hasOlder === true ? { ...page, hasOlder: true } : page;
	}

	async listModels(): Promise<ModelInfo[]> {
		return (await this.#send<"models">({ type: "session.models" })).models;
	}

	async setModel(
		provider: string,
		modelId: string,
		options: { thinkingLevel?: ThinkingLevel } = {},
	): Promise<void> {
		await this.#send<"ok">({
			type: "session.setModel",
			provider,
			modelId,
			...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
		});
		this.#selectedModelState = {
			model: { provider, id: modelId },
			...(options.thinkingLevel !== undefined ? { thinkingLevel: options.thinkingLevel } : {}),
		};
		await this.#syncState(true);
	}

	async cycleModel(): Promise<void> {
		await this.#send<"ok">({ type: "session.cycleModel" });
		const state = (await this.#send<"state">({ type: "session.state" })).state;
		this.#lastState = state;
		this.#selectedModelState = {
			...(state.model ? { model: state.model } : {}),
			...(state.thinkingLevel ? { thinkingLevel: state.thinkingLevel } : {}),
		};
		this.#safeSink({ type: "state", state: this.#stateWithSelectedRoute(state) });
	}

	async setThinkingLevel(level: ThinkingLevel): Promise<void> {
		await this.#send<"ok">({ type: "session.setThinkingLevel", level });
		this.#selectedModelState = { ...(this.#selectedModelState ?? {}), thinkingLevel: level };
		await this.#syncState(true);
	}

	get projectTrusted(): boolean {
		return this.#options.projectTrusted === true;
	}

	askProjectTrust(question: ProjectTrustQuestion | undefined): void {
		if (!question && !this.#options.projectTrust) return;
		this.#options = { ...this.#options, projectTrust: question };
		if (this.#lastState)
			this.#safeSink({ type: "state", state: this.#stateWithSelectedRoute(this.#lastState) });
	}

	async setProjectTrusted(projectTrusted: boolean): Promise<void> {
		await this.reloadTools(projectTrusted);
		this.#options = { ...this.#options, projectTrusted };
	}

	async reloadTools(projectTrusted?: boolean): Promise<void> {
		if (this.isStreaming)
			throw new MicaError("session_busy", "session must be idle to reload tools");
		try {
			await this.#send<"ok">({
				type: "session.reloadTools",
				...(projectTrusted === undefined ? {} : { projectTrusted }),
			});
		} catch (error) {
			if (error instanceof HostCommandError && error.code === "session_busy")
				throw new MicaError("session_busy", error.message);
			throw error;
		}
		await this.#syncState(true);
	}

	async compact(instructions?: string): Promise<void> {
		const resetCount = this.#transcriptResetCount;
		await this.#send<"ok">({
			type: "session.compact",
			...(instructions !== undefined ? { instructions } : {}),
		});
		this.#inFlight = null;
		if (this.#transcriptResetCount === resetCount) {
			this.#emitTranscriptReset("compact");
		}
		await this.#syncState(true);
	}

	async setAutoCompaction(enabled: boolean): Promise<void> {
		await this.#send<"ok">({ type: "session.setAutoCompaction", enabled });
		await this.#syncState(true);
	}

	async newSession(
		parentSessionPath?: string,
		commit?: NewSessionCommit,
	): Promise<{ cancelled: boolean; state?: SessionState }> {
		const {
			sessionPath: _oldPath,
			parentSessionPath: _oldParentPath,
			...withoutPath
		} = this.#openOptions();
		// A fresh session has no history to restore a model from, so it carries this one's.
		const model = this.#selectedModelState?.model ?? this.#lastState?.model;
		const thinkingLevel = this.#selectedModelState?.thinkingLevel ?? this.#lastState?.thinkingLevel;
		const opened = await this.#reopen({
			...withoutPath,
			...(model ? { model: { provider: model.provider, modelId: model.id } } : {}),
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			...(parentSessionPath !== undefined ? { parentSessionPath } : {}),
		});
		const state = opened.state;
		this.#adoptOpened(opened, "session-switch");
		const committed = this.#stateWithSelectedRoute(state);
		await commit?.(committed);
		this.#safeSink({ type: "state", state: committed });
		return { cancelled: false, state: committed };
	}

	async getBranchPoints(): Promise<Array<{ entryId: string; text: string }>> {
		return (await this.#send<"branchPoints">({ type: "session.branchPoints" })).points;
	}

	async branch(entryId: string): Promise<{ cancelled: boolean; text: string }> {
		if (this.isStreaming) return { cancelled: true, text: "" };
		const resetCount = this.#transcriptResetCount;
		const result = await this.#send<"branch">({ type: "session.branch", entryId });
		if (!result.cancelled) {
			this.#inFlight = null;
			if (this.#transcriptResetCount === resetCount) {
				this.#emitTranscriptReset("branch");
			}
			await this.#syncState(true);
		}
		return result;
	}

	/**
	 * Put the reading position back on a remembered entry.
	 *
	 * Not `branch`, which replaces the entry it is given and would step to the parent of
	 * a prompt. Throws when the entry is not in the file, which is how a branch that has
	 * been rewritten away is noticed.
	 */
	async setLeaf(leafId: string | null): Promise<void> {
		await this.#send<"ok">({ type: "session.setLeaf", leafId });
	}

	async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
		const opened = await this.#reopen({ ...this.#openOptions(), sessionPath });
		this.#adoptOpened(opened, "session-switch");
		this.#safeSink({ type: "state", state: this.#stateWithSelectedRoute(opened.state) });
		return { cancelled: false };
	}
	async #reopen(options: Omit<OpenSessionCommand, "type" | "sessionKey">): Promise<{
		state: SessionState;
		sessionPath?: string;
	}> {
		this.#abortPendingTools();
		if (this.#hostOpened) await this.#host.close();
		const opened = await this.#host.open(options);
		this.#hostOpened = true;
		// Open activates every registered tool; put the active selection back.
		if (this.#customTools.length !== this.#registeredTools.size) {
			await this.#send<"toolNames">({
				type: "session.setHostTools",
				hostTools: this.#customTools.map(
					({ execute: _execute, prepare: _prepare, ...spec }) => spec,
				),
			});
		}
		return opened;
	}

	#installHostListeners(): void {
		this.#removeHostListeners();
		this.#unsubscribers.push(this.#host.onEvent((event) => this.#handleEvent(event)));
		this.#unsubscribers.push(this.#host.onToolCall((call) => void this.#routeToolCall(call)));
		const unsubscribeHandoff = this.#host.onHandoff?.(({ callId, leafId }) => {
			const complete = this.#handoffs.get(callId);
			this.#handoffs.delete(callId);
			complete?.(leafId);
		});
		if (unsubscribeHandoff) this.#unsubscribers.push(unsubscribeHandoff);
		this.#unsubscribers.push(this.#host.onApproval((request) => void this.#routeApproval(request)));
		this.#unsubscribers.push(
			this.#host.onGone((reason) => {
				this.#declareDead(reason);
			}),
		);
		if ("onGap" in this.#host && typeof this.#host.onGap === "function") {
			this.#unsubscribers.push(
				this.#host.onGap(() => {
					this.#safeSink({
						type: "session.error",
						error: {
							code: "invalid_state",
							message: "the host stream skipped an event; reload this session",
							retryable: true,
						},
					});
				}),
			);
		}
	}

	#removeHostListeners(): void {
		for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
	}
	#openOptions(): Omit<OpenSessionCommand, "type" | "sessionKey"> {
		const registered = [...this.#registeredTools.values()];
		const hostTools: HostToolSpec[] = registered.map(
			({ execute: _execute, prepare: _prepare, ...spec }) => spec,
		);
		const registeredNames = registered.map((tool) => tool.name);
		const toolNames = [
			...new Set([
				...(this.#options.tools ?? (this.#options.experience === "chat" ? [] : OFFERED_BUILTINS)),
				...registeredNames,
			]),
		];
		/*
		 * A host tool of the same name replaces base Pi's built-in, and nothing here
		 * has to arrange that: `AgentSession` builds its registry from the built-ins
		 * and then sets every custom tool over the top, so ours wins on a name clash.
		 *
		 * Excluding the built-in instead would remove both. `excludeTools` filters the
		 * active name list, which the custom tool shares, so `read` would name nothing
		 * at all and the model would be told the tool does not exist.
		 */
		const options: Omit<OpenSessionCommand, "type" | "sessionKey"> = {
			cwd: this.#options.cwd,
			experience: this.#options.experience ?? "code",
			...(this.#options.pc ? { pc: this.#options.pc } : {}),
			...(this.#options.project ? { project: this.#options.project } : {}),
			projectTrusted: this.projectTrusted,
			...(this.#options.modelRoles !== undefined ? { modelRoles: this.#options.modelRoles } : {}),
			tools: toolNames,
			...(this.#options.excludeTools ? { excludeTools: this.#options.excludeTools } : {}),
			...(this.#options.sessionPath ? { sessionPath: this.#options.sessionPath } : {}),
			...(this.#options.parentSessionPath
				? { parentSessionPath: this.#options.parentSessionPath }
				: {}),
			...(this.#options.model ? { model: parseModel(this.#options.model) } : {}),
			...(this.#options.thinkingLevel !== undefined
				? { thinkingLevel: this.#options.thinkingLevel }
				: {}),
			...(hostTools.length > 0 ? { hostTools } : {}),
			...(this.#options.approvalGate !== undefined
				? { approvalGate: this.#options.approvalGate }
				: {}),
			...(this.#options.readOnly === true ? { readOnly: true } : {}),
			...(this.#options.planning !== undefined ? { planning: this.#options.planning } : {}),
		};
		return options;
	}

	#send<T extends ResponseData["kind"]>(
		command: SessionRequest,
	): Promise<Extract<ResponseData, { kind: T }>> {
		if (!this.#started && !this.#hostOpened) {
			throw new MicaError("session_not_attached", "no host session is attached");
		}
		return this.#host.send<T>(command).then((result) => {
			/*
			 * Every session answer says which branch the child is reading. Taken from the
			 * answer rather than worked out from the command, because the same command can
			 * append, move, or leave the branch alone. A command that fails never gets
			 * here, so a rejected one cannot move what we believe. The newest entry
			 * is not kept by name: the session grows past it, and reopened there after a
			 * crash it would lose what came after.
			 */
			if ("leafId" in result)
				this.#setActiveTreeLeaf(result.leafIsNewest ? undefined : result.leafId);
			return result;
		});
	}

	#handleEvent(event: SessionEvent): void {
		/*
		 * What goes out can differ from what came in: a text delta leaves here stamped
		 * with where it belongs, so replaying it lands on the same characters instead
		 * of appending them a second time.
		 */
		let outgoing: SessionEvent = event;
		let mcpLogChanged = false;
		switch (event.type) {
			case "execution.child":
				if (!event.active) this.#children.delete(event.agentId);
				else if (event.rootSessionId === this.#lastState?.sessionId && this.#children.size < 1024)
					this.#children.set(event.agentId, {
						rootSessionId: event.rootSessionId,
						cwd: event.cwd,
						allowedTools: event.allowedTools,
						deniedTools: event.deniedTools,
					});
				return;
			case "agent.start":
			case "turn.start":
				if (event.type === "agent.start") this.#stopping = false;
				this.#turnActive = true;
				/*
				 * A turn appends, and an append puts the child back on the newest entry.
				 *
				 * That is what the leaf already means, but it was only ever learned from
				 * a command answer — and a turn answers none: every command but a reply
				 * or an abort queues behind `session.prompt` for as long as the turn
				 * runs. So the last thing we heard stayed latched, and on a new session
				 * that is the model entry written before the first message. It was then
				 * written down, and every later read asked for the branch ending there:
				 * a conversation of thirty-five messages came back as none, and stayed
				 * that way across restarts because the file had it.
				 *
				 * Clearing it here says what the turn already tells us, at the moment it
				 * starts, rather than waiting for an answer that will not come until the
				 * work is done. A rewind still survives a reopen; it stops surviving the
				 * next turn, which is the turn that appended past it.
				 */
				this.#setActiveTreeLeaf(undefined);
				for (const waiter of this.#pendingTurns) waiter.resolve();
				this.#pendingTurns.clear();
				break;
			case "agent.end":
				this.#turnActive = false;
				this.#inFlight = null;
				break;
			case "transcript.reset":
				this.#transcriptResetCount += 1;
				this.#inFlight = null;
				break;
			case "state":
				this.#lastState = event.state;
				this.#turnActive = event.state.isStreaming;
				this.#rememberSelectedModel(event.state);
				break;
			case "message.start":
				if (event.message.role === "assistant") this.#inFlight = event.message;
				break;
			case "message.snapshot":
				if (event.message.role === "assistant") this.#inFlight = event.message;
				break;
			case "message.end":
				if (event.message.role === "assistant") this.#inFlight = event.message;
				break;
			case "part.start":
			case "part.delta":
			case "part.toolcall":
			case "part.end":
				outgoing = this.#applyPartEvent(event);
				break;
			case "mcp.status":
				this.#mcpStatus = event.status;
				break;
			case "extension.notice":
				// Every adapter line starts with "MCP"; nothing else here is about its servers.
				if (/^MCP\b/.test(event.message)) {
					this.#mcpLog = [
						...this.#mcpLog,
						{ level: event.level, message: event.message, at: Date.now() },
					].slice(-MCP_LOG_LIMIT);
					mcpLogChanged = true;
				}
				break;
		}
		this.#safeSink(outgoing);
		if (mcpLogChanged) this.#safeSink({ type: "mcp.log", entries: this.#mcpLog });
		// At the start as well as the end: the opening message is all a title needs,
		// and waiting for the turn left a long one unnamed for as long as it ran.
		if (event.type === "agent.start" || event.type === "agent.end") {
			void this.#syncState(true).then((state) => this.#maybeAutoTitle(state));
		}
	}

	/**
	 * Keep the message being written, and say where each fragment goes.
	 *
	 * The host forwards a delta with no position, because its own reader only ever
	 * appends. A client cannot: it commits a history page and replays the events that
	 * arrived around it, and an unpositioned delta replayed over a page that already
	 * carried it appends the same characters twice. That is what made a transcript
	 * garble itself for as long as a turn ran when a device joined mid-turn.
	 *
	 * This already tracks the message, so it already knows the position. Returning the
	 * event with the position on it costs nothing and makes a replay a write rather
	 * than an append. An event we cannot place (no in-flight message of that id) goes
	 * out as it came, which is the behaviour before this.
	 */
	#applyPartEvent(
		event: Extract<
			SessionEvent,
			{ type: "part.start" | "part.delta" | "part.toolcall" | "part.end" }
		>,
	): SessionEvent {
		const message = this.#inFlight;
		if (!message || message.id !== event.messageId || message.role !== "assistant") return event;
		const content = [...message.content];
		if (event.type === "part.end") {
			content[event.contentIndex] = event.part;
		} else if (event.type === "part.toolcall") {
			const previous = content[event.contentIndex];
			const id = previous?.type === "toolCall" ? previous.id : "";
			content[event.contentIndex] = {
				type: "toolCall",
				id,
				name: event.name,
				arguments: event.arguments ?? {},
			};
		} else if (event.type === "part.start") {
			content[event.contentIndex] =
				event.channel === "text"
					? { type: "text", text: "" }
					: event.channel === "thinking"
						? { type: "thinking", thinking: "" }
						: { type: "toolCall", id: "", name: "", arguments: {} };
		}
		let outgoing: SessionEvent = event;
		if (event.type === "part.delta") {
			const existing = content[event.contentIndex];
			if (event.channel === "text") {
				const text = existing?.type === "text" ? existing.text : "";
				const offset = event.offset ?? text.length;
				outgoing = { ...event, offset };
				content[event.contentIndex] = {
					type: "text",
					text: `${text.slice(0, offset)}${event.delta}${text.slice(offset + event.delta.length)}`,
				};
			} else if (event.channel === "thinking") {
				const thinking = existing?.type === "thinking" ? existing.thinking : "";
				const offset = event.offset ?? thinking.length;
				outgoing = { ...event, offset };
				content[event.contentIndex] = {
					type: "thinking",
					thinking: `${thinking.slice(0, offset)}${event.delta}${thinking.slice(offset + event.delta.length)}`,
				};
			}
		}
		this.#inFlight = {
			...message,
			content: content.filter((part): part is ContentPart => part !== undefined),
		};
		return outgoing;
	}

	/**
	 * Run a tool the server owns, on the child's behalf.
	 *
	 * Logged at both ends. A host tool is the one place where a turn can wait on
	 * this process indefinitely by design, so when one appears to hang the log has
	 * to say whether the call arrived and which executor took it. Without these two
	 * lines the record went quiet at `tool.start` and said nothing more.
	 */
	async #routeToolCall(call: {
		callId: string;
		name: string;
		arguments: unknown;
		rootSessionId?: string;
		agentId?: string;
		cwd?: string;
	}): Promise<void> {
		const controller = new AbortController();
		this.#pendingTools.set(call.callId, { controller });
		this.#options.diagnostics?.debug("agent.hostTool.call", {
			toolName: call.name,
			callId: call.callId,
			known: this.#toolExecutors.has(call.name),
		});
		try {
			if (call.name === "mica:model-roles") {
				const roles = (await this.#options.getModelRoles?.()) ?? this.#options.modelRoles ?? [];
				await this.#host.resolveToolCall(call.callId, JSON.stringify(roles));
				return;
			}
			const authorizeCall = () => {
				if (call.agentId !== undefined) {
					const child = this.#children.get(call.agentId);
					if (!child || child.rootSessionId !== call.rootSessionId || !call.cwd)
						throw new Error("Unknown child execution identity");
					if (
						child.deniedTools.includes(call.name) ||
						(child.allowedTools !== null && !child.allowedTools.includes(call.name))
					)
						throw new Error(`Child execution policy denies ${call.name}`);
					try {
						authorizeBridgedCwd(this.#options.cwd, call.cwd);
					} catch {
						authorizeBridgedCwd(child.cwd, call.cwd);
					}
				} else if (call.cwd) authorizeBridgedCwd(this.#options.cwd, call.cwd);
				if (call.rootSessionId !== undefined && call.rootSessionId !== this.#lastState?.sessionId)
					throw new Error("Host tool root identity is outside session policy");
				if (call.agentId !== undefined && (!call.rootSessionId || !call.cwd))
					throw new Error("Child host tool call is missing execution identity");
				if (
					this.#options.readOnly &&
					(call.agentId !== undefined ||
						this.#registeredTools.get(call.name)?.prepare !== undefined) &&
					![
						"read",
						"grep",
						"glob",
						"find",
						"ls",
						"web_search",
						"fetch_content",
						"get_search_content",
						"search_memory",
						"list_services",
						"artifact",
					].includes(call.name)
				)
					throw new Error(`Execution policy denies ${call.name}`);
			};
			authorizeCall();
			const execute = this.#toolExecutors.get(call.name);
			if (!execute) {
				this.#options.diagnostics?.warn("agent.hostTool.unknown", {
					toolName: call.name,
					offered: [...this.#toolExecutors.keys()].join(","),
				});
				await this.#host.resolveToolCall(call.callId, `unknown host tool: ${call.name}`, true);
				return;
			}
			const prepare = this.#registeredTools.get(call.name)?.prepare;
			const prepared = prepare
				? await prepare(call.arguments, {
						cwd: call.cwd ?? this.#options.cwd,
						...(call.agentId === undefined ? {} : { agentId: call.agentId }),
					})
				: undefined;
			if ((prepared !== undefined || call.agentId !== undefined) && this.#options.approvalGate) {
				const decision = this.#options.onApprovalRequest
					? await this.#options.onApprovalRequest({
							toolName: call.name,
							input: call.arguments,
							scope: call.cwd ?? this.#options.cwd,
							effectiveOperation: call.arguments,
							...(prepared === undefined
								? {}
								: { version: prepared.version, preview: prepared.preview }),
						})
					: { allow: true };
				if (!decision.allow) {
					await this.#host.resolveToolCall(
						call.callId,
						decision.reason ?? `host tool denied: ${call.name}`,
						true,
					);
					return;
				}
			}
			const context =
				call.agentId === undefined && call.cwd === undefined
					? undefined
					: {
							...(call.agentId === undefined ? {} : { agentId: call.agentId }),
							...(call.cwd === undefined ? {} : { cwd: call.cwd }),
						};
			authorizeCall();
			if (!this.#toolExecutors.has(call.name))
				throw new Error(`Execution policy denies ${call.name}`);
			if (controller.signal.aborted) throw new Error("Tool call cancelled");
			const result = prepared
				? await prepared.commit()
				: await execute(call.arguments, controller.signal, context, (output) => {
						if (!controller.signal.aborted)
							void this.#host.updateToolCall?.(call.callId, output).catch(() => undefined);
					});
			const output = typeof result === "string" ? result : result.output;
			const isError = typeof result === "string" ? false : result.isError === true;
			this.#options.diagnostics?.debug("agent.hostTool.settled", {
				toolName: call.name,
				callId: call.callId,
				isError,
			});
			const details = typeof result === "string" ? undefined : result.details;
			const images = typeof result === "string" ? undefined : result.images;
			const terminate = typeof result === "string" ? undefined : result.terminate;
			const handoff = typeof result === "string" ? undefined : result.handoff;
			if (handoff && !isError) this.#handoffs.set(call.callId, handoff);
			await this.#host.resolveToolCall(
				call.callId,
				output,
				isError,
				details,
				images,
				terminate,
				handoff !== undefined,
			);
		} catch (error) {
			this.#handoffs.delete(call.callId);
			const output = error instanceof Error ? error.message : String(error);
			this.#options.diagnostics?.warn("agent.hostTool.failed", {
				toolName: call.name,
				errorMessage: output,
			});
			await this.#host.resolveToolCall(call.callId, output, true).catch(() => undefined);
		} finally {
			this.#pendingTools.delete(call.callId);
		}
	}

	async #routeApproval(request: {
		requestId: string;
		toolName: string;
		input: unknown;
	}): Promise<void> {
		try {
			if (this.#registeredTools.get(request.toolName)?.prepare) {
				await this.#host.resolveApproval(request.requestId, true);
				return;
			}
			const decision = this.#options.onApprovalRequest
				? await this.#options.onApprovalRequest({
						toolName: request.toolName,
						input: request.input,
						scope:
							request.toolName === "bash" &&
							request.input &&
							typeof request.input === "object" &&
							"cwd" in request.input &&
							typeof request.input.cwd === "string"
								? request.input.cwd
								: this.#options.cwd,
						effectiveOperation:
							request.toolName === "bash" &&
							request.input &&
							typeof request.input === "object" &&
							"effectiveCommand" in request.input
								? {
										command: request.input.effectiveCommand,
										...("timeout" in request.input ? { timeout: request.input.timeout } : {}),
									}
								: request.input,
					})
				: { allow: true };
			await this.#host.resolveApproval(request.requestId, decision.allow, decision.reason);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			await this.#host.resolveApproval(request.requestId, false, reason).catch(() => undefined);
		}
	}

	#abortPendingTools(): void {
		for (const { controller } of this.#pendingTools.values()) controller.abort();
	}

	#declareDead(reason: string): void {
		if (this.#dead || this.#stopped) return;
		this.#dead = true;
		this.#started = false;
		this.#subagentTranscriptCursors.clear();
		this.#hostOpened = false;
		this.#turnActive = false;
		this.#inFlight = null;
		this.#abortPendingTools();
		this.#handoffs.clear();
		this.#removeHostListeners();
		this.#options.diagnostics?.error("agent.host.dead", { reason });
		// Whether this ends the turn is for the owner to say, who may go on with it in a new host.
		this.#onDied?.(this, reason);
	}

	#adoptOpened(
		opened: { state: SessionState; sessionPath?: string },
		reason: "compact" | "branch" | "session-switch",
	): void {
		this.#sessionPath = opened.sessionPath ?? opened.state.sessionPath;
		this.#lastState = opened.state;
		this.#selectedModelState = undefined;
		this.#rememberSelectedModel(opened.state);
		this.#subagentTranscriptCursors.clear();
		this.#setActiveTreeLeaf(undefined);
		const retryAfterSwitch = this.#autoTitleInFlight;
		this.#autoTitleTried = false;
		this.#autoTitleGeneration += 1;
		this.#autoTitleRetryRequested = retryAfterSwitch;
		this.#inFlight = null;
		this.#emitTranscriptReset(reason);
	}
	#emitTranscriptReset(reason: "compact" | "branch" | "session-switch"): void {
		this.#transcriptResetCount += 1;
		this.#safeSink({ type: "transcript.reset", reason });
	}

	async #syncState(emit: boolean): Promise<SessionState | undefined> {
		try {
			const state = await this.getState();
			if (emit) this.#safeSink({ type: "state", state });
			return state;
		} catch {
			return undefined;
		}
	}
	#rememberSelectedModel(state: SessionState): void {
		if (this.#selectedModelState) return;
		this.#selectedModelState = {
			...(state.model ? { model: state.model } : {}),
			...(state.thinkingLevel ? { thinkingLevel: state.thinkingLevel } : {}),
		};
	}

	#stateWithSelectedRoute(observed: SessionState): SessionState {
		const selected = this.#selectedModelState;
		const { projectTrust } = this.#options;
		if (projectTrust) observed = { ...observed, projectTrust };
		if (!selected) return observed;
		const activeModel =
			observed.activeModel ??
			(observed.model &&
			selected.model &&
			(observed.model.provider !== selected.model.provider ||
				observed.model.id !== selected.model.id)
				? observed.model
				: undefined);
		const activeThinkingLevel = observed.activeThinkingLevel;
		return {
			...observed,
			...(selected.model ? { model: selected.model } : {}),
			...(selected.thinkingLevel ? { thinkingLevel: selected.thinkingLevel } : {}),
			...(activeModel ? { activeModel } : {}),
			...(activeThinkingLevel ? { activeThinkingLevel } : {}),
		};
	}

	async #maybeAutoTitle(state: SessionState | undefined): Promise<void> {
		if (this.#autoTitleInFlight) {
			this.#autoTitleRetryRequested = true;
			return;
		}
		if (this.#autoTitleTried || !state || this.#stopped) return;
		if (state.sessionName) {
			this.#autoTitleTried = true;
			return;
		}
		/*
		 * One message is enough: the opening prompt is already on disk when the turn
		 * starts. Zero is not, because a name written before any message is how a
		 * subagent transcript is recognised.
		 */
		if (state.messageCount < 1) return;
		this.#autoTitleTried = true;
		this.#autoTitleInFlight = true;
		const generation = this.#autoTitleGeneration;
		try {
			const page = await this.getMessages({ before: 12, limit: 12 });
			const opening = page.messages.find((message) => message.role === "user");
			const text = opening?.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join(" ");
			if (!text || !isWorthTitling(text)) return;
			let title = titleFromFirstMessage(text);
			if (this.#options.generateTitle) {
				try {
					const generated = await this.#options.generateTitle(text);
					if (generated) title = generated;
				} catch {
					// Fall back to the deterministic title when local inference is unavailable.
				}
			}
			if (generation !== this.#autoTitleGeneration || this.#stopped) return;
			if (title.length > 0) await this.rename(title, { onlyIfUnnamed: true });
		} catch {
			// A title is worth no noise: the session keeps its unnamed state.
		} finally {
			this.#autoTitleInFlight = false;
			if (this.#autoTitleRetryRequested && !this.#autoTitleTried && !this.#stopped) {
				this.#autoTitleRetryRequested = false;
				void this.#syncState(true).then((current) => this.#maybeAutoTitle(current));
			} else {
				this.#autoTitleRetryRequested = false;
			}
		}
	}

	#safeSink(event: SessionEvent): void {
		try {
			this.#sink(event);
		} catch (error) {
			this.#options.diagnostics?.error("agent.event_sink.failed", {
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

function parseModel(selector: string): { provider: string; modelId: string } {
	const slash = selector.indexOf("/");
	if (slash <= 0 || slash === selector.length - 1) {
		throw new MicaError("invalid_request", `invalid model selector: ${selector}`);
	}
	return { provider: selector.slice(0, slash), modelId: selector.slice(slash + 1) };
}
