/**
 * Command dispatch.
 *
 * One place that turns a validated `ClientCommand` into work. Shared by the
 * WebSocket and the HTTP read routes so the two cannot drift apart.
 */

import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { projectMcpServers } from "@mica/agent-host/mcp-config";
import {
	MemoryStore,
	memoryDatabasePath,
	memoryEnabled,
	memoryOffCommit,
	memoryOffSearch,
	readMemoryArchiveAt,
} from "@mica/agent-host/memory";
import { projectPaths } from "@mica/agent-host/project";
import type { QueuedInput } from "@mica/agent-host/wire";
import {
	asEditDetails,
	type BrowserTabInfo,
	type ChatMessage,
	type ClientCommand,
	type CompactedMessagePage,
	changedLines,
	type DeviceIdentity,
	type ExecutionTarget,
	type HiddenModelsResult,
	type McpConfigContext,
	MESSAGE_THREAD_TOOL_NAME,
	type MessagePage,
	MicaError,
	type ModelCatalogResult,
	type ModelInfo,
	type PlanState,
	type PromptFile,
	parseDiff,
	type RevertPreview,
	type RevertResult,
	SCREEN_TOOL_NAME,
	type ServiceDefinitionsResult,
	type SessionArchiveResult,
	type SessionListResult,
	type SessionState,
	type SessionStats,
	START_THREAD_TOOL_NAME,
	SUBAGENT_RESULT_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	type SubagentTranscript,
	type TurnUsageRecord,
	type UsageHistoryResult,
} from "@mica/protocol";
import type { ModelCatalog } from "./agent/catalog.ts";
import { listCommandsForDirectory } from "./agent/directory-commands.ts";
import { listMcpServersForDirectory } from "./agent/directory-mcp.ts";
import {
	listSkillsForDirectory,
	readSkillForDirectory,
	saveSkillForDirectory,
} from "./agent/directory-skills.ts";
import { type createMarketplaceSync, getMarketplaceInventory } from "./agent/marketplace.ts";
import type { AgentRunner } from "./agent/runner.ts";
import {
	deleteAgentDefinition,
	listAgentDefinitions,
	saveAgentDefinition,
} from "./agents/definitions.ts";
import type { ApprovalBroker } from "./approvals/broker.ts";
import type { ArtifactShares } from "./artifacts/shares.ts";
import type { ArtifactStore } from "./artifacts/store.ts";
import type { AskBroker } from "./asks/broker.ts";
import type { DeviceAuthStore } from "./auth/device-store.ts";
import { isPcCommand } from "./auth/pc-only.ts";
import type { ProviderLoginManager } from "./auth/provider-login.ts";
import type { BrowserTabRegistry } from "./browser/registry.ts";
import { listSignIns, removeSignIn, saveSignIn } from "./browser/sign-ins.ts";
import { listDirectory } from "./files/listing.ts";
import { readFileContent, statFileAt } from "./files/read.ts";
import { rootsFor } from "./files/roots.ts";
import { searchFiles } from "./files/search.ts";
import type { GitHubLogins } from "./github/login.ts";
import { type GitHubIntegration, requireGitHubRef } from "./github/tools.ts";
import type { ClientHub, ClientSocket } from "./hub.ts";
import type { DiagnosticLogger } from "./logging.ts";
import type { McpConfigStore } from "./mcp/config.ts";
import type { McpManagement } from "./mcp/manager.ts";
import type { PcAccessService } from "./pc/access.ts";
import type { PlanCoordinator } from "./plan/coordinator.ts";
import type { UiPreferencesStore } from "./preferences/store.ts";
import type { Projects } from "./projects/manager.ts";
import type { ReleaseWatch } from "./release-watch.ts";
import type { ServiceManager } from "./services/manager.ts";
import { readServiceLogs } from "./services/tools.ts";
import {
	gitChanges,
	gitCommit,
	gitDiscard,
	gitFetch,
	gitFileDiff,
	gitPublish,
	gitPull,
	gitPush,
	gitStage,
	gitUnstage,
} from "./sessions/git-changes.ts";
import { repositoryRoot, requireDirectory } from "./sessions/git-exec.ts";
import { getGitIdentity, setGitIdentity } from "./sessions/git-identity.ts";
import { stillVerified, type VerifiedPage, verifiedFrom } from "./sessions/live-verification.ts";
import {
	DEFAULT_PAGE_LIMIT,
	pageByTurns,
	type UnpositionedMessagePage,
} from "./sessions/paging.ts";
import { REPOSITORY_NOT_TRUSTED } from "./sessions/project-trust.ts";
import type { ReadOnlySessions } from "./sessions/read-only-session.ts";
import { previewRevert, type RevertTarget, revertTurn } from "./sessions/revert.ts";
import type { HistoryPageOptions } from "./sessions/source-history.ts";
import type { SessionStore } from "./sessions/store.ts";
import type { SessionSupervisor } from "./sessions/supervisor.ts";
import {
	checkoutPullRequest,
	createWorktree,
	deleteBranch,
	deleteWorktree,
	isSameRepository,
	listCheckouts,
	listWorkspace,
	moveMainCheckout,
	pathIsInside,
	prepareBranchWorkspace,
	validateWorktreeTarget,
	type WorkspaceSessionCounter,
} from "./sessions/workspace.ts";
import { settingsSnapshot, validateSetting } from "./settings/index.ts";
import { readDefaultModel, readModelRoles } from "./settings/model-roles.ts";
import type { SettingsStore } from "./settings/store.ts";
import { readSubagentTranscript as readSubagentTranscriptFile } from "./subagents/transcript.ts";
import type { TerminalManager } from "./terminal/manager.ts";
import { deletedSessionsPath } from "./usage/deleted-sessions.ts";
import { readUsageHistory } from "./usage/history.ts";
import type { TurnUsageLedger } from "./usage/ledger.ts";
import type { ProviderQuota } from "./usage/quota.ts";
import type { QuotaSampleStore } from "./usage/quota-samples.ts";
import type { RequestUsageStore } from "./usage/requests.ts";

export type DispatchContext = {
	store: SessionStore;
	supervisor: SessionSupervisor;
	hub: ClientHub;
	approvals: ApprovalBroker;
	/** Plan mode, which the server owns for every session whether attached or not. */
	plan: PlanCoordinator;
	asks: AskBroker;
	services?: ServiceManager;
	projects?: Projects;
	github?: GitHubIntegration;
	githubLogins?: GitHubLogins;
	releaseWatch?: ReleaseWatch | undefined;
	terminals?: TerminalManager;
	browser?: BrowserTabRegistry;
	artifacts?: ArtifactStore;
	artifactShares?: ArtifactShares;
	/** The registry accepts sinks, so ownership is tracked to release them on socket close. */
	browserSockets?: Map<ClientSocket, Set<string>>;
	settings: SettingsStore;
	mcpConfig?: McpConfigStore;
	mcpManagement?: McpManagement;
	/**
	 * Base Pi's agent directory.
	 *
	 * Separate from `settings`, which still points at omp's config directory
	 * until that source is replaced. Anything reading base Pi's own state, such
	 * as skills, needs this one, and deriving it from the settings path would
	 * quietly read the wrong world.
	 */
	agentDir: string;
	marketplaceSync?: ReturnType<typeof createMarketplaceSync>;
	/** Shared display preferences for every paired device. */
	preferences: UiPreferencesStore;
	/**
	 * The model list cache is kept per session.
	 *
	 * Detached sessions use the context-aware catalog provider; attached sessions use
	 * their live runner. Both paths retain session-specific cwd/settings/extension filters.
	 */
	models: ModelCache;
	/** Detached catalog provider; omitted only by focused file-command contexts. */
	catalog?: ModelCatalog;
	/** Per-turn usage records. Omitted only by focused test contexts. */
	turnUsage?: TurnUsageLedger;
	requestUsage?: RequestUsageStore;
	admissionState?: (sessionId: string) => Pick<SessionState, "admission" | "admissionLimits">;
	/** Provider quota reader; omitted only by focused test contexts. */
	quota?: ProviderQuota;
	/**
	 * The stored series of quota readings. Omitted only by focused test contexts.
	 *
	 * Separate from `quota`, which asks the providers what is true now. This is what
	 * has already been written down, and what a view puts beside the turn ledger.
	 */
	quotaSamples?: QuotaSampleStore;
	/**
	 * Reads a session's own file without attaching an agent to it.
	 *
	 * Omitted only by focused test contexts, which fall back to the live runner.
	 */
	readOnlySessions?: Pick<ReadOnlySessions, "readStats">;
	/**
	 * This is the server-owned diagnostics sink. Plan traces use it instead of child
	 * stdout, which is reserved for omp's JSON RPC stream.
	 */
	log?: (message: string) => void;
	diagnostics?: DiagnosticLogger;
	/** Request id from the WebSocket frame or HTTP read. */
	requestId?: string;
	/** Paired devices and pairing codes. Every surface needs it, so it is not optional. */
	auth: DeviceAuthStore;
	/** Provider sign-in flows and account summaries. */
	providerLogin: ProviderLoginManager;
	/** Present for WebSocket commands; absent for HTTP reads. */
	socket?: ClientSocket;
	/** The caller's own device. Present for WebSocket commands, which are authenticated. */
	device?: DeviceIdentity;
	/** Paired Windows PCs that run sessions' shell and file tools. */
	pc?: PcAccessService;
	/** The socket comes from the Windows desktop app or `mica-runner`, which alone may act as a PC. */
	pcOrigin?: boolean;
	/** Limits the caller's device to `pc-only.ts`, for good. Present for WebSocket commands. */
	limitToPc?: () => void;
};

/**
 * Remembers each session's model list until a settings write could have changed it.
 *
 * The cache is keyed by session rather than cwd because the server's model endpoint
 * identifies a session, and a live runner can hold session-specific runtime providers.
 * Clearing every entry on a settings write is conservative because credentials and
 * path-scoped filters can affect more than the selected session.
 */
export class ModelCache {
	#models = new Map<string, { result: ModelCatalogResult; origin: "host" | "shared" }>();

	get(sessionId: string): ModelInfo[] | null {
		return this.getResult(sessionId)?.models ?? null;
	}

	getResult(sessionId: string, origin?: "host" | "shared"): ModelCatalogResult | null {
		const entry = this.#models.get(sessionId);
		return entry && (!origin || entry.origin === origin) ? entry.result : null;
	}

	set(sessionId: string, models: ModelInfo[]): void {
		this.setResult(sessionId, { models, status: "ready", hidden: [] });
	}

	setResult(
		sessionId: string,
		result: ModelCatalogResult,
		origin: "host" | "shared" = "host",
	): void {
		if (origin === "shared" && this.#models.get(sessionId)?.origin === "host") return;
		this.#models.set(sessionId, { result, origin });
	}

	delete(sessionId: string): void {
		this.#models.delete(sessionId);
	}
	sessionIds(): string[] {
		return [...this.#models.keys()];
	}

	clear(): void {
		this.#models.clear();
	}
}

function busyWorkspaceSessionCounter(ctx: DispatchContext): WorkspaceSessionCounter {
	return async (cwd, excluding) =>
		ctx.supervisor
			.liveSessions()
			.filter(
				(session) =>
					ctx.supervisor.isBusy(session.id) &&
					pathIsInside(cwd, session.cwd) &&
					!excluding.some((nested) => pathIsInside(nested, session.cwd)),
			).length;
}

function workspaceSessionCounter(ctx: DispatchContext): WorkspaceSessionCounter {
	const persistedSessions = ctx.store.list().then((result) => result.sessions);
	return async (cwd, excluding) => {
		const sessionsById = new Map((await persistedSessions).map((session) => [session.id, session]));
		for (const session of ctx.supervisor.liveSessions()) {
			sessionsById.set(session.id, session);
		}
		return [...sessionsById.values()].filter(
			(session) =>
				pathIsInside(cwd, session.cwd) &&
				!excluding.some((nested) => pathIsInside(nested, session.cwd)),
		).length;
	};
}

function planLog(
	log: ((message: string) => void) | undefined,
	event: string,
	fields: Record<string, unknown>,
): void {
	log?.(`[mica:plan] ${event} ${JSON.stringify(fields)}`);
}

const DATA_PREVIEW_LINES = 6;
const DATA_PREVIEW_LINE_CHARS = 500;

/** A client-supplied name reduced to one path segment that cannot climb out. */
function safeSegment(name: string, fallback: string): string {
	return basename(name).replace(/^\.+$/, "") || fallback;
}

/**
 * Save a data file under the session's attachment folder and describe it, so the agent
 * reads it with its tools instead of carrying every row in context.
 */
async function saveDataFile(file: PromptFile, directory: string): Promise<string> {
	const bytes = Buffer.from(file.data, "base64");
	const name = safeSegment(file.name, "attachment");
	const extension = extname(name);
	const stem = name.slice(0, name.length - extension.length);
	await mkdir(directory, { recursive: true });
	let path = resolve(directory, name);
	for (let copy = 2; ; copy += 1) {
		try {
			await writeFile(path, bytes, { flag: "wx" });
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			path = resolve(directory, `${stem}-${copy}${extension}`);
		}
	}
	const lines = bytes
		.toString("utf8")
		.replace(/\r?\n$/, "")
		.split(/\r?\n/);
	const preview = lines
		.slice(0, DATA_PREVIEW_LINES)
		.map((line) =>
			line.length > DATA_PREVIEW_LINE_CHARS ? `${line.slice(0, DATA_PREVIEW_LINE_CHARS)}…` : line,
		)
		.join("\n");
	return `<file name="${file.name}" path="${path}">\n${lines.length.toLocaleString("en-US")} lines, ${bytes.length.toLocaleString("en-US")} bytes. Saved to disk rather than inlined; read it from the path with your tools. First ${Math.min(DATA_PREVIEW_LINES, lines.length)} lines:\n${preview}\n</file>`;
}

/**
 * Turn the files attached to a prompt into text for the agent: a PDF becomes its
 * markdown, a data file is saved under the session's attachment folder in the agent
 * dir (outside any repo) and becomes a path and preview.
 *
 * The PDF converter is loaded on first use because the native addon is only worth its
 * memory when somebody attaches a PDF, and most sessions never do. Nothing is cached:
 * prompt files are user data.
 */
function attachmentDirFor(agentDir: string, sessionId: string): string {
	return resolve(agentDir, ".mica", "attachments", safeSegment(sessionId, "session"));
}

function queuedInput(command: {
	messageId?: string;
	text: string;
	files?: readonly PromptFile[];
}): QueuedInput {
	return {
		id: command.messageId ?? crypto.randomUUID(),
		text: command.text,
		...(command.files ? { files: command.files.map(({ name }) => name) } : {}),
	};
}

async function promptTextWithFiles(
	command: { sessionId: string; text: string; files?: readonly PromptFile[] },
	ctx: DispatchContext,
): Promise<string> {
	const { text, files } = command;
	if (files === undefined || files.length === 0) return text;
	const attachmentDir = attachmentDirFor(ctx.agentDir, command.sessionId);
	const blocks: string[] = [];
	for (const file of files) {
		if (file.mimeType === "text/plain") {
			try {
				blocks.push(await saveDataFile(file, attachmentDir));
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				blocks.push(`<file name="${file.name}">[Cannot save attached file: ${reason}]</file>`);
			}
			continue;
		}
		const { pdfToMarkdown } = await import("@oh-my-pi/pi-natives");
		try {
			const result = await pdfToMarkdown(Buffer.from(file.data, "base64"));
			const ocr =
				result.pagesNeedingOcr.length > 0
					? `\n\nText extraction is incomplete for PDF pages ${result.pagesNeedingOcr.join(", ")}. Use the browser tool to render those pages or OCR them.`
					: "";
			blocks.push(`<file name="${file.name}">\n${result.markdown}${ocr}\n</file>`);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			blocks.push(`<file name="${file.name}">[Cannot read .pdf file: ${reason}]</file>`);
		}
	}
	return [text, ...blocks].filter(Boolean).join("\n\n");
}

/*
 * Straight to the database rather than through a session's agent host, so a search from
 * the Memory pane neither starts a host for a session that is not running nor waits for
 * a turn to finish.
 */
function withMemoryStore<T>(databasePath: string, use: (store: MemoryStore) => T): T {
	let store: MemoryStore;
	try {
		store = new MemoryStore({ databasePath });
	} catch (error) {
		throw new MicaError(
			"memory_unavailable",
			error instanceof Error ? error.message : String(error),
		);
	}
	try {
		return use(store);
	} finally {
		store.close();
	}
}

async function chatDirectory(ctx: DispatchContext): Promise<string> {
	const cwd = resolve(ctx.agentDir, ".mica", "chat");
	await mkdir(cwd, { recursive: true });
	return cwd;
}

/** Chat keeps its own skills in its directory's project scope, separate from Code's global skills. */
async function skillCommand<T extends { cwd?: string; experience?: string; scope: string }>(
	command: T,
	ctx: DispatchContext,
): Promise<T> {
	if (command.experience !== "chat") return command;
	if (command.scope !== "project")
		throw new MicaError("invalid_request", "Chat skills use project scope");
	return { ...command, cwd: await chatDirectory(ctx) };
}

async function mcpDirectory(
	context: McpConfigContext & { scope?: string },
	ctx: DispatchContext,
): Promise<string> {
	const cwd = context.experience === "chat" ? await chatDirectory(ctx) : context.cwd;
	if (!cwd || !isAbsolute(cwd))
		throw new MicaError("invalid_request", "cwd must be an absolute path");
	if (context.experience === "chat" && context.scope !== undefined && context.scope !== "global")
		throw new MicaError("invalid_request", "Chat MCP configuration uses global scope");
	return cwd;
}

/** For what starts a server or signs in to one. */
async function mcpDirectoryToRun(
	command: McpConfigContext & { name: string },
	ctx: DispatchContext,
): Promise<string> {
	const cwd = await mcpDirectory(command, ctx);
	if (
		command.experience !== "chat" &&
		!(await ctx.settings.projectTrusted(cwd)) &&
		projectMcpServers({ cwd, agentDir: ctx.agentDir }).some(([name]) => name === command.name)
	)
		throw new MicaError("invalid_state", REPOSITORY_NOT_TRUSTED);
	return cwd;
}

export async function dispatch(command: ClientCommand, ctx: DispatchContext): Promise<unknown> {
	if (ctx.device?.pcOnly && !isPcCommand(command))
		throw new MicaError("unauthorized", "this device can only offer its machine to agents");
	// Also during a turn, when Pi would refuse a command.
	if (
		(command.command === "prompt" ||
			command.command === "steer" ||
			command.command === "followUp") &&
		command.text.trim() === "/trust"
	)
		return withRunner(command.sessionId, ctx, async () => {
			await ctx.supervisor.askProjectTrust(command.sessionId);
			return { accepted: true };
		});
	if (
		["setPlanMode", "resolvePlanApproval", "openTerminal", "previewRevert", "revertTurn"].includes(
			command.command,
		) &&
		"sessionId" in command &&
		command.sessionId !== undefined
	) {
		const runner = ctx.supervisor.get(command.sessionId);
		const summary = runner ? undefined : await ctx.store.find(command.sessionId);
		if (!runner && !summary)
			throw new MicaError("session_not_found", `no session with id ${command.sessionId}`);
		if ((runner?.experience ?? summary?.experience) === "chat")
			throw new MicaError("invalid_request", "this command is only available in Code sessions");
	}
	switch (command.command) {
		case "ping":
			return { ok: true };

		case "listSessions":
			return listSessions(command.cwd, ctx);

		case "githubSummaries": {
			const summaries = await ctx.github?.client.summaries(command.refs);
			return { summaries: summaries?.filter((summary) => summary !== null) ?? [] };
		}
		case "githubDetails":
			return {
				details: (await ctx.github?.client.details(command.refs)) ?? command.refs.map(() => null),
			};

		case "githubSuggestion":
		case "githubAttach":
		case "githubDetach":
		case "githubWatches":
		case "githubStartWatch":
		case "githubStopWatch": {
			const { sessionId } = command;
			const github = ctx.github;
			if (!github) throw new MicaError("invalid_state", "GitHub integration is unavailable.");
			const session =
				ctx.supervisor.liveSessions().find((entry) => entry.id === sessionId) ??
				(await ctx.store.find(sessionId));
			if (!session) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
			if (session.experience === "chat") {
				throw new MicaError(
					"invalid_request",
					"GitHub links and watches are only available in Code sessions.",
				);
			}
			switch (command.command) {
				case "githubSuggestion":
					return { suggestion: await github.client.suggest(session.cwd) };
				case "githubAttach":
					return { links: await github.setLink(sessionId, requireGitHubRef(command.url), true) };
				case "githubDetach":
					return { links: await github.setLink(sessionId, command.ref, false) };
				case "githubStartWatch": {
					const watches = await github.watches.list(sessionId);
					if (!watches.some((watch) => watch.url === command.url && watch.status === "pending")) {
						await github.watches.register(sessionId, await github.client.prepareWatch(command.url));
					}
					break;
				}
				case "githubStopWatch":
					await github.watches.cancel(sessionId, command.watchId);
					break;
			}
			return { watches: await github.watches.list(sessionId) };
		}

		case "markSessionViewed": {
			await sessionCwd(command.sessionId, ctx);
			await ctx.preferences.markSessionViewed(command.sessionId);
			ctx.hub.broadcastGlobalEvent({
				type: "session.viewed",
				sessionId: command.sessionId,
			});
			return { viewed: true };
		}

		case "setSessionArchived": {
			if (command.archived) refuseCoordinator(command.sessionId, ctx);
			return setSessionArchived(command.sessionId, command.archived, ctx);
		}

		case "createProject":
			return { project: await requireProjects(ctx).create(command) };
		case "createChatProject":
			return { project: await requireProjects(ctx).createChatProject(command) };
		case "setSessionProject":
			await requireProjects(ctx).setSessionProject(
				await sessionFor(command.sessionId, ctx),
				command.projectId,
			);
			return { projectId: command.projectId };
		case "updateProject": {
			const projects = requireProjects(ctx);
			const coordinator = projects.coordinatorOf(command.projectId);
			if (command.name !== undefined && coordinator)
				await renameSession(coordinator, command.name, ctx);
			return { project: await projects.update(command.projectId, command) };
		}
		case "deleteProject":
			await requireProjects(ctx).remove(command.projectId);
			return { deleted: true };
		case "setProjectPcAccess":
			requireProjects(ctx).setPcAccess(command.projectId, command.deviceId, command.allowed);
			return { allowed: command.allowed };
		case "removeQueuedThread":
			await requireProjects(ctx).removeQueuedThread(command.projectId, command.threadId);
			return { deleted: true };
		case "listProjectFiles":
			return requireProjects(ctx).files(command.projectId);
		case "deleteProjectFile":
			await requireProjects(ctx).deleteFile(command.projectId, command.path);
			return { deleted: true };

		case "listDirectories":
			return ctx.store.listDirectories(command.path);
		case "searchFiles":
			return searchFiles(command.cwd, command.query, command.limit);

		case "subscribe":
			return subscribe(
				command.sessionId,
				ctx,
				command.onlyIfRunning === true,
				{ revision: command.revision, afterSequence: command.afterSequence },
				command.passive === true,
			);

		case "unsubscribe": {
			if (!ctx.socket) throw new MicaError("invalid_request", "unsubscribe requires a socket");
			ctx.hub.unsubscribe(ctx.socket, command.sessionId);
			ctx.supervisor.noteWatchers(command.sessionId, ctx.hub.subscriberCount(command.sessionId));
			return { unsubscribed: true };
		}

		case "getMessages":
			return readMessages(
				command.sessionId,
				{
					...(command.before !== undefined ? { before: command.before } : {}),
					...(command.limit !== undefined ? { limit: command.limit } : {}),
				},
				ctx,
			);

		case "getCompactedMessages":
			return readCompactedMessages(
				command.sessionId,
				{
					...(command.before !== undefined ? { before: command.before } : {}),
					...(command.limit !== undefined ? { limit: command.limit } : {}),
					...(command.after !== undefined ? { after: command.after } : {}),
					...(command.cursor !== undefined ? { cursor: command.cursor } : {}),
				},
				ctx,
			);

		case "searchTranscripts":
			return ctx.store.searchTranscripts(command);

		case "resolveHistoryAnchor": {
			const sessionId = command.anchor.sessionId;
			const summary = await ctx.store.find(sessionId);
			if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
			const runner = ctx.supervisor.get(sessionId);
			return ctx.store.resolveHistoryAnchor(
				summary.path,
				command.anchor,
				command.limit,
				sessionLeafFor(sessionId, ctx, runner),
			);
		}

		case "getToolResult": {
			const summary = await ctx.store.find(command.sessionId);
			if (!summary) {
				throw new MicaError("session_not_found", `no session with id ${command.sessionId}`);
			}
			return { message: await ctx.store.readToolResult(summary.path, command.toolCallId) };
		}

		case "getState":
			return getState(command.sessionId, ctx);

		case "getStats":
			return getStats(command.sessionId, ctx);

		case "listMemory":
		case "searchMemory":
		case "commitMemory": {
			const project = ctx.projects?.contextFor(command.sessionId);
			const databasePath = project
				? projectPaths(project.dir).memory
				: memoryDatabasePath(
						ctx.agentDir,
						(await sessionFor(command.sessionId, ctx)).experience ?? "code",
					);
			if (command.command === "listMemory") return readMemoryArchiveAt(databasePath);
			if (command.command === "searchMemory") {
				if (command.id !== undefined) return readMemoryArchiveAt(databasePath, command.id);
				if (!memoryEnabled()) return memoryOffSearch();
				return withMemoryStore(databasePath, (store) =>
					store.search({ query: command.query ?? "" }),
				);
			}
			if (!memoryEnabled()) return memoryOffCommit();
			return withMemoryStore(databasePath, (store) => store.commit({ content: command.content }));
		}

		case "getTurnUsage":
			return ctx.turnUsage
				? ctx.turnUsage.read({
						...(command.sessionId !== undefined ? { sessionId: command.sessionId } : {}),
						...(command.limit !== undefined ? { limit: command.limit } : {}),
					})
				: [];

		case "getUsageHistory":
			return usageHistory(ctx, command.days);

		case "previewRevert":
			return previewTurnRevert(command.sessionId, command.turnId, ctx);

		case "revertTurn":
			return applyTurnRevert(command.sessionId, command.turnId, ctx, {
				...(command.paths ? { paths: command.paths } : {}),
				...(command.filesOnly === undefined ? {} : { filesOnly: command.filesOnly }),
			});

		case "listServiceDefinitions": {
			const definitions: ServiceDefinitionsResult = {
				definitions: await serviceManager(ctx).listDefinitions(command.sessionId),
			};
			return definitions;
		}

		case "saveServiceDefinition": {
			requireSessionSubscription(command.sessionId, ctx, "service definitions");
			const definition = await serviceManager(ctx).saveDefinition(
				command.sessionId,
				command.definition,
			);
			const definitions = await serviceManager(ctx).listDefinitions(command.sessionId);
			ctx.hub.broadcastSessionEvent(command.sessionId, {
				type: "service.definitions",
				definitions,
			});
			return { definition };
		}

		case "deleteServiceDefinition": {
			requireSessionSubscription(command.sessionId, ctx, "service definitions");
			await serviceManager(ctx).deleteDefinition(command.sessionId, command.definitionId);
			const definitions = await serviceManager(ctx).listDefinitions(command.sessionId);
			ctx.hub.broadcastSessionEvent(command.sessionId, {
				type: "service.definitions",
				definitions,
			});
			return { deleted: true, definitionId: command.definitionId };
		}

		case "startService":
			requireSessionSubscription(command.sessionId, ctx, "services");
			return {
				service: await serviceManager(ctx).startDefinition(command.sessionId, command.definitionId),
			};

		case "listServices": {
			if (command.sessionId !== undefined) {
				const manager = serviceManager(ctx);
				const projectId = await manager.visibleProjectId(command.sessionId);
				return {
					services: await manager.listVisible(command.sessionId),
					...(projectId === undefined ? {} : { projectId }),
				};
			}
			return {
				services: serviceManager(ctx).list(
					command.cwd === undefined ? {} : { cwd: await requireDirectory(command.cwd) },
				),
			};
		}

		case "serviceLogs":
			return readServiceLogs(
				await serviceManager(ctx).requireVisible(command.sessionId, command.serviceId),
				command,
			);

		case "stopService": {
			requireSessionSubscription(command.sessionId, ctx, "services");
			await serviceManager(ctx).requireVisible(command.sessionId, command.serviceId);
			return { service: await serviceManager(ctx).stop(command.serviceId, { by: "user" }) };
		}

		case "restartService": {
			requireSessionSubscription(command.sessionId, ctx, "services");
			await serviceManager(ctx).requireVisible(command.sessionId, command.serviceId);
			return { service: await serviceManager(ctx).restart(command.serviceId, { by: "user" }) };
		}

		case "listModels":
			return listModels(command.sessionId, ctx);
		case "getUsage":
			if (command.refresh) ctx.quota?.invalidate();
			return (await ctx.quota?.read()) ?? [];
		case "getQuotaSamples":
			return (
				(await ctx.quotaSamples?.read(
					command.since === undefined ? {} : { since: command.since },
				)) ?? []
			);
		case "setSessionFolders": {
			const folders = await ctx.preferences.setSessionFolders(command.folders);
			ctx.hub.broadcastGlobalEvent({ type: "session.folders.changed", folders });
			return folders;
		}
		case "setHiddenModels": {
			const result: HiddenModelsResult = {
				hidden: await ctx.preferences.setHiddenModels(command.hidden),
			};
			const sessionIds = new Set([
				...ctx.models.sessionIds(),
				...ctx.supervisor.liveSessions().map((session) => session.id),
			]);
			if (sessionIds.size > 0) {
				ctx.hub.broadcastGlobalEvent({
					type: "models.updated",
					sessionIds: [...sessionIds],
				});
			}
			return result;
		}
		case "listModelsForDirectory": {
			if (!ctx.catalog) throw new MicaError("internal", "model catalog is unavailable");
			const result = await ctx.catalog.listDetached({ waitForRefresh: false });
			/*
			 * No literal-id guess needed any more: a default is stored as a provider
			 * and a model id in separate fields, so a model whose name ends in `:max`
			 * cannot be mistaken for an effort suffix.
			 */
			const cwd =
				command.experience === "chat" ? resolve(ctx.agentDir, ".mica", "chat") : command.cwd;
			if (!cwd || !isAbsolute(cwd))
				throw new MicaError("invalid_request", "cwd must be an absolute path");
			const configured = await readDefaultModel(ctx.settings, cwd);
			return {
				...result,
				hidden: ctx.preferences.hiddenModels(),
				...(configured
					? {
							defaultModel: configured.model,
							...(configured.thinkingLevel !== undefined
								? { defaultThinkingLevel: configured.thinkingLevel }
								: {}),
						}
					: {}),
			};
		}

		case "listCommands":
			return withRunner(command.sessionId, ctx, async (runner) => runner.listCommands(), {
				retry: true,
			});

		case "listCommandsForDirectory":
			return listCommandsForDirectory(command.cwd, ctx.settings, ctx.agentDir);

		case "listSkillsForDirectory":
			return listSkillsForDirectory(
				command.experience === "chat" ? await chatDirectory(ctx) : command.cwd,
				ctx.agentDir,
			);

		case "getMarketplaceInventory":
			return getMarketplaceInventory(ctx.agentDir, command.cwd);
		case "syncMarketplace":
			if (!ctx.marketplaceSync) {
				return {
					inventory: await getMarketplaceInventory(ctx.agentDir, command.cwd),
					problems:
						command.target.type === "due"
							? []
							: [
									{
										scope: command.target.scope,
										message: "Marketplace sync is disabled on this server.",
									},
								],
					changedPlugins: false,
				};
			}
			return ctx.marketplaceSync.sync(command);

		case "readSkillForDirectory":
			return readSkillForDirectory(await skillCommand(command, ctx), ctx.agentDir);

		case "saveSkillForDirectory":
			return saveSkillForDirectory(await skillCommand(command, ctx), ctx.agentDir);

		case "listMcpServersForDirectory":
			return listMcpServersForDirectory(command.cwd, ctx.agentDir);

		case "setChatMcpTools": {
			if (!ctx.mcpConfig)
				throw new MicaError("invalid_state", "MCP configuration store unavailable");
			return ctx.mcpConfig.setChatMcpTools(command.name, command.tools, command.expectedRevision);
		}
		case "commitMcpImport": {
			if (!ctx.mcpConfig)
				throw new MicaError("invalid_state", "MCP configuration store unavailable");
			return ctx.mcpConfig.commitImport(command.id, command.previewRevision);
		}
		case "getMcpInventory":
		case "previewMcpImport":
		case "unlinkMcpSource":
		case "saveMcpOverride":
		case "resetMcpOverride": {
			const store = ctx.mcpConfig;
			if (!store) throw new MicaError("invalid_state", "MCP configuration store unavailable");
			const cwd = await mcpDirectory(command, ctx);
			switch (command.command) {
				case "getMcpInventory":
					return store.inventory(cwd);
				case "previewMcpImport":
					return store.previewImport(command.source, command.scope, cwd);
				case "unlinkMcpSource":
					return store.unlink(command.source, command.scope, cwd, command.expectedRevision);
				case "saveMcpOverride":
					return store.saveOverride(
						command.name,
						command.patch,
						command.scope,
						cwd,
						command.expectedRevision,
					);
				case "resetMcpOverride":
					return store.resetOverride(command.name, command.scope, cwd, command.expectedRevision);
			}
			break;
		}
		case "applyMcpConfig": {
			const cwd = await mcpDirectory(command, ctx);
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					if (runner.cwd !== cwd)
						throw new MicaError(
							"invalid_state",
							"The selected conversation belongs to a different directory",
						);
					await runner.reloadTools();
					return { sessionId: command.sessionId, applied: true };
				},
				{ retry: true },
			);
		}
		case "checkMcpServer":
			if (!ctx.socket) throw new MicaError("invalid_state", "Socket required");
			return ctx.mcpManagement?.check(
				await mcpDirectoryToRun(command, ctx),
				command.name,
				command.revision,
				ctx.socket,
				command.checkId,
			);
		case "cancelMcpCheck":
			if (!ctx.socket) throw new MicaError("invalid_state", "Socket required");
			return ctx.mcpManagement?.cancel(command.checkId, ctx.socket);
		case "startMcpAuth":
			if (!ctx.socket) throw new MicaError("invalid_state", "Socket required");
			return ctx.mcpManagement?.start(
				await mcpDirectoryToRun(command, ctx),
				command.name,
				command.revision,
				ctx.socket,
			);
		case "submitMcpAuth":
			if (!ctx.socket) throw new MicaError("invalid_state", "Socket required");
			return ctx.mcpManagement?.submit(command.flowId, command.callbackUrl, ctx.socket);
		case "cancelMcpAuth":
			if (!ctx.socket) throw new MicaError("invalid_state", "Socket required");
			return ctx.mcpManagement?.cancel(command.flowId, ctx.socket);

		case "renameSession":
			return renameSession(command.sessionId, command.title, ctx);

		case "deleteSession": {
			refuseCoordinator(command.sessionId, ctx);
			await ctx.supervisor.deleteSession(command.sessionId);
			ctx.pc?.revoke(command.sessionId);
			await ctx.store.removeSearchSession(command.sessionId);
			await ctx.services?.stopSession(command.sessionId);
			try {
				const folders = await ctx.preferences.removeSessionArchive(command.sessionId);
				if (folders) ctx.hub.broadcastGlobalEvent({ type: "session.folders.changed", folders });
				await ctx.preferences.setSessionLeaf(command.sessionId, undefined);
			} catch (error) {
				ctx.log?.(
					`could not remove archive state for deleted session ${command.sessionId}: ${String(error)}`,
				);
			}
			await rm(attachmentDirFor(ctx.agentDir, command.sessionId), {
				recursive: true,
				force: true,
			}).catch((error) =>
				ctx.log?.(
					`could not remove attachments for deleted session ${command.sessionId}: ${String(error)}`,
				),
			);
			await ctx.terminals?.killSession(command.sessionId);
			return { deleted: true };
		}

		/*
		 * Plan mode.
		 *
		 * Server-owned: the mode, the pending approval and the plan text all live in the
		 * coordinator, so these answer for a session with no child attached and a
		 * `propose_plan` call reaches the same object from the other direction.
		 */
		case "setPlanMode": {
			planLog(ctx.log, "dispatch plan mode", {
				sessionId: command.sessionId,
				mode: command.mode,
				workflow: command.workflow ?? null,
			});
			return ctx.supervisor.setPlanMode(command.sessionId, command.mode, {
				...(command.workflow ? { workflow: command.workflow } : {}),
			});
		}

		case "getPlan": {
			const persisted = await persistedExecutionPlan(command.sessionId, ctx);
			const live = ctx.plan.stateFor(command.sessionId, true);
			// The persisted plan is what an execution session has; a session that is
			// planning again has moved past it.
			if (persisted && live.mode === "none" && live.awaitingApproval === undefined) {
				return persisted;
			}
			return live;
		}

		// Read off disk, so it answers for a session with no child running.
		case "listModelRoles": {
			const roles = await readModelRoles(ctx.settings, await sessionCwd(command.sessionId, ctx));
			planLog(ctx.log, "dispatch model roles", {
				sessionId: command.sessionId,
				roles: roles.map((role) => ({
					role: role.role,
					model: role.model,
					thinking: role.thinking ?? null,
					scope: role.scope,
				})),
			});
			return { roles };
		}

		case "resolvePlanApproval":
			return {
				plan: await ctx.supervisor.resolvePlanApproval(
					command.sessionId,
					command.approvalId,
					command.decision,
				),
			};

		case "listAllArtifacts": {
			if (!ctx.artifacts) throw new MicaError("invalid_state", "artifacts are unavailable");
			const listed = await ctx.store.list({ requireComplete: true });
			if (listed.skippedProjects > 0)
				throw new Error(
					`Could not list artifacts from ${listed.skippedProjects} session directories.`,
				);
			return {
				kind: "allArtifacts",
				artifacts: await ctx.artifacts.listAll(listed.sessions, (await ctx.projects?.list()) ?? []),
			};
		}

		case "listArtifacts":
		case "getArtifact":
		case "shareArtifact":
		case "openArtifactPage":
		case "listArtifactShares":
		case "revokeArtifactShare":
		case "deleteArtifact": {
			/*
			 * Reading and deleting need no agent, and the all-artifacts list already reads
			 * every session's manifests, so only changing links waits for a subscription.
			 * Requiring one for a read started the agent first, which for a long
			 * conversation took over a minute.
			 */
			const changesLinks =
				command.command === "shareArtifact" || command.command === "revokeArtifactShare";
			if (changesLinks && !ctx.projects?.has(command.sessionId))
				requireSessionSubscription(command.sessionId, ctx, "artifacts");
			else if (!ctx.socket)
				throw new MicaError("invalid_request", "artifacts need an authenticated client");
			await requireOwner(command.sessionId, ctx);
			if (!ctx.artifacts || !ctx.artifactShares)
				throw new MicaError("invalid_state", "artifacts are unavailable");
			if (command.command === "deleteArtifact") {
				await requireProjects(ctx).deleteArtifact(command.sessionId, command.artifactId);
				return { kind: "ok" };
			}
			const owner = ctx.projects?.artifactOwner(command.sessionId) ?? command.sessionId;
			if (command.command === "listArtifacts")
				return { kind: "artifacts", artifacts: await ctx.artifacts.list(owner) };
			if (command.command === "getArtifact")
				return {
					kind: "artifact",
					artifact: await ctx.artifacts.read(owner, command.artifactId, command.version),
				};
			if (command.command === "openArtifactPage")
				return {
					kind: "artifactPage",
					token: await ctx.artifactShares.openPage(owner, command.artifactId, command.version),
				};
			if (command.command === "shareArtifact")
				return {
					kind: "artifactShare",
					share: await ctx.artifactShares.create(owner, command.artifactId, command.version),
				};
			if (command.command === "listArtifactShares")
				return { kind: "artifactShares", shares: await ctx.artifactShares.list(owner) };
			await ctx.artifactShares.revoke(owner, command.token);
			return { kind: "ok" };
		}

		case "listFiles":
			return listFiles(command, ctx);

		case "readFile":
			return readFileFor(command.sessionId, command.path, ctx);

		case "statFile":
			return statFileFor(command.sessionId, command.path, ctx);

		case "getSubagentTranscript":
			return readSubagentTranscript(command.sessionId, command.subagentId, command.fromByte, ctx);

		case "stopWorkflow":
			requireSessionSubscription(command.sessionId, ctx, "workflows");
			return stopWorkflow(command.sessionId, command.workflowId, undefined, ctx);

		case "stopWorkflowWorker":
			requireSessionSubscription(command.sessionId, ctx, "workflows");
			return stopWorkflow(command.sessionId, command.workflowId, command.workerIndex, ctx);

		case "previewWorkflowRecovery":
		case "resumeWorkflow": {
			requireSessionSubscription(command.sessionId, ctx, "workflows");
			const runner = ctx.supervisor.get(command.sessionId);
			if (!runner)
				throw new MicaError("session_not_attached", "subscribe before controlling workflows");
			ctx.supervisor.assertCommandAllowed(command.sessionId, runner);
			ctx.supervisor.touch(command.sessionId);
			return command.command === "previewWorkflowRecovery"
				? runner.previewWorkflowRecovery(command.runId)
				: runner.resumeWorkflow(command.runId, command.mode);
		}

		case "getSettings":
			return settingsSnapshot(ctx.settings, await sessionCwd(command.sessionId, ctx));

		case "getSettingsForDirectory": {
			const cwd =
				command.experience === "chat" ? resolve(ctx.agentDir, ".mica", "chat") : command.cwd;
			if (!cwd || !isAbsolute(cwd)) {
				throw new MicaError("invalid_request", "cwd must be an absolute path");
			}
			return settingsSnapshot(ctx.settings, cwd);
		}

		case "setSetting": {
			const value = validateSetting(command.key, command.value);
			const cwd = await sessionCwd(command.sessionId, ctx);
			await ctx.settings.write(ctx.settings.pathFor(command.scope, cwd), command.key, value);
			// `enabledModels` filters the model list, and this is the only path that can
			// change it. Clearing unconditionally rather than checking the key: a wrong
			// list is worse than one extra read, and one comparison is not worth the risk
			// of missing a setting that turns out to matter.
			ctx.models.clear();
			ctx.catalog?.invalidate();
			// Return the whole snapshot: one write changes which scope wins for that key,
			// and re-reading is cheaper than making the client model the precedence rules.
			return settingsSnapshot(ctx.settings, cwd);
		}

		case "setSettingForDirectory": {
			const cwd =
				command.experience === "chat" ? resolve(ctx.agentDir, ".mica", "chat") : command.cwd;
			if (!cwd || !isAbsolute(cwd)) {
				throw new MicaError("invalid_request", "cwd must be an absolute path");
			}
			const value = validateSetting(command.key, command.value);
			await ctx.settings.write(ctx.settings.pathFor(command.scope, cwd), command.key, value);
			// Directory settings affect detached catalogs too, so invalidate both the
			// per-session model cache and context-aware provider runtimes.
			ctx.models.clear();
			ctx.catalog?.invalidate();
			return settingsSnapshot(ctx.settings, cwd);
		}
		case "listAgentsForDirectory":
			return listAgentDefinitions(ctx.agentDir, command.cwd, command.scope);

		case "saveAgentForDirectory":
			return saveAgentDefinition(
				ctx.agentDir,
				command.cwd,
				command.scope,
				command.agent,
				command.previousName,
			);

		case "deleteAgentForDirectory":
			return deleteAgentDefinition(ctx.agentDir, command.cwd, command.scope, command.name);

		case "prompt": {
			const receivedAt = performance.now();
			const text = await promptTextWithFiles(command, ctx);
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					const attachedAt = performance.now();
					/*
					 * Before the prompt goes anywhere. By the time the agent has started it may
					 * already have written a file, and a capture that raced the turn's first
					 * write would be no use for putting the turn back.
					 */
					await ctx.supervisor.captureBeforePrompt(command.sessionId);
					forgivePc(command.sessionId, ctx);
					const capturedAt = performance.now();
					await runner.prompt(text, command.images);
					// "Starting the agent" is this whole span; the split says which part to fix.
					ctx.diagnostics?.info("session.prompt.started", {
						sessionId: command.sessionId,
						attachMs: Math.round(attachedAt - receivedAt),
						captureMs: Math.round(capturedAt - attachedAt),
						startMs: Math.round(performance.now() - capturedAt),
					});
					return { accepted: true };
				},
				{ submit: true },
			);
		}

		case "steer": {
			const text = await promptTextWithFiles(command, ctx);
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					forgivePc(command.sessionId, ctx);
					await runner.steer(text, command.images, queuedInput(command));
					return { accepted: true };
				},
				{ submit: true },
			);
		}

		case "followUp": {
			const text = await promptTextWithFiles(command, ctx);
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					forgivePc(command.sessionId, ctx);
					await runner.followUp(text, command.images, queuedInput(command));
					return { accepted: true };
				},
				{ submit: true },
			);
		}

		case "abort":
			if (ctx.supervisor.cancelContinuation(command.sessionId)) return { aborted: true };
			/*
			 * Recorded at info, not debug. Stopping a turn is rare, deliberate and
			 * expensive to get wrong, and when somebody says the button did nothing the
			 * first question is whether the command ever arrived. That was unanswerable
			 * for two rounds because the only trace of it was below the log level.
			 */
			ctx.diagnostics?.info("session.abort.requested", { sessionId: command.sessionId });
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					await runner.abort({ continueQueue: true });
					ctx.diagnostics?.info("session.abort.delivered", { sessionId: command.sessionId });
					return { aborted: true };
				},
				{ retry: true },
			);

		// Without an agent, as after a restart, the queue is on disk and comes back with a new one.
		case "removeQueued":
			return withRunner(
				command.sessionId,
				ctx,
				(runner) => runner.removeQueued(command.messageId),
				{ retry: true },
			);

		case "branch":
			return withRunner(command.sessionId, ctx, async (runner) => {
				const result = await runner.branch(command.entryId);
				const state = await runner.getState();
				const branchPoints = state.sessionPath
					? await ctx.store.readBranchPoints(
							state.sessionPath,
							sessionLeafFor(command.sessionId, ctx, runner),
						)
					: [];
				return { ...result, branchPoints };
			});

		case "setModel":
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					await runner.setModel(command.provider, command.modelId, {
						...(command.thinkingLevel ? { thinkingLevel: command.thinkingLevel } : {}),
					});
					return { model: { provider: command.provider, id: command.modelId } };
				},
				{ retry: true },
			);

		case "cycleModel":
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					await runner.cycleModel();
					return runner.getState();
				},
				{ retry: true },
			);

		case "setThinkingLevel":
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					await runner.setThinkingLevel(command.level);
					return { thinkingLevel: command.level };
				},
				{ retry: true },
			);

		case "compact":
			return withRunner(command.sessionId, ctx, async (runner) => {
				await runner.compact(command.instructions);
				return { compacted: true };
			});

		case "setAutoCompaction":
			return withRunner(
				command.sessionId,
				ctx,
				async (runner) => {
					await runner.setAutoCompaction(command.enabled);
					return { autoCompactionEnabled: command.enabled };
				},
				{ retry: true },
			);

		case "newSession": {
			if (
				command.experience !== "chat" &&
				command.target === undefined &&
				(command.cwd !== undefined ? !isAbsolute(command.cwd) : !command.parentSessionPath)
			) {
				throw new MicaError("invalid_request", "cwd must be an absolute path");
			}
			let cwd = command.cwd ?? "";
			if (command.repoRoot !== undefined) {
				if (!isAbsolute(command.repoRoot)) {
					throw new MicaError("invalid_request", "repoRoot must be an absolute path");
				}
				const checkout = await validateWorktreeTarget(command.repoRoot, cwd);
				if (
					command.repositoryId !== undefined &&
					!isSameRepository(checkout.repositoryId, command.repositoryId)
				) {
					throw new MicaError("invalid_request", "target belongs to a different repository");
				}
				cwd = checkout.cwd;
			}
			const created = command.projectId
				? await requireProjects(ctx).createChat(command.projectId)
				: await ctx.supervisor.createSession(
						cwd,
						command.parentSessionPath,
						command.experience,
						command.target,
						command.ownsCheckout,
					);
			/*
			 * createSession has to suppress runner events until omp assigns the real
			 * session id. The creating socket is subscribed only after that handoff,
			 * so replay the authoritative state explicitly instead of leaving a new
			 * chat with no model until its first later event.
			 */
			if (ctx.socket) {
				const snapshotPosition = ctx.hub.acquireSubscription(ctx.socket, created.sessionId);
				ctx.supervisor.noteWatchers(created.sessionId, ctx.hub.subscriberCount(created.sessionId));
				const runner = ctx.supervisor.get(created.sessionId);
				if (!runner) {
					throw new MicaError("internal", "created session is not attached");
				}
				sendStateSnapshot(created.sessionId, await runner.getState(), ctx, snapshotPosition);
			}
			return created;
		}
		case "listWorkspace":
			return command.checkoutsOnly
				? listCheckouts(command.cwd)
				: listWorkspace(command.cwd, workspaceSessionCounter(ctx));
		case "gitChanges":
			await validateGitSession(command, ctx);
			return gitChanges(command.cwd);

		case "gitFileDiff":
			await validateGitSession(command, ctx);
			return gitFileDiff(command.cwd, command.path, command.side);

		case "gitStage":
			await validateGitSession(command, ctx);
			return gitStage(command.cwd, command.paths);

		case "gitUnstage":
			await validateGitSession(command, ctx);
			return gitUnstage(command.cwd, command.paths);

		case "gitDiscard":
			await validateGitSession(command, ctx);
			return gitDiscard(command.cwd, command.paths);

		case "gitCommit":
			await validateGitSession(command, ctx);
			return gitCommit(command.cwd, command.message);

		case "getGitIdentity":
			return getGitIdentity();

		case "setGitIdentity":
			return setGitIdentity(command);

		case "getServerUpdate":
			return ctx.releaseWatch?.status() ?? null;

		case "getGitHubLogin":
			return requireGitHubLogins(ctx).status();

		case "startGitHubSignIn":
			return requireGitHubLogins(ctx).start();

		case "cancelGitHubSignIn":
			return requireGitHubLogins(ctx).cancel();

		case "signOutOfGitHub":
			return requireGitHubLogins(ctx).signOut();

		case "gitFetch":
			await validateGitSession(command, ctx);
			return gitFetch(command.cwd);

		case "gitPull":
			await validateGitSession(command, ctx);
			return gitPull(command.cwd);

		case "gitPush":
			await validateGitSession(command, ctx);
			return gitPush(command.cwd);

		case "gitPublish":
			await validateGitSession(command, ctx);
			return gitPublish(command.cwd);

		case "createWorktree": {
			if (!command.existingBranch) {
				return createWorktree(
					command.cwd,
					command.baseBranch,
					command.name,
					false,
					command.repositoryId,
				);
			}
			const { repositoryId: _identity, ...result } = await prepareBranchWorkspace(
				command.cwd,
				command.name,
				undefined,
				command.repositoryId,
				true,
			);
			return result;
		}

		case "checkoutPullRequest":
			return checkoutPullRequest(command.cwd, command.number, command.repositoryId);

		case "moveMainCheckout":
			return moveMainCheckout(command.cwd, command.repositoryId, busyWorkspaceSessionCounter(ctx));

		case "switchSessionWorkspace":
			return {
				session: await ctx.supervisor.switchSessionWorkspace(command.sessionId, command),
			};

		case "deleteWorktree": {
			const outcome = await deleteWorktree(
				command.cwd,
				command.worktreePath,
				command.deleteLocalBranch,
				command.deleteUpstreamBranch,
				command.forceDeleteLocalBranch,
				command.forceDeleteWorktree,
				async (cwd, excluding) => {
					const inside = (location: string) =>
						pathIsInside(cwd, location) &&
						!excluding.some((nested) => pathIsInside(nested, location));
					const running = await busyWorkspaceSessionCounter(ctx)(cwd, excluding);
					if (running > 0) return running;
					await ctx.store.rememberWorkspacesIn(inside);
					return 0;
				},
			);
			if (outcome.status === "deleted") {
				for (const session of ctx.supervisor.liveSessions()) {
					if (pathIsInside(command.worktreePath, session.cwd)) {
						await ctx.supervisor.detach(session.id, "worktree deleted");
					}
				}
			}
			return outcome;
		}

		case "deleteBranch":
			return deleteBranch(command.cwd, command.branch, command.force, command.deleteUpstreamBranch);

		case "getBranchPoints": {
			const attached = ctx.supervisor.get(command.sessionId);
			if (!attached)
				return ctx.store.readBranchPoints(
					(await sessionFor(command.sessionId, ctx)).path,
					sessionLeafFor(command.sessionId, ctx),
				);
			return withRunner(command.sessionId, ctx, async (runner) => {
				const state = await runner.getState();
				if (state.sessionPath) {
					const leafId = sessionLeafFor(command.sessionId, ctx, runner);
					const branchPoints = await ctx.store.readBranchPoints(state.sessionPath, leafId);
					if (branchPoints.length > 0 || leafId !== undefined) return branchPoints;
				}
				return runner.getBranchPoints();
			});
		}
		case "setApprovalGate":
			await ctx.preferences.setApprovalGate(command.sessionId, command.enabled);
			ctx.approvals.setGate(command.sessionId, command.enabled);
			return { enabled: command.enabled };

		case "setProjectTrust":
			// Only a person answers this, so unlike the others it takes no request without a client.
			if (!ctx.socket || !ctx.hub.isSubscribed(ctx.socket, command.sessionId)) {
				throw new MicaError(
					"invalid_request",
					"only a client subscribed to this session can trust its repository",
				);
			}
			await ctx.supervisor.setProjectTrust(command.sessionId, command.trusted);
			return { trusted: command.trusted };

		case "forgetApprovals": {
			// Same rule as answering one: only a client watching this session may drop
			// what it has agreed to.
			if (ctx.socket && !ctx.hub.isSubscribed(ctx.socket, command.sessionId)) {
				throw new MicaError(
					"invalid_request",
					"only a client subscribed to this session can forget its approvals",
				);
			}
			ctx.approvals.forgetRemembered(command.sessionId);
			return { forgotten: true };
		}

		case "answerAsk": {
			/*
			 * Only a client watching this session may answer for it, for the same reason
			 * an approval needs that: the ask id alone would let any connected socket
			 * answer a question it never saw.
			 */
			if (ctx.socket && !ctx.hub.isSubscribed(ctx.socket, command.sessionId)) {
				throw new MicaError(
					"invalid_request",
					"only a client subscribed to this session can answer its questions",
				);
			}
			const answered = ctx.asks.answer(command.sessionId, command.askId, {
				answers: command.answers,
				...(command.note !== undefined ? { note: command.note } : {}),
				...(command.chat !== undefined ? { chat: command.chat } : {}),
			});
			if (!answered) {
				// Also what the second device sees when it loses the race.
				throw new MicaError(
					"invalid_state",
					`question ${command.askId} is no longer waiting for an answer`,
				);
			}
			return { answered: true };
		}

		case "resolveApproval": {
			/*
			 * Only a client watching this session may answer for it.
			 *
			 * The approval id was the whole authorization before, so any connected socket
			 * could allow a tool call it never saw — including one belonging to a session
			 * in a directory it had never subscribed to. Being subscribed is what makes a
			 * client a participant rather than a bystander.
			 */
			if (ctx.socket && !ctx.hub.isSubscribed(ctx.socket, command.sessionId)) {
				throw new MicaError(
					"invalid_request",
					"only a client subscribed to this session can answer its approvals",
				);
			}

			/*
			 * ...and the approval must actually belong to the session claimed. Otherwise
			 * subscribing to any one session would be enough to answer approvals for
			 * every other, since the broker resolves by id alone.
			 */
			const belongs = ctx.approvals
				.pendingFor(command.sessionId)
				.some((pending) => pending.approvalId === command.approvalId);
			if (!belongs) {
				throw new MicaError("invalid_state", `approval ${command.approvalId} is no longer pending`);
			}

			const applied = ctx.approvals.resolve(command.approvalId, {
				allow: command.allow,
				...(command.reason ? { reason: command.reason } : {}),
				...(command.remember ? { remember: true } : {}),
			});
			if (!applied) {
				// Already answered, timed out, or never existed. Saying so beats
				// reporting success for a decision that changed nothing.
				throw new MicaError("invalid_state", `approval ${command.approvalId} is no longer pending`);
			}
			return { resolved: true };
		}

		case "listProviderAuth":
			return ctx.providerLogin.list();

		case "startProviderAuth":
			return ctx.providerLogin.start(command.provider, ctx.socket);

		case "submitProviderAuth":
			return ctx.providerLogin.submit(command.flowId, command.input, ctx.socket);

		case "cancelProviderAuth":
			return ctx.providerLogin.cancel(command.flowId, ctx.socket);

		case "removeProviderAuth":
			await ctx.providerLogin.remove(command.provider);
			return { removed: true };

		case "createPairingCode":
			return ctx.auth.createPairingCode(command.deviceId);

		case "createRunnerPairingCode":
			if (!ctx.device) throw new MicaError("unauthorized", "Only a paired device can set up a PC");
			return ctx.auth.createRunnerPairingCode(ctx.device.id);

		case "listPcHosts":
			return pcAccess(ctx).list();

		case "revokePcAccess": {
			const target = (await ctx.store.find(command.sessionId))?.target;
			if (!target) throw new MicaError("invalid_request", "This session does not run on a PC");
			const subject = ctx.projects?.pcSubject(command.sessionId, target);
			pcAccess(ctx).revoke(subject?.id ?? command.sessionId, target);
			return { revoked: true };
		}

		case "limitToPc":
			pcSocket(ctx);
			ctx.limitToPc?.();
			return { limited: true };

		case "registerPcHost": {
			const { socket, device } = pcSocket(ctx);
			const targets = new Map<string, ExecutionTarget>();
			if (command.grants.length > 0) {
				const archived = new Set(ctx.preferences.archivedSessionIds());
				for (const { id, target } of (await ctx.store.list()).sessions)
					if (target && !archived.has(id) && !ctx.projects?.pcSubject(id, target))
						targets.set(id, target);
			}
			const pc = ctx.auth.pcOf(device);
			pcAccess(ctx).register(
				socket,
				{ deviceId: pc.id, name: pc.name, account: command.account, ...command.settings },
				command.grants,
				(id) => targets.get(id) ?? ctx.projects?.pcOfSubject(id),
				device.pcOnly === true,
			);
			return { registered: true, deviceId: pc.id };
		}

		case "registerPcCopy":
			pcAccess(ctx).offerCopy(pcSocket(ctx).socket);
			return { registered: true };

		case "registerPcScreen":
			pcAccess(ctx).offerScreen(pcSocket(ctx).socket);
			return { registered: true };

		case "resolvePcGrant": {
			const { socket } = pcSocket(ctx);
			if (!pcAccess(ctx).resolveGrant(socket, command, command.allowed))
				throw new MicaError("invalid_state", "No matching PC approval is pending");
			return { resolved: true };
		}

		case "endPcGrant": {
			const { socket } = pcSocket(ctx);
			return { ended: pcAccess(ctx).end(socket, command) };
		}

		case "pcRunOutput": {
			const { socket } = pcSocket(ctx);
			return {
				accepted: pcAccess(ctx).output(socket, command.requestId, command.seq, command.chunk),
			};
		}

		case "resolvePcRun": {
			const { socket } = pcSocket(ctx);
			return { accepted: pcAccess(ctx).resolveRun(socket, command.requestId, command.result) };
		}

		case "listDevices":
			return { devices: ctx.auth.listDevices(), currentDeviceId: ctx.device?.id ?? null };

		case "revokeDevice":
			// A revoked device is cut off by the revocation poll in `server.ts` within
			// about two seconds, so nothing has to be broadcast from here.
			return { revoked: ctx.auth.revokeDevice(command.deviceId) };
		case "listTerminals":
			requireSessionSubscription(command.sessionId, ctx, "terminals");
			return { terminals: terminalManager(ctx).list(command.sessionId) };

		case "listBrowserTabs":
			requireSessionSubscription(command.sessionId, ctx, "browser tabs");
			return { tabs: browserRegistry(ctx).listTabs(command.sessionId) };

		case "attachBrowserTab": {
			const tab = requireBrowserTab(command.tabId, ctx);
			const socket = ctx.socket;
			if (!socket) {
				throw new MicaError("invalid_request", "attachBrowserTab requires a socket");
			}
			const result = await browserRegistry(ctx).attach(
				command.tabId,
				{ quality: command.quality, maxWidth: command.maxWidth },
				(event) => {
					ctx.hub.sendTo(socket, { kind: "browser-event", tabId: command.tabId, event });
				},
			);
			trackBrowserTab(socket, tab.id, ctx);
			return result;
		}

		case "detachBrowserTab": {
			requireBrowserTab(command.tabId, ctx, true);
			if (!ctx.socket) {
				throw new MicaError("invalid_request", "detachBrowserTab requires a socket");
			}
			await browserRegistry(ctx).detach(command.tabId);
			untrackBrowserTab(ctx.socket, command.tabId, ctx);
			return { ok: true };
		}

		case "browserInput":
			requireBrowserTab(command.tabId, ctx);
			await browserRegistry(ctx).input(command.tabId, command.event);
			return { ok: true };

		case "browserNavigate": {
			const tab = requireBrowserTab(command.tabId, ctx);
			if (tab.sessionId !== command.sessionId) {
				throw new MicaError("invalid_request", "browser tab belongs to another session");
			}
			await browserRegistry(ctx).navigate(command.tabId, command.action, command.url);
			return { ok: true };
		}

		case "closeBrowserTab":
			requireBrowserTab(command.tabId, ctx, true);
			await browserRegistry(ctx).closeTab(command.tabId);
			untrackBrowserTabEverywhere(command.tabId, ctx);
			return { ok: true };

		case "listBrowserSignIns":
			return { signIns: await listSignIns(signInsPath(ctx)) };
		case "saveBrowserSignIn":
			return { signIns: await saveSignIn(signInsPath(ctx), command.origin, command.data) };
		case "removeBrowserSignIn":
			return { signIns: await removeSignIn(signInsPath(ctx), command.origin) };

		case "openTerminal": {
			requireSessionSubscription(command.sessionId, ctx, "terminals");
			if (!ctx.socket) {
				throw new MicaError("invalid_request", "openTerminal requires a socket");
			}
			const session = await sessionFor(command.sessionId, ctx);
			const live = ctx.supervisor.liveSessions().find((entry) => entry.id === session.id);
			const cwd = await requireDirectory(live?.cwd ?? session.cwd);
			await validateSessionCheckout(session, cwd, ctx);
			const manager = terminalManager(ctx);
			const terminal = await manager.open({
				sessionId: command.sessionId,
				cwd,
				cols: command.cols,
				rows: command.rows,
			});
			return manager.attach({
				socket: ctx.socket,
				terminalId: terminal.id,
				cols: command.cols,
				rows: command.rows,
			});
		}

		case "attachTerminal": {
			requireTerminal(command.terminalId, ctx);
			if (!ctx.socket) {
				throw new MicaError("invalid_request", "attachTerminal requires a socket");
			}
			return terminalManager(ctx).attach({
				socket: ctx.socket,
				terminalId: command.terminalId,
				cols: command.cols,
				rows: command.rows,
			});
		}

		case "detachTerminal":
			requireTerminal(command.terminalId, ctx, true);
			if (!ctx.socket) {
				throw new MicaError("invalid_request", "detachTerminal requires a socket");
			}
			terminalManager(ctx).detach({ socket: ctx.socket, terminalId: command.terminalId });
			return { detached: true, terminalId: command.terminalId };

		case "terminalInput":
			requireTerminal(command.terminalId, ctx);
			terminalManager(ctx).write({ terminalId: command.terminalId, data: command.data });
			return { written: true };

		case "terminalResize":
			requireTerminal(command.terminalId, ctx);
			terminalManager(ctx).resize({
				terminalId: command.terminalId,
				cols: command.cols,
				rows: command.rows,
			});
			return { cols: command.cols, rows: command.rows };

		case "closeTerminal":
			requireTerminal(command.terminalId, ctx, true);
			await terminalManager(ctx).close(command.terminalId);
			return { closed: true, terminalId: command.terminalId };
	}
}

/**
 * List sessions from disk, merged with any that are live.
 *
 * The merge is still needed while a live session file is being created or when a
 * disk listing lags behind the child. Without this, creating a session and reloading
 * could make it vanish from the sidebar.
 *
 * Disk entries win on conflict: they carry real message counts and sizes, where a
 * live entry only knows the session exists.
 */

async function listSessions(
	cwd: string | undefined,
	ctx: DispatchContext,
): Promise<SessionListResult> {
	const fromDisk = await ctx.store.list(cwd === undefined ? {} : { cwd });
	const duplicateDiskIds = new Set<string>();
	const seen = new Set<string>();
	for (const session of fromDisk.sessions) {
		if (seen.has(session.id)) duplicateDiskIds.add(session.id);
		seen.add(session.id);
	}
	const streamingSessionIds = ctx.supervisor.streamingSessionIds();

	const live = await Promise.all(
		ctx.supervisor
			.liveSessions()
			.filter((session) => !seen.has(session.id))
			.filter((session) => cwd === undefined || session.cwd === cwd)
			.map(async (session) => {
				if (session.experience === "chat") return session;
				const githubLinks = await ctx.store.githubLinksForPath(session.path);
				return githubLinks.length ? { ...session, githubLinks } : session;
			}),
	);
	const sessions =
		live.length === 0
			? fromDisk.sessions
			: [...fromDisk.sessions, ...live].sort((a, b) => b.modifiedAt - a.modifiedAt);
	const knownSessionIds = new Set(sessions.map((session) => session.id));
	const unseenSessionResults = Object.fromEntries(
		Object.entries(ctx.preferences.unseenSessionResults()).filter(([sessionId]) =>
			knownSessionIds.has(sessionId),
		),
	);
	ctx.diagnostics?.info("session.list", {
		requestId: ctx.requestId ?? null,
		cwdProvided: cwd !== undefined,
		diskCount: fromDisk.sessions.length,
		liveCount: live.length,
		resultCount: sessions.length,
		streamingCount: streamingSessionIds.length,
		skippedProjects: fromDisk.skippedProjects,
		duplicateDiskCount: duplicateDiskIds.size,
		duplicateDiskIds: [...duplicateDiskIds].slice(0, 16),
	});
	return {
		sessions,
		skippedProjects: fromDisk.skippedProjects,
		streamingSessionIds,
		awaitingSessionIds: (await ctx.github?.watches.awaitingSessionIds().catch(() => [])) ?? [],
		archivedSessionIds: ctx.preferences.archivedSessionIds(),
		sessionFolders: ctx.preferences.sessionFolders(),
		projects: (await ctx.projects?.list()) ?? [],
		unseenSessionResults,
	};
}

async function persistedExecutionPlan(
	sessionId: string,
	ctx: DispatchContext,
): Promise<PlanState | null> {
	/*
	 * A fresh execution session is live before omp writes its first JSONL entry. The
	 * supervisor owns its path during that window, so disk lookup alone cannot recover
	 * the plan that the server already wrote.
	 */
	const session =
		ctx.supervisor.liveSessions().find((candidate) => candidate.id === sessionId) ??
		(await ctx.store.find(sessionId));
	const plan = session ? await ctx.store.readExecutionPlan(session.path) : null;
	return plan ? { mode: "none", content: plan.content } : null;
}

/**
 * Attach the session's plan to a live state read.
 *
 * The child knows nothing about plans now, so this is the only thing that puts one on
 * the state — which is what a reconnecting browser recovers a pending review from. A
 * live plan wins over a persisted one: a session that is planning again has moved past
 * whatever it last executed.
 */
async function withPlan(
	sessionId: string,
	state: SessionState,
	ctx: DispatchContext,
): Promise<SessionState> {
	state = { ...state, ...ctx.admissionState?.(sessionId) };
	if (ctx.requestUsage) {
		const records = await ctx.requestUsage.read(sessionId);
		for (const record of state.usageRequests ?? []) await ctx.requestUsage.append(record);
		state = {
			...state,
			usageRequests: [
				...new Map(
					[...records, ...(state.usageRequests ?? [])].map((record) => [record.requestId, record]),
				).values(),
			].slice(-256),
			usageAggregate: await ctx.requestUsage.readRootAggregate(sessionId),
		};
	}
	const live = ctx.plan.stateFor(sessionId);
	if (live.mode !== "none" || live.awaitingApproval) return { ...state, plan: live };
	const persisted = await persistedExecutionPlan(sessionId, ctx);
	return persisted ? { ...state, plan: persisted } : state;
}

function sendStateSnapshot(
	sessionId: string,
	state: SessionState,
	ctx: DispatchContext,
	position?: { revision: string; sequence: number },
): void {
	if (!ctx.socket) return;
	ctx.hub.sendSnapshotTo(ctx.socket, sessionId, { type: "state", state }, position);
}

/**
 * Attach, then bring the caller up to date.
 *
 * A client subscribing mid-turn has missed every delta so far, so it gets the
 * in-flight partial as a snapshot. Without that it would render an empty
 * assistant bubble until the turn happened to finish.
 */
async function subscribe(
	sessionId: string,
	ctx: DispatchContext,
	onlyIfRunning: boolean,
	cursor: { revision?: string; afterSequence?: number },
	passive = false,
): Promise<{
	subscribed: boolean;
	state?: SessionState;
	revision?: string;
	sequence?: number;
	resetRequired?: boolean;
}> {
	if (!ctx.socket) throw new MicaError("invalid_request", "subscribe requires a socket");
	if (onlyIfRunning && !ctx.supervisor.isBusy(sessionId)) return { subscribed: false };

	// A follower never starts an agent; it only listens to one that is already there.
	const existing = passive ? ctx.supervisor.get(sessionId) : null;
	if (passive && !existing) return { subscribed: false };
	const runner = existing ?? (await ctx.supervisor.attach(sessionId));
	const snapshotPosition = ctx.hub.acquireSubscription(ctx.socket, sessionId, cursor, { passive });
	// Someone is watching again, so any grace clock started by an earlier departure stops.
	// A downgrade to passive lowers the count, which starts that clock instead.
	ctx.supervisor.noteWatchers(sessionId, ctx.hub.subscriberCount(sessionId));
	/*
	 * Everything from here to the state read is answered from what this process already
	 * holds, and so runs without yielding. That is what lets it be stamped with the
	 * position captured above: the socket is synchronized from the moment the
	 * subscription is acquired, so live frames start advancing the client's cursor
	 * immediately, and a snapshot behind that cursor is dropped as a delayed one. An
	 * await anywhere in here would silently discard the whole burst on a busy session.
	 */
	const fileStatuses = ctx.supervisor.fileStatusesOf(sessionId);
	if (fileStatuses.length > 0) {
		ctx.hub.sendSnapshotTo(
			ctx.socket,
			sessionId,
			{ type: "files.status", changes: fileStatuses, cleared: [] },
			snapshotPosition,
		);
	}

	const inFlight = runner.inFlightMessage;
	if (inFlight) {
		ctx.hub.sendSnapshotTo(
			ctx.socket,
			sessionId,
			{ type: "message.snapshot", message: inFlight },
			snapshotPosition,
		);
	}

	/*
	 * Tell the new client what it is walking into: whether the gate is on, and any
	 * approvals already waiting. Without this a client that connects mid-approval
	 * sees a stalled agent with no explanation and no way to unblock it.
	 */
	ctx.hub.sendSnapshotTo(
		ctx.socket,
		sessionId,
		{ type: "approval.gate", enabled: ctx.approvals.isGated(sessionId) },
		snapshotPosition,
	);
	/*
	 * A question that is still waiting, replayed like a pending approval.
	 *
	 * A browser tab reconnects constantly, and a question holds the turn open with no
	 * clock behind it. Without this the session stays held with no card on screen.
	 * The snapshot after it is the full list, so a client drops a card for a question
	 * that died with its host. `ask.requested` stays for clients that predate it.
	 */
	const asks = ctx.asks.pendingFor(sessionId);
	for (const ask of asks) {
		ctx.hub.sendSnapshotTo(ctx.socket, sessionId, { type: "ask.requested", ask }, snapshotPosition);
	}
	ctx.hub.sendSnapshotTo(ctx.socket, sessionId, { type: "ask.snapshot", asks }, snapshotPosition);
	for (const pending of ctx.approvals.pendingFor(sessionId)) {
		ctx.hub.sendSnapshotTo(
			ctx.socket,
			sessionId,
			{
				type: "approval.requested",
				approvalId: pending.approvalId,
				toolName: pending.toolName,
				...(pending.input !== undefined ? { input: pending.input } : {}),
				...(pending.preview === undefined ? {} : { preview: pending.preview }),
				expiresAt: pending.expiresAt,
			},
			snapshotPosition,
		);
	}

	/*
	 * Attach completes before this socket is subscribed, so its startup state was
	 * necessarily missed, and this is where it is made up.
	 *
	 * Best-effort, because reading state means asking the child and asking can stall for
	 * the full request deadline. Deliberately not hoisted above the subscription: the
	 * socket would then receive nothing at all while a blocked queue is waited out,
	 * which is the failure that made opening a session mid-turn go blank.
	 *
	 * Stamped where it lands rather than where the burst was, because the position from
	 * before the await is not this snapshot's position and claiming it would have the
	 * client drop it. Slightly stale state that arrives beats current state that does
	 * not, and the next `state` event corrects it either way.
	 */
	let state: SessionState | undefined;
	try {
		state = await withPlan(sessionId, await runner.getState(), ctx);
		sendStateSnapshot(sessionId, state, ctx);
	} catch (error) {
		// The next `state` event carries it instead. Recorded because a blocked queue and
		// a real bug look identical from the client, which sees only a missing snapshot.
		ctx.log?.(
			`[mica] subscribe could not read state for ${sessionId}: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}

	/*
	 * The command list asks the child, and asking can stall for a long time.
	 *
	 * omp runs one ordinary command at a time, and a `/skill:…` prompt holds that queue
	 * for its entire turn because omp answers the request only once the turn is over.
	 * Start this read without delaying the subscription response.
	 */
	const socket = ctx.socket;
	/*
	 * Sent here as well as on change, because the adapter publishes only when a
	 * server moves. A browser that subscribes to a session that settled minutes ago
	 * would otherwise see an empty panel until something happened to it.
	 */
	const mcpStatus = runner.mcpStatus;
	if (mcpStatus) {
		ctx.hub.sendSnapshotTo(socket, sessionId, { type: "mcp.status", status: mcpStatus });
	}
	if (runner.mcpLog.length > 0) {
		ctx.hub.sendSnapshotTo(socket, sessionId, { type: "mcp.log", entries: [...runner.mcpLog] });
	}
	void runner
		.listCommands()
		.then((commands) => {
			// Stamped on arrival, for the same reason as the state snapshot.
			ctx.hub.sendSnapshotTo(socket, sessionId, { type: "commands.updated", commands });
		})
		.catch(() => undefined);
	return {
		subscribed: true,
		...(state ? { state } : {}),
		revision: snapshotPosition.revision,
		sequence: snapshotPosition.sequence,
		resetRequired: snapshotPosition.resetRequired,
	};
}
/**
 * Read history from whichever source is authoritative.
 *
 * A live child is preferred because it can hold state that is not on disk yet.
 * With no child attached, the session is read from disk. Reading history never
 * starts an agent only to answer a page request.
 *
 * A live child that answers with nothing is not believed while the session file
 * still holds messages. A child can be exposed here before it has been pointed at
 * the requested session, and its pager can also be older than the file when another
 * writer advanced the session. Either way, the live answer can look complete while
 * the file has more history, and the client would rebuild its transcript from it.
 * Messages are only ever added to a session, so a non-empty live page with a smaller
 * total than the file means the child does not know the latest history yet.
 * Equal counts are not enough. Different content at the same positions means the
 * child has the wrong session or view, so the disk display transcript wins.
 */
/**
 * Live sessions whose last page compared equal to the file, keyed by runner so the
 * record dies with the attachment that earned it.
 */
const verifiedLivePages = new WeakMap<object, VerifiedPage>();

async function readMessages(
	sessionId: string,
	options: { before?: number; limit?: number },
	ctx: DispatchContext,
): Promise<MessagePage> {
	const startedAt = performance.now();
	const before = ctx.hub.position(sessionId);
	const subscriptionGeneration =
		ctx.socket === undefined ? null : ctx.hub.subscriptionGeneration(ctx.socket, sessionId);
	const runner = ctx.supervisor.get(sessionId);
	let source: "live" | "live-disk-fallback" | "disk" = runner ? "live" : "disk";
	const summary = await ctx.store.find(sessionId);
	let page: UnpositionedMessagePage;
	let inFlightIncluded = false;

	let diskChecked = false;
	if (runner) {
		const live = await runner.getMessages(options);
		page = { ...live, messages: deferToolResults(live.messages) };
		if (summary && (options.before === undefined || page.messages.length === 0 || !page.hasOlder)) {
			/*
			 * Along the branch the child is on. Branching appends nothing, so the file
			 * still ends with the branch that was left; reading it without the leaf
			 * would report more messages than the child has and win the comparison
			 * below, putting the abandoned turns back on screen.
			 */
			const leafId = sessionLeafFor(sessionId, ctx, runner);
			/*
			 * One stat instead of a parse, once the host has been checked against the
			 * file and nothing has changed since. See `live-verification.ts`.
			 */
			const file = await stat(summary.path).catch(() => undefined);
			if (!stillVerified(verifiedLivePages.get(runner), file, page, leafId)) {
				diskChecked = true;
				const fromDisk = await readMessagesFromDisk(summary.path, options, ctx, leafId);
				const liveIsEmpty = page.messages.length === 0;
				const diskIsAhead = fromDisk.totalMessages > page.totalMessages;
				const equalCountConflict =
					fromDisk.totalMessages === page.totalMessages &&
					!isDeepStrictEqual(fromDisk.messages, page.messages);
				if (fromDisk.messages.length > 0 && (liveIsEmpty || diskIsAhead || equalCountConflict)) {
					ctx.diagnostics?.warn("session.history.diverged", {
						requestId: ctx.requestId ?? null,
						sessionId,
						liveTotal: page.totalMessages,
						diskTotal: fromDisk.totalMessages,
						...firstDivergence(fromDisk.messages, page.messages),
					});
					page = fromDisk;
					source = "live-disk-fallback";
					verifiedLivePages.delete(runner);
				} else if (file !== undefined && page.messages.length > 0) {
					verifiedLivePages.set(runner, verifiedFrom(file, page, leafId));
				}
			}
		}
		/*
		 * omp's pager returns committed messages, so the one being written is in no
		 * page. With an honest position it would be neither carried nor replayed: the
		 * next delta would find nothing to append to, rebuild a placeholder, mark the
		 * timeline desynced, and the view would refetch into the same hole. The
		 * subscribe path already hands this message over for the same reason.
		 */
		if (options.before === undefined) {
			const inFlight = runner.inFlightMessage;
			if (inFlight && !page.messages.some((message) => message.id === inFlight.id)) {
				page = { ...page, messages: [...page.messages, inFlight] };
				inFlightIncluded = true;
			}
		}
		if (summary) {
			const loadedTurns = page.messages.filter((message) => message.role === "user").length;
			const changes = await ctx.store.readModelChanges(summary.path);
			page = {
				...page,
				modelChanges: changes.filter(
					(change) => change.turnsAgo === undefined || change.turnsAgo < loadedTurns,
				),
			};
		}
	} else {
		if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
		page = await readMessagesFromDisk(summary.path, options, ctx, sessionLeafFor(sessionId, ctx));
	}

	const after = ctx.hub.position(sessionId);
	const sameSynchronizedSubscription =
		subscriptionGeneration !== null &&
		ctx.socket !== undefined &&
		ctx.hub.subscriptionGeneration(ctx.socket, sessionId) === subscriptionGeneration;
	if (
		before.revision !== after.revision ||
		(before.sequence !== after.sequence && !sameSynchronizedSubscription)
	) {
		ctx.diagnostics?.warn("session.history.stale", {
			requestId: ctx.requestId ?? null,
			sessionId,
			source,
			requestedBefore: options.before ?? null,
			requestedLimit: options.limit ?? null,
			startRevision: before.revision,
			startSequence: before.sequence,
			endRevision: after.revision,
			endSequence: after.sequence,
			durationMs: Math.round(performance.now() - startedAt),
		});
		throw new MicaError("stale_cursor", "history changed while it was being read", {
			retryable: true,
		});
	}

	ctx.diagnostics?.info("session.history.read", {
		requestId: ctx.requestId ?? null,
		sessionId,
		source,
		diskChecked,
		requestedBefore: options.before ?? null,
		requestedLimit: options.limit ?? null,
		returnedMessages: page.messages.length,
		totalMessages: page.totalMessages,
		hasOlder: page.hasOlder,
		inFlightIncluded,
		startRevision: before.revision,
		startSequence: before.sequence,
		endRevision: after.revision,
		endSequence: after.sequence,
		durationMs: Math.round(performance.now() - startedAt),
	});
	/*
	 * Stamped with the position held before the read, which is the only one that can be
	 * claimed honestly.
	 *
	 * A position read after the child answers looks exact and is not: resolving the
	 * reply only *schedules* the awaiting continuation, while the stdout reader carries
	 * on through the rest of its buffer, journalling as it goes. And a page is not a
	 * point in time at all — the pager walks it over many round trips, during which a
	 * running turn keeps emitting. Anything above this position is therefore replayed,
	 * whether or not the page already carries it, which is safe because `part.delta`
	 * now says where it belongs and every other replayable event is a write by key.
	 */
	return { ...page, revision: before.revision, sequence: before.sequence };
}

async function readCompactedMessages(
	sessionId: string,
	options: HistoryPageOptions,
	ctx: DispatchContext,
): Promise<CompactedMessagePage> {
	const startedAt = performance.now();
	const summary = await ctx.store.find(sessionId);
	if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
	const runner = ctx.supervisor.get(sessionId);
	const page = await ctx.store.readCompactedHistoryPage(
		summary.path,
		options,
		sessionLeafFor(sessionId, ctx, runner),
	);
	ctx.diagnostics?.info("session.history.compacted", {
		requestId: ctx.requestId ?? null,
		sessionId,
		requestedBefore: options.before ?? null,
		requestedLimit: options.limit ?? null,
		returnedMessages: page.messages.length,
		totalMessages: page.totalMessages,
		hasOlder: page.hasOlder,
		durationMs: Math.round(performance.now() - startedAt),
	});
	return { ...page, messages: deferToolResults(page.messages) };
}

/** One page of a session file, with the model facts that only disk knows. */
async function readMessagesFromDisk(
	path: string,
	options: { before?: number; limit?: number },
	ctx: DispatchContext,
	leafId?: string | null,
): Promise<UnpositionedMessagePage> {
	const [page, persistedModel, modelChanges, agentRuns] = await Promise.all([
		ctx.store.readHistoryPage(path, options, leafId),
		ctx.store.readPersistedModel(path),
		ctx.store.readModelChanges(path),
		ctx.store.readAgentRuns(path),
	]);
	const loadedTurns = page.messages.filter((message) => message.role === "user").length;
	return {
		...page,
		messages: deferToolResults(page.messages),
		persistedModel,
		modelChanges: modelChanges.filter(
			(change) => change.turnsAgo === undefined || change.turnsAgo < loadedTurns,
		),
		...(Object.keys(agentRuns).length > 0 ? { agentRuns } : {}),
	};
}

/** Select a complete-turn history window from a disk transcript. */
export function pageFromDisk(
	messages: ChatMessage[],
	options: { before?: number; limit?: number },
): UnpositionedMessagePage {
	return pageByTurns(messages, messages.length, options, DEFAULT_PAGE_LIMIT);
}

/**
 * Drop tool output from a history page, and read it back on demand.
 *
 * A page carries a turn's worth of results, and `edit` and `write` put a whole diff
 * in `details`, so sending all of it makes opening an old conversation expensive.
 *
 * A spawn is the exception. Its result is small, and it is the only record of which
 * helper ran: the extension's agent id lives in `details`, and the fleet panel reads
 * the transcript by that id. Deferring it meant a reloaded conversation offered no
 * transcript until someone expanded the card, which is what fetches the rest.
 */
/**
 * Where a live page first disagrees with the file, for the log.
 *
 * The fallback used to say only that it happened. A child that holds a different
 * transcript from the one it wrote is the source of every flip between views the
 * client sees, and without this there was no way to tell what the child had changed.
 */
export function firstDivergence(
	disk: readonly ChatMessage[],
	live: readonly ChatMessage[],
): Record<string, unknown> {
	const count = Math.max(disk.length, live.length);
	for (let index = 0; index < count; index += 1) {
		const a = disk[index];
		const b = live[index];
		if (a === undefined || b === undefined) {
			return {
				at: index,
				onlyOn: a === undefined ? "live" : "disk",
				id: (a ?? b)?.id ?? null,
				role: (a ?? b)?.role ?? null,
			};
		}
		if (isDeepStrictEqual(a, b)) continue;
		const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
			(key) =>
				!isDeepStrictEqual(
					(a as Record<string, unknown>)[key],
					(b as Record<string, unknown>)[key],
				),
		);
		return { at: index, id: a.id, role: a.role, keys };
	}
	return { at: null };
}

/**
 * Every tool result is fetched on demand, except the two that say how a helper ended and
 * the two that name a project thread, which draw as that thread rather than as a call.
 *
 * A spawn's result is the helper's answer. A collected result is the same answer, and
 * its first two lines are the only place a helper whose result the model fetched ever
 * reports that it finished: collecting suppresses the completion notice, by design in
 * the extension. Deferring it emptied the one message that could settle such a helper,
 * so a fan-out the model collected sat at "background" until the session ended, hours
 * after the work was done.
 */
export function deferToolResults(messages: readonly ChatMessage[]): ChatMessage[] {
	return messages.map((message) => {
		if (message.role !== "toolResult") return message;
		if (message.toolName === SUBAGENT_TOOL_NAME) return message;
		if (message.toolName === SUBAGENT_RESULT_TOOL_NAME) return message;
		if (message.toolName === START_THREAD_TOOL_NAME) return message;
		if (message.toolName === MESSAGE_THREAD_TOOL_NAME) return message;
		const { details, ...summary } = message;
		const changed = changedLines(parseDiff(asEditDetails(details)?.diff ?? ""));
		return {
			...summary,
			content: [],
			deferred: true,
			...(changed ? { changed } : {}),
			// Its row names the machine and the elements, which are in here and take a line.
			...(message.toolName === SCREEN_TOOL_NAME && details !== undefined ? { details } : {}),
		};
	});
}

/**
 * Read helper output from the server-owned path.
 *
 * The path uses the session's cwd and id. The client supplies only the helper id.
 */
async function stopWorkflow(
	sessionId: string,
	workflowId: string,
	workerIndex: number | undefined,
	ctx: DispatchContext,
): Promise<{ requested: true }> {
	const runner = ctx.supervisor.get(sessionId);
	if (!runner)
		throw new MicaError("session_not_attached", "subscribe before controlling workflows");
	ctx.supervisor.assertCommandAllowed(sessionId, runner);
	ctx.supervisor.touch(sessionId);
	await runner.stopWorkflow(workflowId, workerIndex);
	return { requested: true };
}

async function readSubagentTranscript(
	sessionId: string,
	subagentId: string,
	fromByte: number | undefined,
	ctx: DispatchContext,
): Promise<SubagentTranscript> {
	const runner = ctx.supervisor.get(sessionId);
	if (runner) {
		ctx.supervisor.assertCommandAllowed(sessionId, runner);
		ctx.supervisor.touch(sessionId);
		return runner.getSubagentTranscript(subagentId, fromByte);
	}

	const summary = await ctx.store.find(sessionId);
	if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
	return readSubagentTranscriptFile(summary.cwd, sessionId, subagentId, fromByte);
}

/**
 * Find a session before serving a file command.
 *
 * A missing session must stay distinct from a missing path. This check also keeps a
 * stale session id from turning into a file lookup.
 */
async function sessionFor(sessionId: string, ctx: DispatchContext) {
	const summary = await ctx.store.find(sessionId);
	if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
	return summary;
}

/** A project's files and artifacts are read by its own id, also before it has a conversation. */
async function requireOwner(id: string, ctx: DispatchContext): Promise<void> {
	if (!ctx.projects?.has(id)) await sessionFor(id, ctx);
}

async function validateSessionCheckout(
	session: Awaited<ReturnType<typeof sessionFor>>,
	cwd: string,
	ctx: DispatchContext,
): Promise<void> {
	if (session.workspaceOriginCwd) await ctx.store.validateWorkspaceAttachment(session, cwd);
}

async function validateGitSession(
	{ sessionId, cwd }: { sessionId?: string; cwd: string },
	ctx: DispatchContext,
): Promise<void> {
	if (sessionId === undefined) return;
	const session = await sessionFor(sessionId, ctx);
	if (cwd !== session.cwd) {
		throw new MicaError("invalid_request", "the session working directory has changed");
	}
	await validateSessionCheckout(session, cwd, ctx);
}

/**
 * Browse a session's files. With no path, the roots themselves.
 *
 * Off disk with no child, like the session list — opening a panel must not start an
 * agent.
 */
async function listFiles(
	{ sessionId, path, scope }: Extract<ClientCommand, { command: "listFiles" }>,
	ctx: DispatchContext,
): Promise<unknown> {
	const session = await sessionFor(sessionId, ctx);
	if (path === undefined) {
		const hasRepo = await validateSessionCheckout(session, session.cwd, ctx).then(
			() => true,
			(error: unknown) => {
				if (error instanceof MicaError) return false;
				throw error;
			},
		);
		const roots = await rootsFor(session);
		/*
		 * Artifacts only when the session actually has some.
		 *
		 * omp creates that directory the first time an agent writes an artifact, and
		 * most sessions never do — 20 of 363 on the machine this was built on. Returned
		 * unconditionally it becomes a heading with a red "no file at …" under it on
		 * every other session, which teaches a reader to ignore the one place errors
		 * appear.
		 */
		const hasArtifacts = await stat(roots.artifacts)
			.then((info) => info.isDirectory())
			.catch(() => false);

		return {
			roots: [
				...(hasRepo ? [{ label: "repo", path: roots.repo }] : []),
				...(hasArtifacts ? [{ label: "artifacts", path: roots.artifacts }] : []),
			],
			/*
			 * This path is separate from the row. The tree draws the row and would show
			 * an error when the directory is missing. A `local://` reference resolves
			 * against this path, so it must always be present.
			 */
			artifactsRoot: roots.artifacts,
		};
	}
	if (scope === "repo-tree") {
		await validateSessionCheckout(session, session.cwd, ctx);
	} else if (session.workspaceOriginCwd) {
		const roots = await rootsFor(session);
		if (
			!pathIsInside(roots.artifacts, path) &&
			(pathIsInside(session.cwd, path) || pathIsInside(roots.repo, path))
		) {
			await validateSessionCheckout(session, session.cwd, ctx);
		}
	}
	return { listing: await listDirectory(path) };
}

async function readFileFor(
	sessionId: string,
	path: string,
	ctx: DispatchContext,
): Promise<unknown> {
	await requireOwner(sessionId, ctx);
	return readFileContent(path);
}

async function statFileFor(
	sessionId: string,
	path: string,
	ctx: DispatchContext,
): Promise<unknown> {
	await requireOwner(sessionId, ctx);
	return statFileAt(path);
}
async function getState(sessionId: string, ctx: DispatchContext): Promise<SessionState> {
	const runner = ctx.supervisor.get(sessionId);
	if (!runner) {
		// Deliberately not synthesized. Live state does not exist for a detached
		// session, and inventing an "idle" one would let a UI report a session as
		// done when nothing is actually known about it.
		throw new MicaError(
			"session_not_attached",
			`session ${sessionId} has no agent attached; subscribe first`,
		);
	}
	ctx.supervisor.assertCommandAllowed(sessionId, runner);
	ctx.supervisor.touch(sessionId);
	return withPlan(sessionId, await runner.getState(), ctx);
}

/**
 * A session's figures, from the agent when one is already there and from the file
 * when one is not.
 *
 * The live agent is preferred because it holds the context window, and because its
 * answer is the one every other reading is compared against. What changed is the
 * other branch: this used to attach an agent to read a number, which spawns a child
 * and leaves the next turn with a cold prompt cache. Now an idle session is read
 * from its own transcript and stays idle.
 */
async function getStats(sessionId: string, ctx: DispatchContext): Promise<SessionStats> {
	if (ctx.supervisor.get(sessionId) !== null) {
		return withRunner(sessionId, ctx, async (runner) => runner.getStats(), { retry: true });
	}
	if (!ctx.readOnlySessions) {
		return withRunner(sessionId, ctx, async (runner) => runner.getStats(), { retry: true });
	}
	const summary = await ctx.store.find(sessionId);
	if (!summary) {
		throw new MicaError("session_not_found", `no session with id ${sessionId}`);
	}
	return ctx.readOnlySessions.readStats(summary.path, summary.cwd);
}

/**
 * Spend across every transcript on this machine.
 *
 * Titles come from the store's listing so a row reads as a conversation rather than
 * a UUID. A listing that fails is not fatal: the figures are the point, the titles
 * are decoration.
 */
async function usageHistory(ctx: DispatchContext, days?: number): Promise<UsageHistoryResult> {
	const titles = new Map<string, string>();
	try {
		const listing = await ctx.store.list();
		for (const session of listing.sessions) {
			if (session.title) titles.set(session.id, session.title);
		}
	} catch {
		/* Figures without titles still answer the question. */
	}
	return readUsageHistory({
		roots: ctx.store.deletionRoots,
		deletedSessionsPath: deletedSessionsPath(ctx.agentDir),
		titles,
		...(days !== undefined ? { days } : {}),
	});
}

/** Return the server-owned service manager required by service commands. */
function serviceManager(ctx: DispatchContext): ServiceManager {
	if (!ctx.services) throw new MicaError("internal", "service manager is unavailable");
	return ctx.services;
}

function pcAccess(ctx: DispatchContext): PcAccessService {
	if (!ctx.pc) throw new MicaError("invalid_state", "PC sessions are not enabled");
	return ctx.pc;
}

/** A message from the user, after which a PC that refused may be asked again. */
function forgivePc(sessionId: string, ctx: DispatchContext): void {
	ctx.pc?.reset(sessionId);
	ctx.projects?.notePrompt(sessionId);
}

/** A command only the Windows desktop app and `mica-runner` may send, as the PC they run on. */
function pcSocket(ctx: DispatchContext): { socket: ClientSocket; device: DeviceIdentity } {
	if (!ctx.socket || !ctx.device || !ctx.pcOrigin)
		throw new MicaError(
			"invalid_state",
			"Only the Windows desktop app or mica-runner can act as a PC",
		);
	return { socket: ctx.socket, device: ctx.device };
}

/** Return the server-owned terminal manager required by terminal commands. */
function terminalManager(ctx: DispatchContext): TerminalManager {
	if (!ctx.terminals) throw new MicaError("invalid_state", "terminals are not enabled");
	return ctx.terminals;
}

/** Return the server-owned browser registry required by browser commands. */
function browserRegistry(ctx: DispatchContext): BrowserTabRegistry {
	if (!ctx.browser) throw new MicaError("invalid_state", "browser is not enabled");
	return ctx.browser;
}

function signInsPath(ctx: DispatchContext): string {
	const path = browserRegistry(ctx).authStatePath;
	if (!path) throw new MicaError("invalid_state", "browser sign-ins are not enabled");
	return path;
}

function trackBrowserTab(socket: ClientSocket, tabId: string, ctx: DispatchContext): void {
	const sockets = ctx.browserSockets;
	if (!sockets) return;
	for (const [owner, tabs] of sockets) {
		if (owner === socket) continue;
		tabs.delete(tabId);
		if (tabs.size === 0) sockets.delete(owner);
	}
	let tabs = sockets.get(socket);
	if (!tabs) {
		tabs = new Set();
		sockets.set(socket, tabs);
	}
	tabs.add(tabId);
}

function untrackBrowserTab(socket: ClientSocket, tabId: string, ctx: DispatchContext): void {
	const tabs = ctx.browserSockets?.get(socket);
	if (!tabs) return;
	tabs.delete(tabId);
	if (tabs.size === 0) ctx.browserSockets?.delete(socket);
}

function untrackBrowserTabEverywhere(tabId: string, ctx: DispatchContext): void {
	for (const [socket, tabs] of ctx.browserSockets ?? []) {
		tabs.delete(tabId);
		if (tabs.size === 0) ctx.browserSockets?.delete(socket);
	}
}

/** Detach all browser views owned by a socket before removing that socket. */
export async function releaseBrowserSocket(
	socket: ClientSocket,
	registry: BrowserTabRegistry | undefined,
	sockets: Map<ClientSocket, Set<string>> | undefined,
): Promise<void> {
	const tabs = sockets?.get(socket);
	sockets?.delete(socket);
	if (!registry || !tabs) return;
	await Promise.allSettled([...tabs].map((tabId) => registry.detach(tabId)));
}

function requireBrowserTab(
	tabId: string,
	ctx: DispatchContext,
	allowOwner = false,
): BrowserTabInfo {
	const registry = browserRegistry(ctx);
	const tab = registry.tabInfo(tabId);
	if (!tab) {
		throw new MicaError("browser_tab_not_found", `no browser tab with id ${tabId}`);
	}
	if (allowOwner && ctx.socket && ctx.browserSockets?.get(ctx.socket)?.has(tabId) === true) {
		return tab;
	}
	requireSessionSubscription(tab.sessionId, ctx, "browser tabs");
	return tab;
}

function requireSessionSubscription(sessionId: string, ctx: DispatchContext, what: string): void {
	if (!ctx.socket || !ctx.hub.isSubscribed(ctx.socket, sessionId)) {
		throw new MicaError(
			"invalid_request",
			`only an authenticated client subscribed to this session can control ${what}`,
		);
	}
}

/** Resolve a terminal to its session and refuse a caller not watching that session. */
function requireTerminal(terminalId: string, ctx: DispatchContext, allowOwner = false): void {
	const manager = terminalManager(ctx);
	const sessionId = manager.sessionOf(terminalId);
	if (!sessionId) {
		throw new MicaError("terminal_not_found", `no terminal with id ${terminalId}`);
	}
	if (allowOwner && ctx.socket && manager.isAttachedTo(terminalId, ctx.socket)) return;
	requireSessionSubscription(sessionId, ctx, "terminals");
}
async function renameSession(
	sessionId: string,
	title: string,
	ctx: DispatchContext,
): Promise<{ title: string }> {
	const result = await withRunner(sessionId, ctx, async (runner) => runner.rename(title));
	if (!result.applied) {
		throw new MicaError("invalid_state", "omp did not apply the new session name");
	}

	const applied = result.title ?? title;
	/*
	 * Tell the supervisor first.
	 *
	 * A session file can lag behind a successful rename. Announcing only the disk summary
	 * would leave the sidebar showing "empty session" even though the rename worked.
	 */
	ctx.supervisor.noteTitle(sessionId, applied);
	await ctx.projects?.noteRename(sessionId, applied);

	// Fall back to the live view, which now carries the title. If neither has it there is
	// nothing to announce — but the rename itself still stands.
	const summary =
		(await ctx.store.find(sessionId)) ??
		ctx.supervisor.liveSessions().find((session) => session.id === sessionId);
	if (summary) ctx.hub.broadcastGlobalEvent({ type: "session.upsert", session: summary });

	return { title: applied };
}

function requireGitHubLogins(ctx: DispatchContext): GitHubLogins {
	if (!ctx.githubLogins) throw new MicaError("invalid_state", "GitHub integration is unavailable.");
	return ctx.githubLogins;
}

function requireProjects(ctx: DispatchContext): Projects {
	if (!ctx.projects) throw new MicaError("invalid_state", "projects are unavailable");
	return ctx.projects;
}

function refuseCoordinator(sessionId: string, ctx: DispatchContext): void {
	if (ctx.projects?.isCoordinator(sessionId))
		throw new MicaError(
			"invalid_state",
			"This conversation runs a project. Delete the project first.",
		);
}

/** An abort can take a minute to fail. The archive itself is done by then, so its answer does not wait. */
const ARCHIVE_WAIT_MS = 5_000;

export async function setSessionArchived(
	sessionId: string,
	archive: boolean,
	ctx: DispatchContext,
): Promise<SessionArchiveResult> {
	await sessionCwd(sessionId, ctx);
	if (archive) {
		const target = (await ctx.store.find(sessionId))?.target;
		if (target) {
			// Its jobs end with the access, and that is no reason to start a turn in what was put away.
			// In a project the access is the project's, and `stopWork` below ends them.
			if (!ctx.projects?.pcSubject(sessionId, target))
				for (const { id, pc, finishedAt } of ctx.services?.list(sessionId) ?? [])
					if (pc && finishedAt === undefined)
						await ctx.github?.watches.cancel(sessionId, id, { endingJob: true });
			ctx.pc?.revoke(sessionId, target);
		}
	}
	const archived = await ctx.preferences.setSessionArchived(sessionId, archive);
	ctx.hub.broadcastGlobalEvent({ type: "session.archive.changed", sessionId, archived });
	ctx.projects?.refresh(sessionId);
	if (archived) {
		const stopped = ctx.projects?.stopWork(sessionId, { by: "user" }) ?? Promise.resolve();
		const cleaned = stopped.finally(() => {
			ctx.projects?.tidyThread(sessionId);
			return ctx.supervisor.cleanupArchivedWorkspace(sessionId);
		});
		await Promise.race([cleaned, Bun.sleep(ARCHIVE_WAIT_MS)]);
	}
	return { sessionId, archived };
}

/**
 * The working directory a session runs in.
 *
 * Settings need it because the project config file is `<cwd>/.omp/config.yml`. Read
 * from a live child when there is one, otherwise from the session summary on disk —
 * opening the settings panel must not spend quota starting an agent.
 */
async function sessionCwd(sessionId: string, ctx: DispatchContext): Promise<string> {
	const live = ctx.supervisor.liveSessions().find((session) => session.id === sessionId);
	if (live) return live.cwd;

	const summary = await ctx.store.find(sessionId);
	if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
	return summary.cwd;
}

/*
 * Hiding only changes the picker view. omp still owns model resolution and fallback
 * chains.
 */

function withHiddenModels(result: ModelCatalogResult, ctx: DispatchContext): ModelCatalogResult {
	return { ...result, hidden: ctx.preferences.hiddenModels() };
}
async function listModels(sessionId: string, ctx: DispatchContext): Promise<ModelCatalogResult> {
	const runner = ctx.supervisor.get(sessionId);
	if (runner) {
		ctx.supervisor.assertCommandAllowed(sessionId, runner);
		ctx.supervisor.touch(sessionId);
		// A failed catalog bootstrap must not hide models the host already knows about.
		await ctx.catalog?.listDetached().catch(() => undefined);
		const models = await runner.listModels();
		const result: ModelCatalogResult = {
			models,
			status: "ready",
			hidden: ctx.preferences.hiddenModels(),
		};
		ctx.models.setResult(sessionId, result);
		return result;
	}

	const cached = ctx.models.getResult(sessionId, "host");
	if (cached) {
		void ctx.catalog?.listDetached({ waitForRefresh: false }).catch(() => undefined);
		return withHiddenModels(cached, ctx);
	}

	if (ctx.catalog) {
		const result = withHiddenModels(await ctx.catalog.list(sessionId), ctx);
		ctx.models.setResult(sessionId, result, "shared");
		return result;
	}

	const models = await withRunner(sessionId, ctx, async (attached) => attached.listModels(), {
		retry: true,
	});
	const result: ModelCatalogResult = {
		models,
		status: "ready",
		hidden: ctx.preferences.hiddenModels(),
	};
	ctx.models.setResult(sessionId, result);
	return result;
}

/**
 * Run something against an attached child, attaching on demand.
 *
 * Commands that act on the agent genuinely need a process, so attaching here is
 * correct — unlike reads, which must not.
 *
 * A child that died quietly is still reported as present until something asks it a
 * question: the liveness probe only runs mid-turn, so an idle death goes unnoticed.
 * The command that finds out therefore used to be the one that failed, and only the
 * next one got a fresh child. It is retried here instead, once, so the session comes
 * back on its own rather than making the user send the same thing twice.
 *
 * Not for everything. A death error cannot tell us whether omp had already taken the
 * work, so anything that would be duplicated by running twice — a prompt, a steer, a
 * follow-up — is left to fail and be re-sent deliberately. `retry` marks the rest,
 * where the worst case of a second attempt is that it does the same thing again.
 */
async function withRunner<T>(
	sessionId: string,
	ctx: DispatchContext,
	fn: (runner: AgentRunner) => Promise<T>,
	options: { retry?: boolean; submit?: boolean } = {},
): Promise<T> {
	if (options.submit) {
		return ctx.supervisor.withSessionOperation(sessionId, () =>
			withRunner(sessionId, ctx, fn, { ...(options.retry ? { retry: true } : {}) }),
		);
	}
	const attach = async (): Promise<AgentRunner> => {
		const runner = ctx.supervisor.get(sessionId) ?? (await ctx.supervisor.attach(sessionId));
		// Anything reaching for the runner counts as use, so the idle sweep cannot
		// collect a session out from under someone who is working in it.
		ctx.supervisor.assertCommandAllowed(sessionId, runner);
		ctx.supervisor.touch(sessionId);
		return runner;
	};

	const runner = await attach();
	try {
		return await fn(runner);
	} catch (error) {
		// Only once, and only when this runner is the reason. A second failure is a
		// real one, and a runner still alive means the command itself was refused.
		if (options.retry !== true || runner.started) throw error;
		return fn(await attach());
	}
}

/** Find the turn a revert names, and the session it belongs to. */
async function revertTargetFor(
	sessionId: string,
	turnId: string,
	ctx: DispatchContext,
): Promise<{ record: TurnUsageRecord; target: RevertTarget } | { error: string }> {
	const records = (await ctx.turnUsage?.read({ sessionId })) ?? [];
	const record = records.find((entry) => entry.turnId === turnId);
	if (record === undefined) return { error: "That turn is not in the record any more." };
	const cwd = ctx.supervisor.get(sessionId)?.cwd ?? (await ctx.store.find(sessionId))?.cwd;
	if (cwd === undefined)
		throw new MicaError("session_not_found", `no session with id ${sessionId}`);
	let restoreCwd = record.cwd;
	if (record.checkpoint) {
		const recordedRoot = await repositoryRoot(record.cwd).catch(() => null);
		const activeRoot =
			cwd === record.cwd ? recordedRoot : await repositoryRoot(cwd).catch(() => null);
		if (recordedRoot === null)
			return { error: "The checkout recorded for this turn is unavailable." };
		if (activeRoot !== recordedRoot)
			return { error: "This turn ran in a different checkout. Switch back to revert it." };
		restoreCwd = recordedRoot;
	}
	/*
	 * The anchor is the turn's own prompt, and navigating to a prompt lands on the
	 * entry before it. So asking for the anchor removes the whole turn, question
	 * included, and hands the question back as the text to edit. That is what revert
	 * means, and what tells it apart from branching.
	 */
	const anchor = record.checkpoint?.anchor;
	return {
		record,
		target: {
			cwd: restoreCwd,
			...(anchor === undefined
				? {}
				: {
						/*
						 * The child is started here rather than required in advance. Reverting
						 * is offered on a session you have only just opened, and asking whether
						 * one happens to be running already made the same turn undoable or not
						 * depending on nothing the person could see.
						 */
						branch: (entryId: string) =>
							withRunner(sessionId, ctx, (runner) => runner.branch(entryId)),
					}),
		},
	};
}

async function previewTurnRevert(
	sessionId: string,
	turnId: string,
	ctx: DispatchContext,
): Promise<RevertPreview> {
	const found = await revertTargetFor(sessionId, turnId, ctx);
	if ("error" in found) {
		return {
			turnId,
			available: false,
			reason: found.error,
			files: [],
			rewindsConversation: false,
		};
	}
	return previewRevert(found.record, found.target);
}

/**
 * Which entry a session is reading from, whether or not a child is running.
 *
 * A child that has been asked to move is the authority. With no child there is still
 * an answer, because a branch or a revert is remembered across restarts, and reading
 * the file without it would put the abandoned turns back on screen.
 */
function sessionLeafFor(
	sessionId: string,
	ctx: DispatchContext,
	runner?: { readonly activeTreeLeafId: string | null | undefined } | null,
): string | null | undefined {
	const live = runner?.activeTreeLeafId;
	/*
	 * `null` is the root, which is an empty conversation, and it is not the same as
	 * `undefined`, which means the newest entry. Flattening the two would read the
	 * whole file back for a session that had been rewound to nothing.
	 */
	if (live !== undefined) return live;
	return ctx.preferences?.sessionLeaf(sessionId);
}

async function applyTurnRevert(
	sessionId: string,
	turnId: string,
	ctx: DispatchContext,
	options: { paths?: string[]; filesOnly?: boolean },
): Promise<RevertResult> {
	return ctx.supervisor.withSessionOperation(sessionId, async () => {
		const found = await revertTargetFor(sessionId, turnId, ctx);
		if ("error" in found) throw new MicaError("invalid_request", found.error);
		const result = await revertTurn(found.record, found.target, options);
		if ("error" in result) throw new MicaError("internal", result.error);
		return result;
	});
}
