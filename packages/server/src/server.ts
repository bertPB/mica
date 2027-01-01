/**
 * The mica server.
 *
 * HTTP for reads, WebSocket for the live stream and commands. Both go through
 * `dispatch`, so the two surfaces cannot disagree about what a command means.
 *
 * Binds loopback by default. Listening on all interfaces is an explicit opt-in
 * because this process can drive a coding agent with filesystem access.
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
	type ClientCommand,
	ClientCommandSchema,
	ClientFrameSchema,
	ClientHandshakeFrameSchema,
	type DeviceIdentity,
	type GlobalEvent,
	MAX_UPLOAD_BYTES,
	MicaError,
	PROTOCOL_VERSION,
	projectMachines,
	type ServerFrame,
	type SessionEvent,
	type SessionState,
	toProtocolError,
} from "@mica/protocol";
import { ModelCatalog, type ModelCatalogFactory } from "./agent/catalog.ts";
import { createMarketplaceSync } from "./agent/marketplace.ts";
import { TinyTitleService } from "./agent/tiny-title.ts";
import { ApprovalBroker } from "./approvals/broker.ts";
import { ArtifactShares } from "./artifacts/shares.ts";
import { ArtifactStore } from "./artifacts/store.ts";
import { AskBroker } from "./asks/broker.ts";
import { DeviceAuthStore } from "./auth/device-store.ts";
import { isPcCommand } from "./auth/pc-only.ts";
import { ProviderLoginManager } from "./auth/provider-login.ts";
import { BrowserTabRegistry } from "./browser/registry.ts";
import {
	type DispatchContext,
	dispatch,
	ModelCache,
	releaseBrowserSocket,
	setSessionArchived,
} from "./dispatch.ts";
import { writeUploadedFile } from "./files/upload.ts";
import { pullRequestLinker } from "./github/auto-link.ts";
import { GitHubClient } from "./github/client.ts";
import { GitHubLogins } from "./github/login.ts";
import type { GitHubIntegration } from "./github/tools.ts";
import { GitHubWatches } from "./github/watches.ts";
import { ClientHub, type ClientSocket, worthCompressing } from "./hub.ts";
import { CommandTracker, type DiagnosticLogger, watchEventLoop } from "./logging.ts";
import { McpConfigStore } from "./mcp/config.ts";
import { McpManagement } from "./mcp/manager.ts";
import { ompAgentDir } from "./omp-dirs.ts";
import { checkOrigin, defaultAllowedOrigins, normalizeAllowedOrigins } from "./origin-guard.ts";
import { PcAccessService } from "./pc/access.ts";
import { PlanCoordinator } from "./plan/coordinator.ts";
import { UiPreferencesStore, uiPreferencesPath } from "./preferences/store.ts";
import { Projects } from "./projects/manager.ts";
import { ProjectStore } from "./projects/store.ts";
import { coordinatorToolsFor } from "./projects/tools.ts";
import { type InstalledRelease, ReleaseWatch } from "./release-watch.ts";
import { ServiceManager } from "./services/manager.ts";
import { ServiceDefinitionStore } from "./services/store.ts";
import type { HostPool } from "./sessions/host-pool.ts";
import { InterruptedWork } from "./sessions/interrupted-work.ts";
import { SessionNotices } from "./sessions/notices.ts";
import { ProjectTrust } from "./sessions/project-trust.ts";
import { SessionStore } from "./sessions/store.ts";
import { SessionSupervisor } from "./sessions/supervisor.ts";
import { readDefaultModel, readModelRoles } from "./settings/model-roles.ts";
import { adoptLegacySettings, SettingsStore } from "./settings/store.ts";
import { lockState } from "./state-lock.ts";
import { TerminalManager } from "./terminal/manager.ts";
import type { TerminalProcessFactory } from "./terminal/pty.ts";
import { AUTH_FRAME_LIMIT, PreviewTunnel, type TunnelSocketData } from "./tunnel.ts";
import { AdmissionCoordinator } from "./usage/admission.ts";
import { admissionConnection } from "./usage/admission-connection.ts";
import { AdmissionStates } from "./usage/admission-states.ts";
import { TurnUsageLedger } from "./usage/ledger.ts";
import { ProviderQuota } from "./usage/quota.ts";
import { QuotaSampler } from "./usage/quota-sampler.ts";
import { QuotaSampleStore } from "./usage/quota-samples.ts";
import { RequestUsageStore } from "./usage/requests.ts";
import { TurnUsageTracker } from "./usage/tracker.ts";
import { pollCommand } from "./watch/command.ts";

export type ServerOptions = {
	/**
	 * The broker questions are asked through.
	 *
	 * Injectable so a test can ask one without a real host. The server builds its own
	 * when nothing is passed, which is every real run.
	 */
	asks?: AskBroker;
	/** Set false to disable server-side terminals. */
	terminalsEnabled?: boolean;
	/** Injectable PTY factory for terminal lifecycle tests. */
	terminalFactory?: TerminalProcessFactory;
	onNotice?: (message: string) => void;
	port?: number;
	/** Defaults to loopback. Pass "0.0.0.0" only deliberately. */
	hostname?: string;
	/** Root holding one directory per project, each with host-managed session files. */
	sessionsRoot?: string;
	/**
	 * Further session roots to list.
	 *
	 * The agent host only writes to `sessionsRoot`; an explicit delete may remove a
	 * listed session from any root configured here. Left unset, nothing extra is
	 * listed. Pass a path to read a session directory that was never imported.
	 */
	extraRoots?: readonly string[];
	/**
	 * Base Pi's agent directory, shared by all project hosts.
	 *
	 * Defaults to `~/.pi/agent`. Holds the agent's credentials, conversations and
	 * skills; this server's own state lives in `serverStateDir`.
	 */
	agentDir?: string;
	marketplaceSyncDisabled?: boolean;
	marketplaceSweepEnabled?: boolean;
	/**
	 * Where this server keeps its own state.
	 *
	 * Preferences, the session scan cache, the device database, the usage ledger,
	 * quota samples, browser profiles and saved service definitions. Separate from
	 * `agentDir`, which is the agent's, so neither writes into the other's tree.
	 * Defaults to `~/.mica/server`.
	 */
	serverStateDir?: string;
	runDir?: string;
	hostCommand?: string[];
	maxHosts?: number;
	maxSessionsPerHost?: number;
	/** Injectable detached catalog runtime factory, primarily for usage-path tests. */
	catalogFactory?: ModelCatalogFactory;
	model?: string;
	/** Start the local title model in a shared background worker. */
	tinyTitlesEnabled?: boolean;
	/** Drop a session after this long with nothing happening. 0 disables it. */
	idleTimeoutMs?: number;
	/** How long a session outlives its last viewer. 0 disables the grace release. */
	viewerGraceMs?: number;
	/** Overrides the approval timeout. Tests use a short one. */
	approvalTimeoutMs?: number;
	/**
	 * Extra origins allowed to open the control channel.
	 *
	 * The server's own origin is always allowed. Add the dev server's here, and any
	 * tunnel or alternate hostname the UI is reached through — a browser treats each as
	 * a different origin and an unlisted one cannot connect.
	 */
	allowedOrigins?: string[];
	/** Required persistent device-authentication database path. */
	authDbPath: string;
	/**
	 * Optional callback for serving a UI asset from the same origin.
	 *
	 * The API-only server leaves this undefined; the combined launcher supplies the
	 * callback without making the server depend on the UI package.
	 */
	serveUiAsset?: (pathname: string) => Promise<Response | undefined>;
	log?: (message: string) => void;
	/** Optional structured diagnostics for a real server run. */
	diagnostics?: DiagnosticLogger;
	/** Reuse a host pool supplied by a caller, primarily focused tests. */
	hostPool?: HostPool;
	githubClient?: GitHubIntegration["client"];
	/** Only for a server that was installed from the package of a release. */
	release?: InstalledRelease;
};

export type MicaServer = {
	port: number;
	hostname: string;
	url: string;
	stop: () => Promise<void>;
};

type SocketData = {
	socket: ClientSocket;
	connectionId: string;
	authState: "pending" | "authenticated" | "pairing";
	device?: DeviceIdentity;
	pcOrigin?: boolean;
	/** Did something here that only a client does, so it cannot be a runner. */
	actedAsClient?: boolean;
	authTimer?: ReturnType<typeof setTimeout>;
};

type SocketControl = {
	close: () => void;
	terminate?: () => void;
};

/** Keep session view commands in receive order for one socket. */
export class SocketCommandQueue {
	#queues = new Map<ClientSocket, Promise<void>>();

	run<T>(socket: ClientSocket, command: () => Promise<T>): Promise<T> {
		const previous = this.#queues.get(socket) ?? Promise.resolve();
		const next = previous.then(command, command);
		this.#queues.set(
			socket,
			next.then(
				() => undefined,
				() => undefined,
			),
		);
		return next;
	}

	clear(socket: ClientSocket): void {
		this.#queues.delete(socket);
	}
}

/** Persistent authentication database path inside this server's state directory. */
export function deviceAuthDbPath(serverStateDir: string): string {
	return join(serverStateDir, "mica", "auth.sqlite");
}

const JSON_HEADERS = { "content-type": "application/json" } as const;

function responseHeaders(extraHeaders?: HeadersInit): Headers {
	const headers = new Headers(JSON_HEADERS);
	if (extraHeaders) {
		for (const [name, value] of new Headers(extraHeaders)) headers.set(name, value);
	}
	return headers;
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
	return new Response(JSON.stringify(data), { status, headers: responseHeaders(extraHeaders) });
}

/** Map a coded error onto a status. Reads must never 200 with an empty body. */
function errorResponse(error: unknown, extraHeaders?: HeadersInit): Response {
	const protocolError = toProtocolError(error);
	const status = (() => {
		switch (protocolError.code) {
			case "unauthorized":
				return 401;
			case "session_not_found":
				return 404;
			case "invalid_request":
			case "stale_cursor":
				return 400;
			case "session_not_attached":
			case "invalid_state":
			case "confirmation_required":
				return 409;
			case "session_busy":
				return 503;
			case "capacity_exhausted":
				return 429;
			case "protocol_mismatch":
				return 426;
			default:
				return 500;
		}
	})();
	return jsonResponse({ error: protocolError }, status, extraHeaders);
}

function uploadCorsHeaders(
	request: Request,
	allowedOrigins: ReadonlySet<string>,
): HeadersInit | undefined {
	const origin = request.headers.get("origin");
	if (origin === null) return {};
	const verdict = checkOrigin(request.headers, { allowed: allowedOrigins });
	if (verdict.ok === false) return undefined;
	return {
		"access-control-allow-origin": origin,
		"access-control-allow-headers": "authorization, content-type",
		"access-control-allow-methods": "POST, OPTIONS",
		"access-control-max-age": "600",
		vary: "Origin",
	};
}

function uploadContentLength(request: Request): number | undefined {
	const raw = request.headers.get("content-length");
	if (raw === null) return undefined;
	if (!/^\d+$/u.test(raw)) {
		throw new MicaError("invalid_request", "upload content length is invalid");
	}
	const length = Number(raw);
	if (!Number.isSafeInteger(length) || length > MAX_UPLOAD_BYTES) {
		throw new MicaError(
			"invalid_request",
			`file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB`,
		);
	}
	return length;
}

async function readUploadBody(request: Request): Promise<Uint8Array> {
	const reader = request.body?.getReader();
	if (!reader) return new Uint8Array();

	const chunks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			const result = await reader.read();
			if (result.done) break;
			length += result.value.byteLength;
			if (length > MAX_UPLOAD_BYTES) {
				await reader.cancel().catch(() => undefined);
				throw new MicaError(
					"invalid_request",
					`file is larger than ${MAX_UPLOAD_BYTES / (1024 * 1024)} MiB`,
				);
			}
			chunks.push(result.value);
		}
	} finally {
		reader.releaseLock();
	}

	const data = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		data.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return data;
}
const IMPORTANT_SESSION_EVENTS: Partial<Record<SessionEvent["type"], true>> = {
	"agent.start": true,
	"agent.end": true,
	"turn.start": true,
	"turn.end": true,
	"turn.recorded": true,
	"session.error": true,
	"transcript.reset": true,
	"approval.requested": true,
	"approval.resolved": true,
	"ask.requested": true,
	"ask.settled": true,
	"plan.approval.requested": true,
	"plan.approval.settled": true,
	"retry.start": true,
	"retry.end": true,
};

function sessionEventLogLevel(event: SessionEvent): "error" | "info" | "debug" {
	if (event.type === "session.error") return "error";
	return IMPORTANT_SESSION_EVENTS[event.type] === true ? "info" : "debug";
}

/**
 * Keep event logs useful without copying message text, tool arguments, or tool output.
 */
function sessionEventFields(event: SessionEvent): Record<string, unknown> {
	const record = event as unknown as Record<string, unknown>;
	const fields: Record<string, unknown> = { eventType: event.type };
	const message = record.message;
	if (message && typeof message === "object") {
		const value = message as Record<string, unknown>;
		if (typeof value.id === "string") fields.messageId = value.id;
		if (typeof value.index === "number") fields.messageIndex = value.index;
		if (typeof value.role === "string") fields.role = value.role;
	}
	for (const key of ["messageId", "toolCallId", "toolName", "channel", "contentIndex"]) {
		const value = record[key];
		if (typeof value === "string" || typeof value === "number") fields[key] = value;
	}
	for (const key of ["ask", "settlement", "approval", "result"]) {
		const nested = record[key];
		if (!nested || typeof nested !== "object") continue;
		const value = nested as Record<string, unknown>;
		for (const nestedKey of ["askId", "approvalId", "outcome", "decision"]) {
			if (typeof value[nestedKey] === "string") fields[nestedKey] = value[nestedKey];
		}
		if (Array.isArray(value.questions)) fields.questionCount = value.questions.length;
		if (typeof value.executionDispatched === "boolean")
			fields.executionDispatched = value.executionDispatched;
	}
	for (const key of [
		"attempt",
		"maxAttempts",
		"delayMs",
		"outputBytes",
		"expiresAt",
		"isError",
		"truncated",
		"enabled",
		"remembered",
		"allowed",
	]) {
		const value = record[key];
		if (typeof value === "boolean" || typeof value === "number") fields[key] = value;
	}
	const error = record.error;
	if (error && typeof error === "object") {
		const value = error as Record<string, unknown>;
		if (typeof value.code === "string") fields.errorCode = value.code;
		if (typeof value.retryable === "boolean") fields.retryable = value.retryable;
		if (typeof value.message === "string") fields.errorMessage = value.message;
	}
	const state = record.state;
	if (state && typeof state === "object") {
		const value = state as Record<string, unknown>;
		for (const key of ["isStreaming", "isCompacting", "messageCount", "queuedMessageCount"]) {
			if (typeof value[key] === "boolean" || typeof value[key] === "number")
				fields[key] = value[key];
		}
	}
	if (typeof record.status === "string") fields.status = record.status;
	if (typeof record.reason === "string") fields.reason = record.reason;
	if (typeof record.approvalId === "string") fields.approvalId = record.approvalId;
	if (typeof record.subagentId === "string") fields.subagentId = record.subagentId;
	if (typeof record.runId === "string") fields.runId = record.runId;
	if (Array.isArray(record.changes)) fields.changeCount = record.changes.length;
	if (Array.isArray(record.cleared)) fields.clearedCount = record.cleared.length;
	if (Array.isArray(record.commands)) fields.commandCount = record.commands.length;
	return fields;
}

function globalEventFields(event: GlobalEvent): Record<string, unknown> {
	const record = event as unknown as Record<string, unknown>;
	const fields: Record<string, unknown> = { eventType: event.type };
	for (const key of ["sessionId", "planningSessionId", "executionSessionId", "approvalId"]) {
		if (typeof record[key] === "string") fields[key] = record[key];
	}
	if (typeof record.attachment === "string") fields.attachment = record.attachment;
	if (typeof record.streaming === "boolean") fields.streaming = record.streaming;
	if (Array.isArray(record.sessionIds)) fields.sessionCount = record.sessionIds.length;
	return fields;
}

function sessionIdForCommand(command: ClientCommand): string | undefined {
	const value = (command as unknown as { sessionId?: unknown }).sessionId;
	return typeof value === "string" ? value : undefined;
}

/** Summarize a reply without logging transcript content or command results. */
function responseSummary(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object") return { responseType: typeof value };
	const record = value as Record<string, unknown>;
	const summary: Record<string, unknown> = {};
	for (const key of ["subscribed", "unsubscribed", "resetRequired", "hasOlder"]) {
		if (typeof record[key] === "boolean") summary[key] = record[key];
	}
	for (const key of [
		"revision",
		"sequence",
		"replayFromSequence",
		"totalMessages",
		"messageCount",
	]) {
		if (typeof record[key] === "string" || typeof record[key] === "number")
			summary[key] = record[key];
	}
	for (const [key, summaryKey] of [
		["sessions", "sessionCount"],
		["messages", "messageCount"],
		["streamingSessionIds", "streamingCount"],
	] as const) {
		if (Array.isArray(record[key])) summary[summaryKey] = record[key].length;
	}
	return summary;
}

/**
 * Parse a non-negative integer query parameter, or throw a coded error.
 *
 * Deliberately stricter than `parseInt`, which truncates: `parseInt("1.5")` is 1 and
 * `parseInt("1abc")` is 1, so both would be silently accepted. For a paging cursor
 * that matters — a quietly-coerced `before` would return the newest window while the
 * client believed it was walking backwards, looping on the same messages forever.
 */
function parseNonNegativeInt(raw: string | null, name: string): number | undefined {
	if (raw === null) return undefined;
	if (!/^\d+$/.test(raw)) {
		throw new MicaError("invalid_request", `${name} must be a non-negative integer`);
	}
	const value = Number(raw);
	if (!Number.isSafeInteger(value)) {
		throw new MicaError("invalid_request", `${name} is out of range`);
	}
	return value;
}

export async function createMicaServer(options: ServerOptions): Promise<MicaServer> {
	const log = options.log ?? ((message: string) => console.error(message));
	const diagnostics = options.diagnostics;
	const commandTracker = new CommandTracker();
	const agentDir = options.agentDir ?? join(homedir(), ".pi", "agent");
	const serverStateDir = options.serverStateDir ?? join(homedir(), ".mica", "server");
	const sessionsRoot = options.sessionsRoot ?? join(agentDir, "sessions");
	/*
	 * Two directories, and they no longer overlap. The agent owns `agentDir`: hosts,
	 * credentials, conversations. This server owns `serverStateDir`: preferences,
	 * settings, usage, the device database, browser profiles, the scan cache.
	 */
	const unlockState = lockState(serverStateDir);
	// Opening the auth database is part of startup: failures must prevent listening.
	const auth = new DeviceAuthStore(options.authDbPath);
	const preferences = new UiPreferencesStore(uiPreferencesPath(serverStateDir));

	/*
	 * Conversations from before the move are listed, and never written.
	 *
	 * `sessionsRoot` is base Pi's, which is where the host writes. omp's sessions
	 * live under its own directory, and on this machine that is over two thousand
	 * files against a few hundred imported into Pi's store. A store pointed only at
	 * Pi's root would show none of the rest while every file still sat on disk,
	 * which reads as data loss and cannot be told apart from it without going to
	 * look. An imported copy is preferred over its original, so nothing is listed
	 * twice.
	 *
	 * A caller that sets `sessionsRoot` explicitly, which every test and the dev
	 * server do, gets no extra root. Otherwise this would reach into a real
	 * person's history from a scratch run.
	 */
	const extraRoots =
		options.extraRoots ??
		(options.sessionsRoot === undefined ? [join(ompAgentDir(), "sessions")] : []);
	const store = new SessionStore({
		sessionsRoot,
		extraRoots,
		/*
		 * Beside the rest of this server's own state, not in the session store,
		 * because it describes what we have read rather than what a conversation
		 * holds. Deleting it costs one slow listing and nothing else.
		 */
		scanCachePath: join(serverStateDir, "mica", "session-scans.json"),
		searchIndexPath: join(serverStateDir, "mica", "transcript-search.sqlite"),
		readInWorker: true,
		agentDir,
		onWorkerWarn: (message, detail) => diagnostics?.warn(message, detail),
	});
	const hub = new ClientHub();
	/*
	 * One place decides what is worth telling a person about.
	 *
	 * Every session event that reaches a client goes out through `emitSessionEvent`,
	 * so watching that one function covers the runner, the approval broker, the plan
	 * coordinator, and session-scoped event producers without touching any of them.
	 */
	const notices = new SessionNotices({
		announce: (event) => {
			if (
				event.type === "session.notice" &&
				(event.kind === "turn.finished" || event.kind === "turn.failed")
			) {
				const result = event.kind === "turn.failed" ? "failed" : "finished";
				return preferences.setUnseenSessionResult(event.sessionId, result).then(
					() => hub.broadcastGlobalEvent(event),
					(error) => {
						log(`could not save the unseen result for ${event.sessionId}: ${String(error)}`);
						hub.broadcastGlobalEvent(event);
					},
				);
			}
			hub.broadcastGlobalEvent(event);
		},
	});
	const admissionStates = new AdmissionStates((sessionId, entries) =>
		emitSessionEvent(sessionId, { type: "admission.state", entries, limits: admissionLimits }),
	);
	let admissionLimits: NonNullable<SessionState["admissionLimits"]> = { maxConcurrentRequests: 4 };
	const admissionState = (sessionId: string) => ({
		admission: admissionStates.get(sessionId),
		admissionLimits,
	});
	const linkOpenedPullRequest = pullRequestLinker((sessionId, ref) =>
		github.setLink(sessionId, ref, true),
	);
	const emitSessionEvent = (sessionId: string, event: SessionEvent): void => {
		if (event.type === "state")
			event = { ...event, state: { ...event.state, ...admissionState(sessionId) } };
		diagnostics?.log(sessionEventLogLevel(event), "session.event", {
			sessionId,
			...sessionEventFields(event),
		});
		if (event.type === "session.error" && event.error.code === "agent_unavailable") {
			// A dead host must settle requests that can no longer receive a reply.
			approvals.denyAllFor(sessionId, "denied: the agent host went away");
			asks.cancelAllFor(sessionId, "the agent host went away");
		}
		if (event.type === "transcript.reset") hub.resetSession(sessionId);
		hub.broadcastSessionEvent(sessionId, event);
		linkOpenedPullRequest(sessionId, event);
		projects.observe(sessionId, event);
		// Last, so a client watching this session has the real event before the notice.
		notices.observe(sessionId, event);
	};
	const terminals =
		options.terminalsEnabled === false
			? undefined
			: new TerminalManager({
					hub,
					...(options.terminalFactory ? { spawn: options.terminalFactory } : {}),
				});
	const services = new ServiceManager({
		stateDir: serverStateDir,
		onJobFinished: (id) => githubWatches.pollJobSoon(id),
		onPcJobLost: (deviceId, id, until) => pc.abandon(deviceId, id, until),
		noticeOwner: (sessionId, text) => supervisor.noticeOwner(sessionId, text),
		terminal: terminals,
		definitions: new ServiceDefinitionStore(serverStateDir, async () =>
			(await store.list({ requireComplete: true })).sessions.map(({ cwd }) => cwd),
		),
		getSessionCwd: async (sessionId) => {
			const summary = await store.find(sessionId);
			if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
			// Saved commands run on this server, which is not where that session works.
			if (summary.target)
				throw new MicaError("invalid_request", "This session works on a PC, not on the server");
			return summary.cwd;
		},
		onUpdate: (service) => {
			diagnostics?.debug("service.updated", {
				serviceId: service.id,
				sessionId: service.sessionId,
				status: service.status,
				portCount: service.ports.length,
			});
			hub.broadcastGlobalEvent({ type: "service.updated", service });
		},
	});
	/*
	 * The global settings file is the agent's, in `agentDir`, because the agent is
	 * who reads it: a default model or a compaction setting written anywhere else
	 * reaches nobody. Until now the store was pointed at the server's own directory,
	 * so the panel's global scope edited a file no host ever opened. Whatever it
	 * wrote there is folded into the agent's file once, keys the agent's file
	 * already has left as they are, and the old file kept beside it under a new name.
	 */
	await adoptLegacySettings(join(serverStateDir, "settings.json"), join(agentDir, "settings.json"))
		.then((adopted) => {
			if (adopted !== null) diagnostics?.info("settings.legacy_adopted", { keys: adopted });
		})
		.catch((error: unknown) => {
			diagnostics?.warn("settings.legacy_adopt_failed", {
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		});
	const projectTrust = new ProjectTrust({
		agentDir,
		adoptedPath: join(serverStateDir, "mica", "repositories-adopted"),
		inUse: async (before) => {
			const { sessions, skippedProjects } = await store.list({ requireComplete: true });
			return {
				complete: skippedProjects === 0,
				folders: [
					...sessions
						.filter(({ target, createdAt }) => target === undefined && createdAt < before)
						.flatMap(({ cwd, repoRoot }) => (repoRoot ? [cwd, repoRoot] : [cwd])),
					...projectStore
						.list()
						.filter(({ createdAt }) => createdAt < before)
						.flatMap((project) => ("repositories" in project ? project.repositories : []))
						.filter((folder) => typeof folder === "string"),
				],
			};
		},
		warn: (message, error) => log(`${message}: ${String(error)}`),
	});
	const settings = new SettingsStore({
		agentDir,
		projectTrusted: (cwd) => projectTrust.trusted(cwd),
	});
	admissionLimits = await settings.admission();
	const tinyTitles = options.tinyTitlesEnabled
		? new TinyTitleService({
				cacheDir: join(serverStateDir, "cache", "tiny-title"),
				diagnostics,
			})
		: undefined;
	const generateTitle = tinyTitles ? (message: string) => tinyTitles.generate(message) : undefined;
	const browser = new BrowserTabRegistry({
		profileRoot: join(serverStateDir, "browser"),
		authStatePath: join(serverStateDir, "browser-auth.json"),
		headless: true,
		log,
	});

	const approvals = new ApprovalBroker({
		onSessionEvent: emitSessionEvent,
		readGate: (sessionId) => preferences.approvalGate(sessionId),
		// With the gate on and nobody watching, a request is denied immediately rather
		// than waiting out the timeout for an answer that cannot come.
		hasWatchers: (sessionId) => hub.subscriberCount(sessionId) > 0,
		...(options.approvalTimeoutMs !== undefined ? { timeoutMs: options.approvalTimeoutMs } : {}),
	});

	/**
	 * Plan mode.
	 *
	 * Owned here rather than by the child: the released omp has no plan mode at all, so
	 * a plan is proposed through a host tool that runs in this process and answered from
	 * the same socket the approval gate already uses.
	 */
	/*
	 * Questions the agent is waiting on.
	 *
	 * Tool approvals alone fail closed with no watcher. Questions are announced immediately,
	 * raising their notice and staying replayable to later subscribers until answered or stopped.
	 */
	const asks =
		options.asks ??
		new AskBroker({
			onSessionEvent: emitSessionEvent,
		});

	const plan = new PlanCoordinator({ onSessionEvent: emitSessionEvent });

	/*
	 * Populated with configured origins now and the server's own once its port is
	 * known — which is only after `Bun.serve` returns, and matters when the port is 0.
	 * Checked per request, so filling it in afterwards is in time.
	 */
	const allowedOrigins = normalizeAllowedOrigins(options.allowedOrigins ?? []);

	/*
	 * Per-turn usage records.
	 *
	 * Tokens and cost only. Provider quota came from omp's own readout and base Pi
	 * has no equivalent, so the quota path went with it rather than being kept as
	 * a field nothing writes.
	 */
	const turnUsage = new TurnUsageLedger({ agentDir: serverStateDir });
	const requestUsage = new RequestUsageStore({ agentDir: serverStateDir });
	const admission = new AdmissionCoordinator(requestUsage, await settings.admission());
	const turns = new TurnUsageTracker({
		ledger: turnUsage,
		requests: requestUsage,
		log,
		/*
		 * Said once the record is readable, not when the turn ended. The two are a
		 * moment apart, and anything reading records on the turn ending reads nothing.
		 */
		onRecorded: (sessionId) => {
			emitSessionEvent(sessionId, { type: "turn.recorded" });
			/*
			 * Said here rather than on `agent.end`, because a reading is only worth taking
			 * once the turn's own tokens are on disk and can be joined to it.
			 */
			quotaSampler.noteTurnEnded();
			void quotaSampler.sampleIfDue();
		},
	});
	const projectStore = new ProjectStore(join(serverStateDir, "mica", "projects"));
	await projectStore.load();
	const artifacts = new ArtifactStore(async (owner, sessionPath) =>
		projectStore.has(owner) ? projectStore.dir(owner) : store.sessionLocalDir(owner, sessionPath),
	);
	const artifactShares = new ArtifactShares(
		join(
			serverStateDir,
			...(basename(serverStateDir) === "mica" ? [] : ["mica"]),
			"artifact-shares",
		),
		artifacts,
	);
	const interruptedWork = new InterruptedWork(
		join(serverStateDir, "mica", "interrupted-work.json"),
	);
	await interruptedWork.load().catch(() => log("could not load interrupted work"));
	const githubClient = options.githubClient ?? new GitHubClient();
	const githubWatches = new GitHubWatches({
		path: join(serverStateDir, "mica", "github-watches.json"),
		poll: (target) => {
			if (target.kind === "job") return services.pollJob(target.serviceId);
			return target.kind === "command" ? pollCommand(target) : githubClient.poll(target);
		},
		deliver: (sessionId, watch, probe) => supervisor.deliverGitHubWatch(sessionId, watch, probe),
		changed: (sessionId) => {
			projects.refresh(sessionId);
			void githubWatches
				.list(sessionId)
				.then((watches) => {
					hub.broadcastGlobalEvent({ type: "github.session.changed", sessionId, watches });
				})
				.catch(() => log("could not publish GitHub watch state"));
		},
	});
	const githubLogins = new GitHubLogins((login) =>
		hub.broadcastGlobalEvent({ type: "github.login.changed", login }),
	);
	const releaseWatch =
		options.release &&
		new ReleaseWatch(options.release, (update) =>
			hub.broadcastGlobalEvent({ type: "server.update.changed", update }),
		);
	void releaseWatch?.check();
	const github: GitHubIntegration = {
		client: githubClient,
		watches: githubWatches,
		setLink: (sessionId, ref, linked) =>
			supervisor.withSessionOperation(sessionId, async () => {
				const live = supervisor.liveSessions().find((entry) => entry.id === sessionId);
				const links = await store.setGitHubLink(sessionId, ref, linked, live);
				hub.broadcastGlobalEvent({ type: "github.session.changed", sessionId, links });
				return links;
			}),
	};
	const pc = new PcAccessService(
		(event) => {
			hub.broadcastGlobalEvent(event);
			if (event.type === "pc.hosts.changed") projects.pcsChanged(event.hosts);
			else projects.pcAccessChanged(event.sessionId, event.access);
		},
		() => supervisor.screenOffered(),
	);
	const projects = new Projects({
		store: projectStore,
		sessions: store,
		artifacts,
		artifactShares,
		supervisor: () => supervisor,
		watches: githubWatches,
		stopJob: (serviceId, actor) => services.stop(serviceId, actor),
		runsOnPc: (serviceId) => services.get(serviceId)?.pc !== undefined,
		pc,
		waitingFor: (sessionId) => {
			const question = asks.pendingFor(sessionId)[0]?.questions[0];
			if (question) return question.question;
			const approval = approvals.pendingFor(sessionId)[0];
			if (approval) return `Approve ${approval.toolName}`;
			const draft = plan.getPendingApproval(sessionId);
			return draft && `Review the plan: ${draft.title}`;
		},
		sessionLeaf: (sessionId) => preferences.sessionLeaf(sessionId),
		archivedSessionIds: () => preferences.archivedSessionIds(),
		archiveSession: (sessionId) => setSessionArchived(sessionId, true, baseContext),
		publish: (event) => hub.broadcastGlobalEvent(event),
		warn: (message, error) => log(`${message}: ${String(error)}`),
	});
	const supervisor: SessionSupervisor = new SessionSupervisor({
		interruptedWork,
		store,
		pc,
		projects: {
			contextFor: (sessionId) => projects.contextFor(sessionId),
			artifactOwner: (sessionId) => projects.artifactOwner(sessionId),
			pcSubject: (sessionId, target) => projects.pcSubject(sessionId, target),
			restorePcWorktree: (target, run) => projects.restorePcWorktree(target, run),
			machines: (projectId, home) => projectMachines(projects.pcFolders(projectId), home),
			machine: (sessionId, home, name) => projects.machine(sessionId, home, name),
			otherPcSubject: (sessionId, target) => projects.otherPcSubject(sessionId, target),
			workFolder: (sessionId, target, run) => projects.workFolder(sessionId, target, run),
			coordinatorTools: (projectId, registering) =>
				coordinatorToolsFor(projects, projectId, pc, registering),
		},
		artifacts,
		artifactShares,
		hostPoolOptions: {
			admissionConnection: () =>
				admissionConnection(
					admission,
					requestUsage,
					async () => (admissionLimits = await settings.admission()),
					(sessionId, change) => admissionStates.update(sessionId, change),
				),
		},
		agentDir,
		projectTrust,
		browser,
		// The same root the read-only store scans, so the host writes exactly where
		// the server looks. Under omp these were two unrelated options and a caller
		// had to keep them in step by hand.
		sessionsRoot,
		...(options.runDir !== undefined ? { runDir: options.runDir } : {}),
		...(options.hostCommand !== undefined ? { hostCommand: options.hostCommand } : {}),
		...(options.maxHosts !== undefined ? { maxHosts: options.maxHosts } : {}),
		...(options.maxSessionsPerHost !== undefined
			? { maxSessionsPerHost: options.maxSessionsPerHost }
			: {}),
		...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
		...(options.viewerGraceMs !== undefined ? { viewerGraceMs: options.viewerGraceMs } : {}),
		...(options.model !== undefined ? { model: options.model } : {}),
		...(generateTitle ? { generateTitle } : {}),
		...(options.hostPool !== undefined ? { hostPool: options.hostPool } : {}),
		plan,
		asks,
		approvals,
		services,
		github,
		turns,
		preferences,
		archivedSessionIds: () => preferences.archivedSessionIds(),
		/*
		 * A default is stored as a provider and a model id in separate fields, so
		 * nothing has to decide whether a trailing `:max` is an effort or part of a
		 * model's name. The catalog is no longer consulted to make that guess.
		 */
		getConfiguredDefaultModel: async (cwd) => readDefaultModel(settings, cwd),
		// The same roles `listModelRoles` answers with, so an approval can only hand
		// execution to a role the client actually offered.
		getModelRoles: (cwd) => readModelRoles(settings, cwd),
		log,
		diagnostics,
		onSessionEvent: emitSessionEvent,
		onGlobalEvent: (event) => {
			diagnostics?.log(
				event.type === "session.attachment" ||
					event.type === "session.upsert" ||
					event.type === "session.removed"
					? "info"
					: "debug",
				"global.event",
				globalEventFields(event),
			);
			hub.broadcastGlobalEvent(event);
			// Announced last on the delete path, once the files are actually gone, so
			// this is the point at which nothing can ask for the session again.
			if (event.type === "session.removed") {
				hub.dropSession(event.sessionId);
				// A session that has gone leaves nothing to remember about its last turn.
				notices.forget(event.sessionId);
				void githubWatches
					.removeSession(event.sessionId)
					.catch(() => log("could not remove GitHub watches for deleted session"));
				void projects
					.forgetSession(event.sessionId)
					.catch(() => log("could not remove a deleted thread from its project"));
			}
		},
		onPlanExecutionHandoff: (planningSessionId, executionSessionId) => {
			hub.transferSubscriptions(planningSessionId, executionSessionId);
			terminals?.rekeySession(planningSessionId, executionSessionId);
			services.rekeySession(planningSessionId, executionSessionId);
			void githubWatches
				.rekeySession(planningSessionId, executionSessionId)
				.catch(() => log("could not move watches to the session that runs the plan"));
			projects.rekeySession(planningSessionId, executionSessionId);
		},
	});

	/*
	 * One catalog for the server, cached per session only so a session can be handed
	 * its own hidden-model view of it. omp filtered its catalog per project; base Pi
	 * reads one `auth.json` and one `models.json`, so the list itself is the same
	 * everywhere and a project only decides which model is picked by default.
	 */
	const models = new ModelCache();
	const catalog = new ModelCatalog({
		...(options.catalogFactory ? { factory: options.catalogFactory } : {}),
		// Base Pi's directory, not omp's. The credential the catalog must see is the
		// one the host runs turns with, and that lives in base Pi's `auth.json`.
		// Reading omp's directory here is what made the picker disagree with the
		// agent: the host offered openai-codex and the picker did not.
		agentDir,
		onUpdate: (sessionIds, result) => {
			for (const sessionId of sessionIds) models.setResult(sessionId, result, "shared");
			/*
			 * Sent even when no session was listening. The new-session surface has no
			 * session id to be named by, and it is the one holding a snapshot taken
			 * before this refresh finished.
			 */
			hub.broadcastGlobalEvent({ type: "models.updated", sessionIds });
		},
	});

	const mcpManagement = new McpManagement(agentDir);
	const providerLogin = new ProviderLoginManager({
		// Base Pi's directory, because a login must write the `auth.json` the host
		// reads. Pointed at omp's directory it would report a working provider as
		// unconfigured, and a successful login would change nothing the agent sees.
		agentDir,
		log,
		// The catalog's runtime keeps its own snapshot of which providers have a credential,
		// so a key stored or removed through this separate runtime stays unseen until it is rebuilt.
		onCredentialsChanged: () => {
			const sessionIds = new Set([
				...models.sessionIds(),
				...supervisor.liveSessions().map((session) => session.id),
			]);
			models.clear();
			catalog.invalidate();
			hub.broadcastGlobalEvent({ type: "models.updated", sessionIds: [...sessionIds] });
		},
	});
	const quota = new ProviderQuota({
		// Base Pi's directory: the quota belongs to the credential the host runs turns
		// with, and base Pi refreshes that credential when this asks for its bearer.
		agentDir,
		onWarn: (message, detail) => diagnostics?.warn(message, detail),
		onReports: (reports) => admission.updateQuota(reports),
	});
	/*
	 * A series of quota readings, kept beside the turn ledger so tokens can be put
	 * against them. The provider only answers for this moment, so a history has to be
	 * built by asking repeatedly, and only when a turn has finished since the last ask.
	 */
	const quotaSamples = new QuotaSampleStore({ agentDir: serverStateDir });
	const quotaSampler = new QuotaSampler({
		quota,
		store: quotaSamples,
		...(diagnostics ? { diagnostics } : {}),
	});
	/*
	 * Reads a session's own transcript when no agent is attached to it.
	 *
	 * Base Pi separates services from sessions, so one set of services per directory
	 * serves every read, and each read builds a session with no tools and throws it
	 * away. Reading a figure no longer costs a child process, and it runs in the
	 * transcript worker so a long file does not hold the loop.
	 */
	const readOnlySessions = { readStats: (path: string, cwd: string) => store.readStats(path, cwd) };
	const browserSockets = new Map<ClientSocket, Set<string>>();
	const baseContext = {
		store,
		projects,
		pc,
		artifacts,
		artifactShares,
		supervisor,
		hub,
		approvals,
		plan,
		asks,
		services,
		github,
		githubLogins,
		releaseWatch,
		terminals,
		browser,
		browserSockets,
		settings,
		mcpConfig: new McpConfigStore({ agentDir }),
		mcpManagement,
		// Base Pi's directory, distinct from the omp one the settings store reads.
		agentDir,
		marketplaceSync: options.marketplaceSyncDisabled
			? undefined
			: createMarketplaceSync(agentDir, (cwd) => projectTrust.trusted(cwd)),
		models,
		catalog,
		turnUsage,
		admissionState,
		requestUsage,
		quota,
		quotaSamples,
		readOnlySessions,
		preferences,
		auth,
		providerLogin,
		log,
		diagnostics,
	};

	const httpRead = async (command: unknown): Promise<Response> => {
		const requestId = crypto.randomUUID();
		const startedAt = performance.now();
		const parsed = ClientCommandSchema.safeParse(command);
		if (!parsed.success) {
			diagnostics?.warn("http.command.invalid", {
				requestId,
				durationMs: Math.round(performance.now() - startedAt),
			});
			return errorResponse(new MicaError("invalid_request", parsed.error.message));
		}
		const sessionId = sessionIdForCommand(parsed.data);
		const fields = {
			requestId,
			command: parsed.data.command,
			...(sessionId ? { sessionId } : {}),
		};
		const trackedCommand = commandTracker.start(parsed.data.command, sessionId);
		diagnostics?.debug("http.command.start", fields);
		try {
			const response = jsonResponse(await dispatch(parsed.data, { ...baseContext, requestId }));
			diagnostics?.debug("http.command.finish", {
				...fields,
				status: response.status,
				durationMs: Math.round(performance.now() - startedAt),
			});
			return response;
		} catch (error) {
			const protocolError = toProtocolError(error);
			diagnostics?.warn("http.command.error", {
				...fields,
				errorCode: protocolError.code,
				errorMessage: protocolError.message,
				durationMs: Math.round(performance.now() - startedAt),
			});
			return errorResponse(error);
		} finally {
			commandTracker.finish(trackedCommand);
		}
	};
	const allSockets = new Map<ClientSocket, { control: SocketControl; data: SocketData }>();
	const connected = new Map<ClientSocket, { control: SocketControl; credential: string }>();
	/*
	 * Session view commands share subscription state. Keep them in receive order.
	 * Prompts remain concurrent because a turn can stay open for a long time.
	 */
	const sessionCommandQueue = new SocketCommandQueue();
	const detachSocket = (socket: ClientSocket): void => {
		terminals?.releaseSocket(socket);
		void releaseBrowserSocket(socket, browser, browserSockets);
		// Read before the socket goes, so the sessions it was watching are known.
		const watched = hub.subscriptionsOf(socket);
		diagnostics?.info("socket.detached", {
			connectionId: allSockets.get(socket)?.data.connectionId,
			authenticated: connected.has(socket),
			watchedCount: watched.length,
			watchedSessionIds: watched,
		});
		hub.remove(socket);
		pc.disconnect(socket);
		connected.delete(socket);
		sessionCommandQueue.clear(socket);
		/*
		 * Start the grace clock rather than stopping anything. A reload and a dropped
		 * connection both look exactly like this, and both come back within seconds;
		 * the supervisor's sweep decides, so a client that vanishes cannot strand a
		 * process and one that reconnects does not pay for a fresh child.
		 */
		for (const sessionId of watched) {
			supervisor.noteWatchers(sessionId, hub.subscriberCount(sessionId));
		}
	};

	const authError = (
		ws: { close: () => void },
		data: SocketData,
		code:
			| "invalid_request"
			| "invalid_credential"
			| "authentication_timeout"
			| "pairing_unavailable"
			| "invalid_pairing_code",
		message: string,
	): void => {
		diagnostics?.warn("socket.auth.error", {
			connectionId: data.connectionId,
			authState: data.authState,
			code,
		});
		if (data.authTimer !== undefined) clearTimeout(data.authTimer);
		data.authTimer = undefined;
		// Before the refusal, after which the app takes no more frames.
		pc.revokeHost(data.socket);
		send(data.socket, { kind: "auth-error", code, message });
		if (data.authState === "authenticated") detachSocket(data.socket);
		ws.close();
	};

	const limitToPc = (data: SocketData): void => {
		const device = data.device;
		if (!device || device.pcOnly) return;
		if (data.actedAsClient)
			throw new MicaError("invalid_state", "this connection is used for more than its machine");
		auth.limitToPc(device.id);
		hub.remove(data.socket);
		diagnostics?.info("device.limited", { connectionId: data.connectionId });
		// What another connection of this device holds, it got with full access.
		for (const { control, data: other } of [...allSockets.values()]) {
			if (other === data || other.device?.id !== device.id) continue;
			detachSocket(other.socket);
			if (control.terminate) control.terminate();
			else control.close();
		}
	};

	const tunnel = new PreviewTunnel(auth, allowedOrigins, undefined, (id, port, refresh) =>
		services.serviceHost(id, port, refresh),
	);
	const server = Bun.serve<SocketData | TunnelSocketData>({
		port: options.port ?? 30_141,
		hostname: options.hostname ?? "127.0.0.1",
		// Bun's own error page shows whoever asked the stack, the paths and the source.
		development: false,
		error: (error) => {
			diagnostics?.warn("http.request.error", { stack: error.stack?.slice(-1_000) });
			return errorResponse(new MicaError("internal", "the request failed"));
		},

		fetch: async (request, bunServer) => {
			const url = new URL(request.url);
			if (url.pathname === "/s" || url.pathname.startsWith("/s/")) {
				if (request.method !== "GET")
					return new Response("method not allowed", { status: 405, headers: { Allow: "GET" } });
				const match = /^\/s\/([A-Za-z0-9_-]{43})(?:\/(0|[1-9][0-9]*))?$/.exec(url.pathname);
				if (!match?.[1]) return new Response("not found", { status: 404 });
				const selected = url.searchParams.get("v");
				return artifactShares.serve(
					match[1],
					match[2] === undefined ? undefined : Number(match[2]),
					selected === null ? 0 : /^(0|[1-9][0-9]*)$/.test(selected) ? Number(selected) : -1,
				);
			}
			if (url.pathname === "/ws/tunnel") {
				return tunnel.upgrade(request, (data) => bunServer.upgrade(request, { data }));
			}
			if (url.pathname === "/ws") {
				const verdict = checkOrigin(request.headers, { allowed: allowedOrigins });
				if (verdict.ok === false) {
					log(`refused a websocket upgrade: ${verdict.reason}`);
					diagnostics?.warn("socket.upgrade.refused", { reason: verdict.reason });
					return new Response("forbidden", { status: 403 });
				}
				if (
					bunServer.upgrade(request, {
						data: {
							socket: undefined,
							connectionId: crypto.randomUUID(),
							authState: "pending",
							// The Windows desktop shell, whose origin `mica-runner` also sends. macOS serves
							// `tauri://localhost` and has no PC side.
							pcOrigin: /^https?:\/\/tauri\.localhost$/.test(request.headers.get("origin") ?? ""),
						} as unknown as SocketData,
					})
				) {
					return undefined as unknown as Response;
				}
				return new Response("expected a websocket upgrade", { status: 400 });
			}

			const uploadMatch = url.pathname.match(/^\/api\/(sessions|projects)\/([^/]+)\/files$/);
			const uploadHeaders = uploadMatch ? uploadCorsHeaders(request, allowedOrigins) : undefined;
			if (uploadMatch && request.method === "OPTIONS") {
				if (uploadHeaders === undefined) return new Response("forbidden", { status: 403 });
				return new Response(null, { status: 204, headers: uploadHeaders });
			}
			if (uploadMatch ? request.method !== "POST" : request.method !== "GET") {
				return new Response("method not allowed", { status: 405 });
			}
			if (uploadMatch && uploadHeaders === undefined) {
				return new Response("forbidden", { status: 403 });
			}

			if (url.pathname === "/api/health") {
				return jsonResponse({ ok: true, protocolVersion: PROTOCOL_VERSION });
			}

			if (url.pathname.startsWith("/api/")) {
				const header = request.headers.get("authorization");
				const credential =
					header?.startsWith("Bearer ") && header.length > "Bearer ".length
						? header.slice("Bearer ".length)
						: undefined;
				if (!credential || !auth.authenticate(credential, true)) {
					return errorResponse(
						new MicaError("unauthorized", "device authentication required"),
						uploadHeaders,
					);
				}
			}

			if (uploadMatch && request.method === "POST") {
				let ownerId: string;
				try {
					ownerId = decodeURIComponent(uploadMatch[2] ?? "");
				} catch {
					return errorResponse(
						new MicaError("invalid_request", "the id is not valid URL encoding"),
						uploadHeaders,
					);
				}
				const name = url.searchParams.get("name") ?? "";
				const rawOverwrite = url.searchParams.get("overwrite");
				if (rawOverwrite !== null && rawOverwrite !== "0" && rawOverwrite !== "1") {
					return errorResponse(
						new MicaError("invalid_request", "overwrite must be 0 or 1"),
						uploadHeaders,
					);
				}

				try {
					const projectDir =
						uploadMatch[1] === "projects"
							? projects.uploadDir(ownerId)
							: (await store.find(ownerId))?.cwd;
					if (!projectDir) {
						throw new MicaError("session_not_found", `no session with id ${ownerId}`);
					}
					uploadContentLength(request);
					const data = await readUploadBody(request);
					const result = await writeUploadedFile({
						projectDir,
						name,
						data,
						overwrite: rawOverwrite === "1",
					});
					return jsonResponse(result, 201, uploadHeaders);
				} catch (error) {
					return errorResponse(error, uploadHeaders);
				}
			}

			if (url.pathname === "/api/sessions") {
				const cwd = url.searchParams.get("cwd");
				return httpRead({ command: "listSessions", ...(cwd ? { cwd } : {}) });
			}

			const sessionMatch = url.pathname.match(
				/^\/api\/sessions\/([^/]+)\/(messages|state|stats|models)$/,
			);
			if (sessionMatch) {
				const sessionId = decodeURIComponent(sessionMatch[1] ?? "");
				const leaf = sessionMatch[2];
				if (leaf === "messages") {
					let limit: number | undefined;
					try {
						limit = parseNonNegativeInt(url.searchParams.get("limit"), "limit");
					} catch (error) {
						return errorResponse(error);
					}
					let before: number | undefined;
					try {
						before = parseNonNegativeInt(url.searchParams.get("before"), "before");
					} catch (error) {
						return errorResponse(error);
					}
					return httpRead({
						command: "getMessages",
						sessionId,
						...(before !== undefined ? { before } : {}),
						...(limit !== undefined ? { limit } : {}),
					});
				}
				const commandName =
					leaf === "state" ? "getState" : leaf === "stats" ? "getStats" : "listModels";
				return httpRead({ command: commandName, sessionId });
			}

			if (options.serveUiAsset) {
				const asset = await options.serveUiAsset(url.pathname);
				if (asset) return asset;
			}
			return new Response("not found", { status: 404 });
		},

		websocket: {
			// The control socket can stay idle while an agent works.
			idleTimeout: 300,
			sendPings: true,
			/*
			 * A socket whose reader has fallen this far behind is closed rather than
			 * left to drop frames. Bun's default at its limit is to drop the message
			 * and keep the socket, which for a session event means a gap in the
			 * sequence the client notices only by re-reading the whole history, again
			 * and again for as long as the link stays slow. Closing hands the client
			 * a reconnect, and it replays from its cursor. Frames that can be lost —
			 * screencast pictures — are dropped well before this in the hub.
			 */
			backpressureLimit: 64 * 1024 * 1024,
			closeOnBackpressureLimit: true,
			/*
			 * A history page is 60-240 KB of JSON that deflates to about a third,
			 * which is most of what a phone on a tunnel waits for. The shared
			 * compressor keeps no window per socket, so idle sockets cost nothing.
			 */
			perMessageDeflate: true,
			open: (ws) => {
				if ("tunnel" in ws.data) return tunnel.open(ws, ws.data.tunnel);
				const socket: ClientSocket = {
					send: (data, compress) => ws.send(data, compress),
					bufferedAmount: () => ws.getBufferedAmount(),
				};
				ws.data.socket = socket;
				ws.data.authState = "pending";
				allSockets.set(socket, {
					control: { close: () => ws.close(), terminate: () => ws.terminate() },
					data: ws.data,
				});
				diagnostics?.info("socket.open", { connectionId: ws.data.connectionId });
				send(socket, { kind: "hello", protocolVersion: PROTOCOL_VERSION });
				ws.data.authTimer = setTimeout(() => {
					if (!("tunnel" in ws.data) && ws.data.authState === "pending") {
						authError(ws, ws.data, "authentication_timeout", "authentication timed out");
					}
				}, 10_000);
			},

			message: async (ws, raw) => {
				if ("tunnel" in ws.data) return tunnel.message(ws.data.tunnel, raw);
				const data = ws.data;
				const socket = data.socket;
				if (!socket) {
					ws.close();
					return;
				}
				if (data.authState !== "authenticated" && raw.length > AUTH_FRAME_LIMIT) {
					authError(ws, data, "invalid_request", "frame is too large before authentication");
					return;
				}
				const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
				let frame: unknown;
				try {
					frame = JSON.parse(text);
				} catch {
					if (data.authState !== "authenticated") {
						authError(ws, data, "invalid_request", "frame was not valid JSON");
					} else {
						send(socket, {
							kind: "error",
							id: "",
							error: {
								code: "invalid_request",
								message: "frame was not valid JSON",
								retryable: false,
							},
						});
					}
					return;
				}

				if (data.authState !== "authenticated") {
					const handshake = ClientHandshakeFrameSchema.safeParse(frame);
					if (!handshake.success) {
						authError(ws, data, "invalid_request", handshake.error.message);
						return;
					}
					if (handshake.data.kind === "authenticate") {
						const device = auth.authenticateSocket(handshake.data.credential, true);
						if (!device) {
							authError(ws, data, "invalid_credential", "invalid device credential");
							return;
						}
						if (data.authTimer !== undefined) clearTimeout(data.authTimer);
						data.authTimer = undefined;
						data.authState = "authenticated";
						data.device = device;
						connected.set(socket, {
							control: { close: () => ws.close() },
							credential: handshake.data.credential,
						});
						if (!device.pcOnly) hub.add(socket);
						diagnostics?.info("socket.authenticated", { connectionId: data.connectionId });
						send(socket, { kind: "authenticated", device });
						return;
					}

					const deviceName = handshake.data.deviceName.trim();
					if (deviceName.length < 1 || deviceName.length > 80) {
						authError(ws, data, "invalid_request", "device name must be 1 to 80 characters");
						return;
					}
					data.authState = "pairing";
					const result = auth.pair({ code: handshake.data.code, deviceName });
					if (result.ok === false) {
						authError(ws, data, result.code, result.code);
						return;
					}
					if (data.authTimer !== undefined) clearTimeout(data.authTimer);
					data.authTimer = undefined;
					diagnostics?.info("socket.paired", { connectionId: data.connectionId });
					send(socket, { kind: "paired", credential: result.credential, device: result.device });
					ws.close();
					return;
				}

				const parsed = ClientFrameSchema.safeParse(frame);
				if (!parsed.success) {
					const id =
						typeof (frame as { id?: unknown })?.id === "string" ? (frame as { id: string }).id : "";
					send(socket, {
						kind: "error",
						id,
						error: { code: "invalid_request", message: parsed.error.message, retryable: false },
					});
					return;
				}
				const connectedClient = connected.get(socket);
				const device = connectedClient && auth.authenticateSocket(connectedClient.credential);
				if (!device) {
					authError(ws, data, "invalid_credential", "device credential was revoked");
					return;
				}
				data.device = device;
				const { id, payload } = parsed.data;
				if (!isPcCommand(payload)) data.actedAsClient = true;
				// `device` is the caller's own, so a command can tell which entry in the
				// device list is the one asking.
				const sessionId = sessionIdForCommand(payload);
				const commandFields = {
					connectionId: data.connectionId,
					requestId: id,
					command: payload.command,
					...(sessionId ? { sessionId } : {}),
				};
				const trackedCommand = commandTracker.start(payload.command, sessionId);
				const startedAt = performance.now();
				diagnostics?.debug("socket.command.start", commandFields);
				const context: DispatchContext = {
					...baseContext,
					socket,
					device,
					limitToPc: () => limitToPc(data),
					pcOrigin: data.pcOrigin === true,
					requestId: id,
				};
				try {
					const response =
						payload.command === "subscribe" || payload.command === "unsubscribe"
							? await sessionCommandQueue.run(socket, () => dispatch(payload, context))
							: await dispatch(payload, context);
					const sendStartedAt = performance.now();
					const resultChars = send(socket, { kind: "result", id, data: response });
					const finishedAt = performance.now();
					const durationMs = Math.round(finishedAt - startedAt);
					diagnostics?.[durationMs >= 1000 ? "info" : "debug"]("socket.command.finish", {
						...commandFields,
						...responseSummary(response),
						durationMs,
						sendMs: Math.round(finishedAt - sendStartedAt),
						resultChars,
					});
				} catch (error) {
					const protocolError = toProtocolError(error);
					diagnostics?.warn("socket.command.error", {
						...commandFields,
						errorCode: protocolError.code,
						errorMessage: protocolError.message,
						durationMs: Math.round(performance.now() - startedAt),
					});
					send(socket, { kind: "error", id, error: protocolError });
				} finally {
					commandTracker.finish(trackedCommand);
				}
			},

			close: (ws) => {
				if ("tunnel" in ws.data) return tunnel.finish(ws.data.tunnel);
				const socket = ws.data.socket;
				diagnostics?.info("socket.close", {
					connectionId: ws.data.connectionId,
					authState: ws.data.authState,
				});
				if (ws.data.authTimer !== undefined) clearTimeout(ws.data.authTimer);
				ws.data.authTimer = undefined;
				if (socket) {
					void providerLogin.cancelForOwner(socket);
					void mcpManagement.cancelForOwner(socket);
					detachSocket(socket);
					allSockets.delete(socket);
				}
			},
		},
	});

	// Hosts are reclaimed by the supervisor rather than trusting clients to say when
	// they are done.
	supervisor.startIdleSweep();
	supervisor.startWorkspaceSweep();
	const recoverSessions = Promise.all(
		interruptedWork
			.entries()
			.map(([sessionId, record]) => supervisor.resumeInterrupted(sessionId, record)),
	);
	void services
		.restore(recoverSessions)
		.catch((error) => console.warn("Could not restore services", error));
	await githubWatches.start().catch(() => log("could not load GitHub watches"));
	void projects.start(recoverSessions);

	const hostname = options.hostname ?? "127.0.0.1";
	// Bun types `port` as optional; a listening server always has one.
	const port = server.port ?? options.port ?? 30_141;

	// The server's own origin, now that the real port is known.
	for (const origin of normalizeAllowedOrigins(defaultAllowedOrigins(hostname, port))) {
		allowedOrigins.add(origin);
	}

	log(`mica listening on http://${hostname}:${port}`);
	diagnostics?.info("server.started", { hostname, port });
	// Says when the server stopped running, which no other record can: a blocked
	// loop and a long await both look like a server that is simply quiet.
	const stopLoopWatch = diagnostics ? watchEventLoop(diagnostics, commandTracker) : undefined;

	/*
	 * Read the session counts now, before anyone asks for them.
	 *
	 * omp's own message count is unusable (see `message-count.ts`), so mica counts
	 * each session file itself. That is one pass over every session on disk — about two
	 * seconds for a 146 MB store the first time, and nothing afterwards, since the
	 * result is cached per file until the file changes. Doing it here means the cost
	 * lands while the server is starting rather than on the first sidebar.
	 *
	 * Deliberately not awaited, and failure is deliberately ignored: this is a warm-up.
	 * A store that cannot be listed will report the same failure through the sidebar's
	 * own request, where it can actually be shown.
	 */
	void store.list().catch((error: unknown) => {
		diagnostics?.warn("session.list.warmup_error", {
			errorMessage: error instanceof Error ? error.message : String(error),
		});
	});
	const journalSweep = setInterval(() => {
		void services.sweep().catch((error) => console.warn("Could not sweep service records", error));
		const dropped = hub.sweepIdleJournals();
		if (dropped > 0) diagnostics?.debug("hub.journals_swept", { dropped, kept: hub.journalCount });
	}, 60_000);
	journalSweep.unref?.();
	const revocationPoll = setInterval(() => {
		tunnel.sweepRevoked();
		for (const [socket, client] of connected) {
			if (auth.authenticateSocket(client.credential)) continue;
			const data = allSockets.get(socket)?.data;
			if (data)
				authError(client.control, data, "invalid_credential", "device credential was revoked");
		}
	}, 2_000);
	revocationPoll.unref?.();
	if (options.marketplaceSweepEnabled) baseContext.marketplaceSync?.start();

	return {
		port,
		hostname,
		url: `http://${hostname}:${port}`,
		stop: async () => {
			diagnostics?.info("server.stopping");
			const marketplaceStopped = baseContext.marketplaceSync?.stop();
			await projects.stop();
			await githubWatches.stop();
			await githubLogins.stop();
			releaseWatch?.stop();
			tunnel.stop();
			await services.stopAll();
			stopLoopWatch?.();
			supervisor.stopIdleSweep();
			supervisor.stopWorkspaceSweep();
			// Children are separate processes holding about a gigabyte each. Nothing
			// else stopped them here, so shutting the server down left them behind.
			await supervisor.stopAll().catch(() => undefined);
			await interruptedWork.flush().catch(() => log("could not save interrupted work"));
			await preferences.flush();
			await tinyTitles?.stop();
			clearInterval(revocationPoll);
			clearInterval(journalSweep);
			quotaSampler.stop();
			await terminals?.stopAll();
			await browser.stop();
			/*
			 * Closed, not refused. An auth error here told every browser its credential
			 * was bad, so a restart sent each one to the connection screen instead of
			 * letting it reconnect to the server that comes back.
			 */
			for (const { control, data } of allSockets.values()) {
				if (data.authTimer !== undefined) clearTimeout(data.authTimer);
				data.authTimer = undefined;
				detachSocket(data.socket);
				if (control.terminate) control.terminate();
				else control.close();
			}
			allSockets.clear();
			approvals.denyAll("denied: mica is shutting down");
			await providerLogin.stop();
			await mcpManagement.stop();
			// Let any record from the last turns reach disk before the catalog closes.
			await turns.drain();
			await catalog.close();
			store.close();
			void server.stop(true).catch((error: unknown) => {
				log(`mica stop failed: ${error instanceof Error ? error.message : String(error)}`);
			});
			await auth.saved();
			auth.close();
			await marketplaceStopped;
			unlockState();
		},
	};
}

function send(socket: ClientSocket, frame: ServerFrame): number | undefined {
	try {
		const data = JSON.stringify(frame);
		socket.send(data, worthCompressing(data));
		return data.length;
	} catch {
		// Socket already gone.
	}
}
