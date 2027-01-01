/**
 * SessionSupervisor owns session policy while HostPool owns cwd-bound host processes.
 *
 * A host can contain several sessions. This class remains the compatibility surface
 * used by dispatch and the server, so attach, busy fences, plan handoff and announcements
 * continue to live here.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { projectPaths } from "@mica/agent-host/project";
import type { TurnCheckpoint } from "@mica/protocol";
import {
	ArtifactDetailsSchema,
	type AttachmentState,
	type ExecutionTarget,
	type FileStatusChange,
	folderKey,
	type GitHubWatch,
	type GlobalEvent,
	MicaError,
	type ModelRole,
	type PlanDecision,
	type PlanMode,
	type PlanState,
	type PlanWorkflow,
	type ProjectFolder,
	type ProjectMachine,
	SCREEN_TOOL_NAME,
	type SessionEvent,
	type SessionExperience,
	type SessionSummary,
	type SessionWorkspaceSelection,
	SessionWorkspaceSelectionSchema,
	sessionHasBackgroundWork,
	toProtocolError,
} from "@mica/protocol";
import {
	AgentRunner,
	type AgentRunnerOptions,
	type HostToolRegistration,
} from "../agent/runner.ts";
import type { ApprovalBroker } from "../approvals/broker.ts";
import type { ArtifactShares } from "../artifacts/shares.ts";
import type { ArtifactStore } from "../artifacts/store.ts";
import { artifactToolFor } from "../artifacts/tool.ts";
import type { AskBroker } from "../asks/broker.ts";
import { askToolFor } from "../asks/tool.ts";
import type { BrowserTabRegistry } from "../browser/registry.ts";
import {
	cancelWatchToolFor,
	type GitHubIntegration,
	githubToolsFor,
	watchToolFor,
} from "../github/tools.ts";
import type { DiagnosticLogger } from "../logging.ts";
import type { PcAccessService, PcSubject } from "../pc/access.ts";
import { COPY_TOOL_NAME, copyToolFor } from "../pc/copy.ts";
import { type ScreenMachine, Screens, screenToolFor } from "../pc/screen.ts";
import {
	type MachineOf,
	type PcPlace,
	pcToolsFor,
	sessionPowershell,
	withProjectFiles,
} from "../pc/tools.ts";
import type { PcRun } from "../pc/worktree.ts";
import { PLAN_TOOL_NAME, type PlanCoordinator } from "../plan/coordinator.ts";
import { COORDINATOR_WITHHELD_TOOLS } from "../projects/tools.ts";
import type { ServiceManager } from "../services/manager.ts";
import { serviceToolsFor } from "../services/tools.ts";
import type { ConfiguredDefaultModel } from "../settings/model-roles.ts";
import { browserToolsFor } from "../tools/browser.ts";
import { editToolFor } from "../tools/edit.ts";
import { globToolFor } from "../tools/glob.ts";
import { grepToolFor } from "../tools/grep.ts";
import { readToolFor } from "../tools/read.ts";
import { SnapshotStore } from "../tools/snapshots.ts";
import { writeToolFor } from "../tools/write.ts";
import { deletedSessionsPath } from "../usage/deleted-sessions.ts";
import type { TurnUsageRecorder } from "../usage/tracker.ts";
import { deleteConversation } from "./delete.ts";
import { readEntries } from "./entries.ts";
import { type HostInfo, type HostLease, HostPool, type HostPoolOptions } from "./host-pool.ts";
import type { InterruptedRecord, InterruptedWork } from "./interrupted-work.ts";
import { type ProjectTrust, repositoryOf } from "./project-trust.ts";
import { EXECUTION_PLAN_LOCAL_PATH, executionPlanPath, type SessionStore } from "./store.ts";
import {
	type ActiveWorkspace,
	finishWorktreeDeletion,
	type OwnedWorkspace,
	type OwnedWorktreeOutcome,
	pathIsInside,
	removeOwnedWorktreeIfSafe,
} from "./workspace.ts";
import { captureWorktree } from "./worktree-snapshot.ts";

export type SupervisorOptions = {
	interruptedWork?: InterruptedWork;
	store: SessionStore;
	/** Base Pi agent state. Every host receives this explicitly. */
	agentDir: string;
	/** Directory for cwd-derived host sockets. */
	runDir?: string;
	/**
	 * Transcript root handed to each host.
	 *
	 * Separate from `agentDir`, which is base Pi's own directory holding
	 * credentials and settings. Keep them apart, or isolating transcripts also
	 * isolates the credentials and every turn fails for want of an API key.
	 */
	sessionsRoot?: string;
	hostCommand?: string[];
	/** Maximum cwd-bound host processes and sessions in one host. */
	maxHosts?: number;
	maxSessionsPerHost?: number;
	idleTimeoutMs?: number;
	viewerGraceMs?: number;
	/** Server-configured model; when absent, a directory's modelRoles.default may apply. */
	model?: string;
	/** Optional server-owned local title generator. */
	generateTitle?: (message: string) => Promise<string | null>;
	/** Resolve a directory's configured default for a newly created session. */
	getConfiguredDefaultModel?: (cwd: string) => Promise<ConfiguredDefaultModel | null>;
	/**
	 * The roles a plan approval can hand execution to, for one directory.
	 *
	 * Read through the same settings the `listModelRoles` command answers from, so the
	 * roles a client offered are exactly the roles this resolves.
	 */
	getModelRoles?: (cwd: string) => Promise<ModelRole[]>;
	/** Without it, no repository's own extensions, MCP servers or settings load. */
	projectTrust?: ProjectTrust;
	env?: Record<string, string>;
	/** Structured server diagnostics. */
	diagnostics?: DiagnosticLogger;
	/** Write privacy-safe plan handoff diagnostics to the server log. */
	log?: (message: string) => void;
	onSessionEvent: (sessionId: string, event: SessionEvent) => void;
	onGlobalEvent: (event: GlobalEvent) => void;
	/** Re-key browser subscriptions when a live runner switches session files. */
	onPlanExecutionHandoff?: (planningSessionId: string, executionSessionId: string) => void;
	/**
	 * Plan mode, which the server owns.
	 *
	 * Required rather than optional. A host gets this session's host tools, and a
	 * supervisor without a coordinator could not keep plan mode working.
	 */
	plan: PlanCoordinator;
	asks: AskBroker;
	approvals: ApprovalBroker;
	/** Server-owned long-lived services. */
	services?: ServiceManager;
	/** Paired Windows PCs that sessions with a PC target run their tools on. */
	pc?: PcAccessService;
	projects?: {
		contextFor(sessionId: string): AgentRunnerOptions["project"];
		artifactOwner(sessionId: string): string;
		pcSubject(sessionId: string, target: ExecutionTarget): PcSubject | undefined;
		/** Before anything runs in a folder on a PC, which can be a thread's removed worktree. */
		restorePcWorktree(target: ExecutionTarget, run: PcRun): Promise<void>;
		/** The PCs the project has a folder on, and the thread's `home` before them. */
		machines(projectId: string, home?: ExecutionTarget): ProjectMachine[];
		/** The PC that a call of a thread names, which is `home` itself when it names that. */
		machine(
			sessionId: string,
			home: ExecutionTarget | undefined,
			name: string,
		): ExecutionTarget | undefined;
		/** Throws once the thread may not use that PC any more. */
		otherPcSubject(sessionId: string, target: ExecutionTarget): PcSubject;
		workFolder(sessionId: string, target: ExecutionTarget, run: PcRun): Promise<string>;
		/** `registering` also lists those the project can come to need. */
		coordinatorTools(projectId: string, registering?: boolean): HostToolRegistration[];
	};
	github?: GitHubIntegration;
	browser?: BrowserTabRegistry;
	artifacts?: ArtifactStore;
	artifactShares?: ArtifactShares;
	/** Inject a pool in tests or when the server owns its lifecycle explicitly. */
	hostPool?: HostPool;
	/** Inject pool seams without constructing a HostPool at the call site. */
	hostPoolOptions?: Omit<HostPoolOptions, "agentDir">;
	/** Records what each finished turn used. Absent in tests that do not care. */
	turns?: TurnUsageRecorder;
	/**
	 * Remembers which branch each session is reading, across restarts.
	 *
	 * Absent in tests that do not care, in which case a session always opens on the
	 * newest entry, which is what a child does on its own.
	 */
	preferences?: SessionLeafStore;
	/** Conversations the user put away. Their worktrees may be removed. */
	archivedSessionIds?: () => string[];
};

/** The part of the preferences store a supervisor uses. */
export type SessionLeafStore = {
	sessionLeaf(sessionId: string): string | undefined;
	setSessionLeaf(sessionId: string, entryId: string | undefined): Promise<void>;
};

type Entry = {
	sessionId: string;
	/** The key used on the host socket. Usually equal to sessionId, except during create. */
	hostSessionKey: string;
	runner: AgentRunner;
	host: HostLease;
	sessionPath: string;
	cwd: string;
	createdAt: number;
	/**
	 * A server-owned plan handoff is in progress.
	 *
	 * The planning turn may have ended, so `busy` is false while the runner still
	 * needs to create or switch the execution session. Cleanup must not stop it here.
	 */
	transitioning: boolean;
	/**
	 * Whether a turn is in flight, tracked from the live event stream rather than
	 * polled. A stale "idle" reading here would let us kill a running agent.
	 */
	busy: boolean;
	/** A PC came to offer its screen since this session got its tools. */
	toolsOutdated?: boolean;
	settlement?: Promise<void>;
	lastBackgroundWork?: boolean;
	interruptedHelpers?: InterruptedRecord["helpers"];
	trackedInterruptedWork?: boolean;
	lastUsedAt: number;
	/** An answer about its repository came during a turn, and applies once it is quiet. */
	trustWaits?: boolean;
	/**
	 * When the last client stopped watching, or undefined while someone still is.
	 *
	 * A host left with nobody looking at it is collected by the session sweep once
	 * every session in it has gone quiet.
	 */
	unwatchedAt?: number;
	attachment: AttachmentState;
	/**
	 * Last known session name.
	 *
	 * Held here because a session may be renamed before its file is visible to the store.
	 */
	title?: string;
};

/** Work that was cut off and goes on by itself, from the cut until its turn runs again. */
type Recovery = {
	/** What ended the host. Without it the server itself restarted. */
	died?: string;
	/** Runs until the next attempt. */
	timer?: ReturnType<typeof setTimeout>;
	cancelled?: boolean;
	/** What the dead agent still held in the browser. */
	released?: Promise<void> | undefined;
};

type RunnerHandoff = {
	executionSessionId: string;
	executionSessionPath: string;
	title?: string;
};

/** Leaving a tool out of the host tools is not enough: base Pi would bring back its own. */
function projectOptions(
	project: AgentRunnerOptions["project"],
): Pick<AgentRunnerOptions, "project" | "excludeTools"> {
	if (!project) return {};
	return project.role === "coordinator"
		? { project, excludeTools: COORDINATOR_WITHHELD_TOOLS }
		: { project };
}

/** How often work that was cut off goes on by itself before it is left to the user. */
const MAX_RESUMES = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const IDLE_SWEEP_MS = 15_000;
/**
 * Each sweep removes at most one worktree. Deleting one is hundreds of thousands of files, and
 * a backlog deleted in one go would keep a slow disk busy for an hour.
 */
const WORKSPACE_SWEEP_MS = 10 * 60_000;
/**
 * How long a session with nobody watching keeps its agent.
 *
 * Long enough to cover a laptop lid, a tunnel that drops, or a tab left in the
 * background: a person who comes back inside this window finds the same agent rather
 * than a cold start.
 */
const DEFAULT_VIEWER_GRACE_MS = 10 * 60_000;
/** Above this, getting a host is slow enough that a person is waiting on it. */
const SLOW_ACQUIRE_MS = 1_000;

/** What a session on a PC has beside the tools that act there. `start_job` runs on that PC. */
const PC_SERVER_TOOLS: ReadonlySet<string> = new Set([
	"ask_user",
	"artifact",
	PLAN_TOOL_NAME,
	"start_job",
	"stop_service",
	"service_logs",
	"github_watch",
	"cancel_watch",
	COPY_TOOL_NAME,
	SCREEN_TOOL_NAME,
]);

function targetOf({
	deviceId,
	deviceName,
	cwd,
}: NonNullable<AgentRunnerOptions["pc"]>): ExecutionTarget {
	return { kind: "pc", deviceId, deviceName, cwd };
}

/** A PC that is away has dropped the copy by itself, unless it only lost the last messages. */
function dropCopy(access: PcAccessService, { deviceId }: ExecutionTarget, copyId: string): void {
	access.abandon(deviceId, copyId, Date.now() + 60 * 60_000);
}

function planLog(
	log: ((message: string) => void) | undefined,
	event: string,
	fields: Record<string, unknown>,
): void {
	log?.(`[mica:plan] ${event} ${JSON.stringify(fields)}`);
}

export class SessionSupervisor {
	/**
	 * In-process replay state for file badges. Omp does not persist this protocol-only
	 * projection, so a server restart starts empty; live sessions and late subscribers
	 * within this server process receive the current snapshot.
	 */
	#fileStatuses = new Map<string, Map<string, FileStatusChange["status"]>>();
	#entries = new Map<string, Entry>();
	/** Counts answers about repositories, so a session that was opening meanwhile notices one. */
	#trustAnswers = 0;
	/** Runners whose death checks are waiting for the disk lookup. */
	#pendingDeaths = new Map<string, AgentRunner>();
	/**
	 * What `read` showed each session, so an anchored `edit` can be checked.
	 *
	 * Held bytes are bounded, and a session that ends without being forgotten falls
	 * out on its own. Only the two paths that mean a session is gone for good clear
	 * it outright, rather than shadowing every teardown site.
	 */
	#snapshots = new SnapshotStore();
	readonly #screens = new Screens();
	/**
	 * What a turn started from, held until the turn ends and the record is written.
	 *
	 * The capture has to be taken before the prompt is forwarded, because by the time
	 * the agent starts it may already have written something. The anchor cannot be read
	 * until after, because the user message does not exist yet. So the two halves are
	 * gathered at different moments and meet here.
	 */
	#pendingCheckpoints = new Map<string, { before: string; anchor?: string }>();
	#options: SupervisorOptions;
	#pool: HostPool;
	/**
	 * One queue per session, so two callers cannot both attach the same one.
	 *
	 * This was a single queue for every session at once, to keep the host cap
	 * honest under parallel callers. The cap belongs to the pool and is enforced
	 * there now, which leaves this holding only the invariant it actually needs:
	 * a session is attached, created or deleted one at a time.
	 *
	 * The old arrangement made every conversation wait on the slowest one. A host
	 * that took a minute to answer left a session that was ready in under two
	 * seconds sitting on "Connecting to agent...", and it was not even the session
	 * with the problem.
	 */
	#queues = new Map<string, Promise<unknown>>();
	#operationQueues = new Map<string, Promise<unknown>>();
	#workspaceContinuations = new Map<string, { cancelled: boolean }>();
	#recoveries = new Map<string, Recovery>();
	#stopped = false;
	#clock: () => number;
	#counter = 0;
	#idleTimeoutMs: number;
	#viewerGraceMs: number;
	#sweep: ReturnType<typeof setInterval> | null = null;
	#workspaceSweep: ReturnType<typeof setInterval> | null = null;
	#sweepingWorkspaces = false;
	/** Why each conversation's worktree was last kept, so an unchanged reason is logged once. */
	#keptWorkspaces = new Map<string, string>();

	constructor(options: SupervisorOptions, clock: () => number = () => Date.now()) {
		this.#options = options;
		this.#clock = clock;
		this.#pool =
			options.hostPool ??
			new HostPool({
				...(options.hostPoolOptions ?? {}),
				agentDir: options.agentDir,
				...(options.runDir !== undefined ? { runDir: options.runDir } : {}),
				...(options.sessionsRoot !== undefined ? { sessionsRoot: options.sessionsRoot } : {}),
				...(options.hostCommand !== undefined ? { hostCommand: options.hostCommand } : {}),
				...(options.maxHosts !== undefined ? { maxHosts: options.maxHosts } : {}),
				...(options.maxSessionsPerHost !== undefined
					? { maxSessionsPerHost: options.maxSessionsPerHost }
					: {}),
				...(options.env !== undefined ? { env: options.env } : {}),
				clock,
				onHostEvicted: (host, sessionKeys) => this.#onHostEvicted(host, sessionKeys),
				/*
				 * A host that has gone quiet is worth a line while it is happening. It
				 * used to be invisible until the command gave up a minute later, and
				 * the only record was an attach that had taken a very long time and
				 * could not say why.
				 */
				onSlowCommand: (info) =>
					this.#options.diagnostics?.warn(
						info.gaveUp ? "agent.host.gave_up" : "agent.host.slow",
						info,
					),
				/*
				 * A death is an error even when everything recovers from it, because
				 * it is the one moment that explains everything after it. The host's
				 * own last words come with it: they are the only account of a host
				 * that died of something it noticed itself.
				 */
				onHostDied: (host, death) =>
					this.#options.diagnostics?.error("agent.host.died", {
						cwd: host.cwd,
						reason: death.reason,
						sessionKeys: host.sessionKeys,
						interruptedSessionKeys: death.interruptedSessionKeys,
						...(death.stderr !== undefined ? { stderr: death.stderr } : {}),
					}),
				/*
				 * Every acquire is reported, but only a slow one is worth a line at
				 * info: they happen on every attach and create, and a fast one says
				 * nothing a reader needs. The threshold is the point where a person
				 * notices waiting.
				 */
				onHostAcquired: (report) => {
					const level = report.failed || report.totalMs >= SLOW_ACQUIRE_MS ? "warn" : "debug";
					this.#options.diagnostics?.[level]("agent.host.acquired", report);
				},
			});
		this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
		this.#viewerGraceMs = options.viewerGraceMs ?? DEFAULT_VIEWER_GRACE_MS;
	}

	/**
	 * Start dropping children that have gone quiet.
	 *
	 * Separate from the constructor so tests can sweep by hand — a timer that fires on
	 * its own makes "did it reap the right one" a race rather than an assertion.
	 */
	startIdleSweep(): void {
		if (this.#sweep || (this.#idleTimeoutMs <= 0 && this.#viewerGraceMs <= 0)) return;
		this.#sweep = setInterval(() => void this.sweepIdle(), IDLE_SWEEP_MS);
		// Never hold the process open for this.
		this.#sweep.unref?.();
	}

	stopIdleSweep(): void {
		if (this.#sweep) clearInterval(this.#sweep);
		this.#sweep = null;
	}

	/** The first sweep comes one interval in, well clear of the server's start. */
	startWorkspaceSweep(): void {
		if (this.#workspaceSweep) return;
		this.#workspaceSweep = setInterval(() => void this.sweepWorkspaces(), WORKSPACE_SWEEP_MS);
		this.#workspaceSweep.unref?.();
	}

	stopWorkspaceSweep(): void {
		if (this.#workspaceSweep) clearInterval(this.#workspaceSweep);
		this.#workspaceSweep = null;
	}

	/**
	 * Remove one worktree that could not go when its conversation was archived.
	 *
	 * What held it back can pass later: a branch is merged or pushed, another conversation in it
	 * is archived too, or a restart got in the way.
	 */
	async sweepWorkspaces(): Promise<void> {
		if (this.#sweepingWorkspaces) return;
		this.#sweepingWorkspaces = true;
		try {
			const archived = new Set(this.#options.archivedSessionIds?.());
			const { sessions } = await this.#options.store.list();
			const repositories = new Set(
				sessions.flatMap(({ repoRoot, target }) => (repoRoot && !target ? [repoRoot] : [])),
			);
			for (const repoRoot of repositories) {
				const path = await finishWorktreeDeletion(repoRoot).catch(() => undefined);
				if (!path) continue;
				this.#options.diagnostics?.info("session.workspace.deletion_finished", { path });
				return;
			}
			for (const session of sessions) {
				if (!archived.has(session.id)) continue;
				const outcome = await this.#cleanupArchived(session);
				if (outcome?.status !== "removed") continue;
				await outcome.emptied;
				return;
			}
		} catch (error) {
			this.#options.diagnostics?.warn("session.workspace.sweep_failed", { error: String(error) });
		} finally {
			this.#sweepingWorkspaces = false;
		}
	}

	/**
	 * Drop every child that has been idle past the timeout.
	 *
	 * "Idle" is the same measure eviction already uses — `lastUsedAt`, refreshed by a
	 * turn starting or ending and by anything that reaches for the runner. A busy entry
	 * is never a candidate, for the same reason it is never an eviction candidate: the
	 * user is waiting on it.
	 */
	async sweepIdle(): Promise<void> {
		if (this.#idleTimeoutMs <= 0 && this.#viewerGraceMs <= 0) return;
		const now = this.#clock();
		const stale: Array<{ sessionId: string; reason: string }> = [];
		for (const [sessionId, entry] of this.#entries) {
			if (this.#needsHost(sessionId)) continue;
			if (
				this.#viewerGraceMs > 0 &&
				entry.unwatchedAt !== undefined &&
				now - entry.unwatchedAt >= this.#viewerGraceMs
			) {
				stale.push({
					sessionId,
					reason: "nobody is watching it, so its agent was stopped to free memory",
				});
				continue;
			}
			if (this.#idleTimeoutMs > 0 && now - entry.lastUsedAt >= this.#idleTimeoutMs) {
				stale.push({ sessionId, reason: "idle, so its agent was stopped to free memory" });
			}
		}
		for (const { sessionId, reason } of stale) {
			await this.detach(sessionId, reason);
		}
	}

	/**
	 * Note how many clients are watching a session.
	 *
	 * Called after every subscribe, unsubscribe and socket close. Not a reference count:
	 * it starts a clock rather than releasing anything, because a client that vanishes
	 * without unsubscribing must not be able to strand a process — the sweep owns the
	 * decision either way, exactly as it does for the idle timeout.
	 */
	noteWatchers(sessionId: string, watchers: number): void {
		const entry = this.#entries.get(sessionId);
		if (!entry) return;
		if (watchers > 0) {
			entry.unwatchedAt = undefined;
			entry.lastUsedAt = this.#clock();
			return;
		}
		entry.unwatchedAt ??= this.#clock();
	}

	/** Note that something touched this session, so it is not reaped out from under it. */
	touch(sessionId: string): void {
		const entry = this.#entries.get(sessionId);
		if (entry) entry.lastUsedAt = this.#clock();
	}

	get attachedCount(): number {
		return this.#entries.size;
	}

	attachmentOf(sessionId: string): AttachmentState {
		return this.#entries.get(sessionId)?.attachment ?? "detached";
	}

	/** Current file badges for the subscribe replay path. */
	fileStatusesOf(sessionId: string): FileStatusChange[] {
		const statuses = this.#fileStatuses.get(sessionId);
		if (!statuses) return [];
		return [...statuses].map(([path, status]) => ({ path, status }));
	}

	isBusy(sessionId: string): boolean {
		return (
			this.#operationQueues.has(sessionId) ||
			this.#recoveries.has(sessionId) ||
			this.#isWorking(this.#entries.get(sessionId))
		);
	}

	/** Whether it was cut off and will go on by itself, though no agent may run right now. */
	isRecovering(sessionId: string): boolean {
		return this.#recoveries.has(sessionId);
	}

	/**
	 * Whether stopping the host would take something away. What waits after a full stop is on
	 * disk, but only an open agent shows it, until the user sends or removes it, or archives
	 * the conversation.
	 */
	#needsHost(sessionId: string): boolean {
		return (
			this.isBusy(sessionId) ||
			(this.#entries.get(sessionId)?.runner.hasQueuedMessages === true &&
				!this.#options.archivedSessionIds?.().includes(sessionId))
		);
	}

	#isWorking(entry: Entry | undefined): boolean {
		return Boolean(
			entry &&
				(entry.busy ||
					entry.transitioning ||
					entry.runner.isStreaming ||
					entry.lastBackgroundWork ||
					entry.runner.hasBackgroundWork),
		);
	}

	/** Whether any host currently owns this session, including a host found on reattach. */
	isSessionHeld(sessionId: string): boolean {
		return this.#pool.isHeld(sessionId);
	}

	/**
	 * Probe a cwd's existing socket without spawning a host, then check ownership.
	 *
	 * A caller handling a cold delete or rename can use this before writing files.
	 */
	async probeSessionHeld(cwd: string, sessionId: string): Promise<boolean> {
		return this.#pool.probeSession(cwd, sessionId);
	}

	/** Refuse a cold file mutation while a host still owns the transcript. */
	assertColdWriteAllowed(sessionId: string): void {
		if (this.isSessionHeld(sessionId)) {
			throw new MicaError("invalid_state", `session ${sessionId} is held by a live agent host`, {
				retryable: true,
			});
		}
	}

	/**
	 * Reject normal child commands while a server-owned operation holds the child.
	 */
	assertCommandAllowed(sessionId: string, runner: AgentRunner): void {
		const entry = this.#entries.get(sessionId);
		if (!entry || entry.runner !== runner || !runner.started) {
			throw new MicaError("session_not_attached", `session ${sessionId} has no agent attached`);
		}
		if (entry.transitioning) {
			throw new MicaError("invalid_state", "wait for the session handoff to finish");
		}
	}

	/** Session ids that are in an agent turn, or were cut off and go on by themselves. */
	streamingSessionIds(): string[] {
		const working = [...this.#entries]
			.filter(([, entry]) => entry.busy || entry.runner.isStreaming)
			.map(([sessionId]) => sessionId);
		return [...new Set([...working, ...this.#recoveries.keys()])];
	}

	/**
	 * Summaries for sessions that currently hold a child.
	 *
	 * A live entry can exist before the session file is visible to a disk listing. Merging these
	 * in keeps a live session in the sidebar while the file is being created.
	 */
	liveSessions(): SessionSummary[] {
		return [...this.#entries.entries()].map(([sessionId, entry]) => ({
			id: sessionId,
			path: entry.sessionPath,
			cwd: entry.cwd,
			experience: entry.runner.experience,
			...(entry.runner.pc ? { target: targetOf(entry.runner.pc) } : {}),
			createdAt: entry.createdAt,
			modifiedAt: entry.lastUsedAt,
			messageCount: 0,
			sizeBytes: 0,
			...(entry.title ? { title: entry.title } : {}),
		}));
	}

	/**
	 * Remember a session's name.
	 *
	 * Only matters before omp has written the session file: after that the disk summary
	 * carries the title and wins. A live session with no file cannot get its name from
	 * anywhere else, and a rename that leaves the sidebar unchanged reads as a rename
	 * that failed.
	 */
	noteTitle(sessionId: string, title: string): void {
		const entry = this.#entries.get(sessionId);
		if (entry) entry.title = title;
	}

	/**
	 * The attached runner, or null. Never spawns.
	 *
	 * A runner that has not finished starting counts as absent. Its entry is registered
	 * *before* `start()` resolves, so events arriving during startup can find it — but
	 * that leaves a window, as long as it takes to spawn a child, where every command
	 * routed through here would reach a runner with no client and fail with
	 * `session_not_attached`. Opening a chat fires several commands at once and only one
	 * of them triggers the attach, so the rest were losing that race; on a session with
	 * no child already running it happened every time.
	 *
	 * Reporting it as absent is what the callers already handle well: reads fall back to
	 * disk, and `withRunner` queues behind the attach already in flight and gets the
	 * started runner when it lands.
	 */
	get(sessionId: string): AgentRunner | null {
		const entry = this.#entries.get(sessionId);
		if (!entry?.runner.started) return null;
		return entry.runner;
	}

	/**
	 * Refresh the host tools after the session's plan mode or its project's folders change.
	 *
	 * A detached session picks the right tools when it attaches. A live child needs
	 * an explicit replacement so `propose_plan` is not visible while planning is off.
	 */
	async syncHostTools(sessionId: string): Promise<void> {
		const runner = this.get(sessionId);
		if (!runner) return;
		await runner.setCustomTools(this.#hostToolsFor(sessionId, runner.cwd));
		await runner.setPlanning(this.#options.plan.isPlanning(sessionId));
	}
	/**
	 * Change a session's plan mode and its live child's tools as one operation.
	 *
	 * Tool installation runs first. The coordinator publishes the new mode only after
	 * the child accepts the matching tool set.
	 */
	async setPlanMode(
		sessionId: string,
		mode: PlanMode,
		options: { workflow?: PlanWorkflow } = {},
	): Promise<PlanState> {
		return this.withSessionOperation(sessionId, () =>
			this.#setPlanModeNow(sessionId, mode, options),
		);
	}

	/** Shows the question about the repository again, also after an answer. */
	async askProjectTrust(sessionId: string): Promise<void> {
		const entry = this.#entries.get(sessionId);
		if (entry && this.#hasProjectTrust(entry.runner.experience, entry.runner.pc))
			entry.runner.askProjectTrust(await this.#options.projectTrust?.describe(entry.cwd));
	}

	/** A person's answer, for every open conversation in the same repository. */
	async setProjectTrust(sessionId: string, trusted: boolean): Promise<void> {
		const entry = this.#entries.get(sessionId);
		if (!entry || !this.#hasProjectTrust(entry.runner.experience, entry.runner.pc))
			throw new MicaError("invalid_state", "this session has no repository to trust");
		const repository = await repositoryOf(entry.cwd);
		await this.#options.projectTrust?.decide(entry.cwd, trusted);
		this.#trustAnswers += 1;
		for (const other of this.#entries.values())
			if ((await repositoryOf(other.cwd)) === repository) void this.#applyProjectTrust(other);
	}

	/** A chat runs in a folder of mica's own, and a session on a PC in an empty one. */
	#hasProjectTrust(experience: SessionExperience, pc: AgentRunnerOptions["pc"]): boolean {
		return experience !== "chat" && !pc && this.#options.projectTrust !== undefined;
	}

	async #projectTrustFor(
		cwd: string,
		experience: SessionExperience,
		pc: AgentRunnerOptions["pc"],
	): Promise<Pick<AgentRunnerOptions, "projectTrusted" | "projectTrust">> {
		if (!this.#hasProjectTrust(experience, pc)) return { projectTrusted: experience === "chat" };
		return {
			projectTrusted: (await this.#options.projectTrust?.trusted(cwd)) === true,
			projectTrust: await this.#options.projectTrust?.question(cwd),
		};
	}

	async #applyProjectTrust(entry: Entry): Promise<void> {
		const { runner, sessionId, cwd } = entry;
		if (!this.#hasProjectTrust(runner.experience, runner.pc)) return;
		try {
			runner.askProjectTrust(await this.#options.projectTrust?.question(cwd));
			// Loading the parts anew would end the helpers that still work.
			if (runner.isStreaming || runner.hasBackgroundWork) {
				entry.trustWaits = true;
				return;
			}
			await this.withSessionOperation(sessionId, async () => {
				const trusted = (await this.#options.projectTrust?.trusted(cwd)) === true;
				if (runner.started && trusted !== runner.projectTrusted)
					await runner.setProjectTrusted(trusted);
			});
		} catch (error) {
			if (error instanceof MicaError && error.code === "session_busy") entry.trustWaits = true;
			else this.#onSessionEvent(entry, { type: "session.error", error: toProtocolError(error) });
		}
	}

	/** Start must not race a prompt's checkpoint capture or model-role lookup. */
	async withSessionOperation<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
		const previous = this.#operationQueues.get(sessionId) ?? Promise.resolve();
		const run = async () => {
			const entry = this.#entries.get(sessionId);
			if (entry) this.#pool.markBusy(entry.cwd, entry.hostSessionKey, true);
			return task();
		};
		const operation = previous.then(run, run);
		this.#operationQueues.set(sessionId, operation);
		try {
			return await operation;
		} finally {
			if (this.#operationQueues.get(sessionId) === operation)
				this.#operationQueues.delete(sessionId);
			const entry = this.#entries.get(sessionId);
			if (entry) this.#pool.markBusy(entry.cwd, entry.hostSessionKey, this.#needsHost(sessionId));
		}
	}

	async noticeOwner(sessionId: string, text: string): Promise<void> {
		const runner = this.get(sessionId);
		if (runner && runner.experience !== "chat") await runner.notice(text);
	}

	/**
	 * Go on with work that a restart of the server cut off, or the death of its host.
	 *
	 * The record counts the attempts. Work that ends its host every time is thereby left to the
	 * user after two of them, and the second one waits, because a host that has just been
	 * started again is not started a third time at once.
	 */
	async resumeInterrupted(
		sessionId: string,
		snapshot: InterruptedRecord,
		{ died, released, waitMs = 0 }: Pick<Recovery, "died" | "released"> & { waitMs?: number } = {},
	): Promise<void> {
		if (!this.#options.interruptedWork || this.#stopped) return;
		clearTimeout(this.#recoveries.get(sessionId)?.timer);
		const recovery: Recovery = { ...(died === undefined ? {} : { died }), released };
		this.#recoveries.set(sessionId, recovery);
		if (died !== undefined && waitMs > 0 && snapshot.resumes < MAX_RESUMES)
			this.#resumeLater(sessionId, recovery, died, waitMs);
		else await this.#resumeNow(sessionId, snapshot, recovery);
	}

	#resumeLater(
		sessionId: string,
		recovery: Recovery,
		reason: string,
		waitMs = this.#pool.restartWindowMs,
	): void {
		this.#options.onSessionEvent(sessionId, {
			type: "extension.notice",
			level: "warning",
			message: `The agent stopped unexpectedly: ${reason}. It continues by itself in ${Math.ceil(waitMs / 1000)} seconds.`,
		});
		recovery.timer = setTimeout(() => {
			recovery.timer = undefined;
			const snapshot = this.#options.interruptedWork?.get(sessionId);
			if (snapshot) void this.#resumeNow(sessionId, snapshot, recovery);
			else this.#recoveries.delete(sessionId);
		}, waitMs);
	}

	async #resumeNow(
		sessionId: string,
		snapshot: InterruptedRecord,
		recovery: Recovery,
	): Promise<void> {
		try {
			await this.withSessionOperation(sessionId, () =>
				this.#attemptResume(sessionId, snapshot, recovery),
			);
		} catch (error) {
			// The host died during the attempt, and that has started a recovery of its own.
			if (this.#recoveries.get(sessionId) !== recovery) return;
			const reason = error instanceof Error ? error.message : String(error);
			this.#options.diagnostics?.warn("session.resume.failed", { sessionId, reason });
			const record = this.#options.interruptedWork?.get(sessionId);
			if (recovery.cancelled) await this.#endRecovery(sessionId);
			else if (
				record &&
				record.resumes < MAX_RESUMES &&
				!this.#stopped &&
				(!(error instanceof MicaError) || error.retryable)
			)
				this.#resumeLater(sessionId, recovery, reason);
			else await this.#giveUp(sessionId, reason);
		} finally {
			if (this.#recoveries.get(sessionId) === recovery && !recovery.timer)
				this.#recoveries.delete(sessionId);
		}
	}

	async #attemptResume(
		sessionId: string,
		snapshot: InterruptedRecord,
		recovery: Recovery,
	): Promise<void> {
		const store = this.#options.interruptedWork;
		if (!store || store.get(sessionId) !== snapshot) return;
		const { died } = recovery;
		if (recovery.cancelled || this.#options.archivedSessionIds?.().includes(sessionId))
			return this.#endRecovery(sessionId);
		if (snapshot.resumes >= MAX_RESUMES) return this.#giveUp(sessionId, died ?? "mica restarted");
		let runner = this.get(sessionId);
		const found = runner ?? (await this.#options.store.find(sessionId));
		if (!found && died !== undefined)
			return this.#giveUp(sessionId, `${died}, and this session was never saved`);
		if (!found || found.experience === "chat") return store.delete(sessionId);
		// Before the attempt, because the host can also die while it opens the session.
		await store.noteResume(sessionId).catch(() => this.#resumeWriteFailed(sessionId));
		const attempt = store.get(sessionId);
		await recovery.released;
		if (snapshot.planning) await this.#setPlanModeNow(sessionId, "plan", {});
		runner ??= await this.attach(sessionId);
		if (recovery.cancelled) return this.#endRecovery(sessionId);
		if (!store.get(sessionId)) return;
		this.assertCommandAllowed(sessionId, runner);
		this.touch(sessionId);
		// A browser still shows the half answer that died, under the number of the next message.
		if (died !== undefined)
			this.#options.onSessionEvent(sessionId, {
				type: "transcript.reset",
				reason: "session-switch",
			});
		const cause =
			died === undefined
				? "Mica restarted"
				: `The process you run in stopped unexpectedly (${died})`;
		const turnNote = snapshot.turn
			? `${cause} while you were working, so your turn was cut off. The last tool call may or may not have finished: check its effect before repeating it, then continue where you left off.${died === undefined ? "" : " If what you ran can have caused this, for example by using too much memory, do it in another way."}`
			: undefined;
		const helpers = snapshot.helpers.map(({ id, description }) =>
			description ? `${id} (${description})` : id,
		);
		const helperNote = helpers.length
			? `These background helpers were stopped ${died === undefined ? "by a mica restart" : "because the process they ran in ended"} and will not report back: ${helpers.join(", ")}. Restart any you still need.`
			: undefined;
		const outcome = await runner.resumeInterrupted({
			...(turnNote ? { turnNote } : {}),
			...(helperNote ? { helperNote } : {}),
			continueQueue: !snapshot.queueParked,
			...(died === undefined ? {} : { crashed: true }),
		});
		if (outcome === "finished" && store.get(sessionId) === attempt)
			await this.#endRecovery(sessionId);
	}

	/** Nothing goes on. The turn counted as running until now, so say that it is over. */
	async #endRecovery(sessionId: string): Promise<void> {
		this.#options.onSessionEvent(sessionId, { type: "agent.end" });
		this.#options.onSessionEvent(sessionId, { type: "turn.end" });
		this.#announceActivity(sessionId, false);
		await this.#options.interruptedWork
			?.delete(sessionId)
			.catch(() => this.#resumeWriteFailed(sessionId));
	}

	async #giveUp(sessionId: string, reason: string): Promise<void> {
		this.#options.diagnostics?.warn("session.resume.gave_up", { sessionId, reason });
		const message = `The work was cut off and could not go on by itself: ${reason}. Sending a message starts a fresh agent.`;
		this.#reportError(sessionId, message);
		await this.#endRecovery(sessionId);
		if (!this.#entries.has(sessionId))
			this.#announce({
				type: "session.attachment",
				sessionId,
				attachment: "failed",
				reason: message,
			});
	}

	#reportError(sessionId: string, message: string): void {
		this.#options.onSessionEvent(sessionId, {
			type: "session.error",
			error: { code: "agent_unavailable", message, retryable: true },
		});
	}

	#resumeWriteFailed(sessionId: string): void {
		this.#options.diagnostics?.warn("session.restart_resume.write_failed", { sessionId });
	}

	async deliverGitHubWatch(
		sessionId: string,
		watch: GitHubWatch,
		probe: boolean,
	): Promise<"deferred" | "started" | "settled"> {
		return this.withSessionOperation(sessionId, async () => {
			try {
				const runner = this.get(sessionId) ?? (await this.attach(sessionId));
				if (runner.experience === "chat") return probe ? "deferred" : "settled";
				this.assertCommandAllowed(sessionId, runner);
				this.touch(sessionId);
				return await runner.deliverGitHubWatch(watch, probe);
			} catch (error) {
				if (error instanceof MicaError && error.code === "session_not_found")
					return probe ? "deferred" : "settled";
				throw error;
			}
		});
	}

	async #setPlanModeNow(
		sessionId: string,
		mode: PlanMode,
		options: { workflow?: PlanWorkflow },
	): Promise<PlanState> {
		const runner = this.get(sessionId);
		if (!runner) return this.#options.plan.setMode(sessionId, mode, options);

		const previousTools = this.#hostToolsFor(sessionId, runner.cwd);
		const previousPlanning = this.#options.plan.isPlanning(sessionId);
		const planning = mode === "plan";
		const nextTools = this.#hostToolsFor(sessionId, runner.cwd, planning);
		try {
			await runner.setCustomTools(nextTools);
			await runner.setPlanning(planning);
			return this.#options.plan.setMode(sessionId, mode, options);
		} catch (error) {
			await runner.setCustomTools(previousTools).catch(() => undefined);
			await runner.setPlanning(previousPlanning).catch(() => undefined);
			throw error;
		}
	}

	/** Apply a tree move reported by the child bridge. */
	noteTreeNavigation(
		sessionId: string,
		report: {
			requestId?: string;
			leafId?: string | null;
			cancelled?: boolean;
			error?: string;
		},
	): void {
		this.#entries.get(sessionId)?.runner.resolveTreeNavigation(report);
	}

	/**
	 * Attach a child to a session, spawning if needed.
	 *
	 * Serialized per session, so two callers cannot attach the same one at once.
	 */
	async attach(sessionId: string): Promise<AgentRunner> {
		if (this.#recoveries.get(sessionId)?.timer)
			throw new MicaError(
				"agent_unavailable",
				"The agent stopped unexpectedly. It continues by itself in a moment.",
				{ retryable: true },
			);
		return this.#enqueue(sessionId, () => this.#attachNow(sessionId));
	}

	async switchSessionWorkspace(
		sessionId: string,
		selection: SessionWorkspaceSelection,
	): Promise<SessionSummary> {
		return this.withSessionOperation(sessionId, () =>
			this.#enqueue(sessionId, async () => {
				const summary = await this.#workspaceSession(sessionId);
				this.#assertWorkspaceIdle(this.#entries.get(sessionId));
				const target = await this.#resolveWorkspace(summary, selection);
				return this.#switchWorkspaceNow(summary, target);
			}),
		);
	}

	async #workspaceSession(sessionId: string): Promise<SessionSummary> {
		const summary = await this.#options.store.find(sessionId);
		if (!summary) throw new MicaError("session_not_found", `no session with id ${sessionId}`);
		if (summary.experience === "chat" || summary.target)
			throw new MicaError("invalid_request", "only host Code sessions can switch worktrees");
		return summary;
	}

	#resolveWorkspace(
		summary: SessionSummary,
		{ cwd, branch, baseBranch }: SessionWorkspaceSelection,
	): Promise<ActiveWorkspace> {
		if (cwd) return this.#options.store.validateActiveCwd(summary, cwd);
		if (branch) return this.#options.store.prepareActiveCwd(summary, branch, baseBranch);
		throw new MicaError("invalid_request", "choose a checkout path or branch");
	}

	async #rememberWorkspace(path: string, cwd: string, ownsCheckout = false): Promise<void> {
		try {
			await this.#options.store.rememberActiveWorkspace(path, cwd, ownsCheckout);
		} catch (error) {
			this.#options.diagnostics?.warn("session.workspace.remember_failed", {
				error: String(error),
			});
		}
	}

	async cleanupArchivedWorkspace(sessionId: string): Promise<void> {
		const summary = await this.#options.store.find(sessionId).catch((error) => {
			this.#options.diagnostics?.warn("session.workspace.cleanup_failed", {
				sessionId,
				error: String(error),
			});
			return null;
		});
		if (summary) await this.#cleanupArchived(summary);
	}

	#cleanupArchived({ id, path }: SessionSummary): Promise<OwnedWorktreeOutcome | undefined> {
		return this.#enqueue(id, async () =>
			this.#cleanupOwnedWorkspace(id, await this.#options.store.readOwnedWorkspace(path), path),
		);
	}

	/** What still needs a worktree, on this server or on a PC, apart from its own conversation. */
	async workspaceUser(worktree: ProjectFolder, sessionId: string): Promise<string | undefined> {
		// A conversation missing from a partial list could be the one that is open here.
		const { sessions, skippedProjects } = await this.#options.store.list({ requireComplete: true });
		if (skippedProjects > 0) return "not every conversation could be read";
		const archived = new Set(this.#options.archivedSessionIds?.());
		const isInside = ({ cwd, target }: SessionSummary) =>
			typeof worktree === "string"
				? pathIsInside(worktree, cwd)
				: target !== undefined && `${folderKey(target)}\\`.startsWith(`${folderKey(worktree)}\\`);
		const others = [...sessions, ...this.liveSessions()].filter(
			(session) => session.id !== sessionId && isInside(session),
		);
		// On a PC a conversation cannot move to another folder, so an archived one needs its own too.
		if (others.some(({ id }) => typeof worktree !== "string" || !archived.has(id)))
			return "another conversation uses it";
		for (const other of others) {
			if (this.#entries.has(other.id) || (await this.#pool.probeSession(other.cwd, other.id)))
				return "the agent of another conversation still runs in it";
		}
		if (typeof worktree !== "string") return undefined;
		const service = this.#options.services
			?.list()
			.find((entry) => entry.finishedAt === undefined && pathIsInside(worktree, entry.cwd));
		return service && `the service ${service.name} runs in it`;
	}

	async #cleanupOwnedWorkspace(
		sessionId: string,
		workspace: OwnedWorkspace | undefined,
		archivedPath?: string,
	): Promise<OwnedWorktreeOutcome | undefined> {
		if (!workspace) return undefined;
		const fields = { sessionId, path: workspace.cwd };
		try {
			const outcome = await removeOwnedWorktreeIfSafe(
				workspace,
				async (cwd) => {
					if (archivedPath) {
						if (!this.#options.archivedSessionIds?.().includes(sessionId))
							return "its conversation is not archived";
						if (this.isBusy(sessionId)) return "its conversation is still working";
					}
					return this.workspaceUser(cwd, sessionId);
				},
				async (cwd) => {
					if (archivedPath) await this.#detachNow(sessionId, "owned worktree archived");
					// Also finds a host that outlived a restart, and throws when it is busy or silent.
					await this.#pool.closeIdleSessionForHandoff(cwd, sessionId);
					const agents = this.#pool
						.hosts()
						.some((host) => pathIsInside(cwd, host.cwd) && host.sessionKeys.length > 0);
					if (agents) return "an agent still runs in it";
					await this.#options.store.rememberWorkspacesIn((path) => pathIsInside(cwd, path));
					return undefined;
				},
				archivedPath
					? async () => {
							const { owned: _owned, claimedAt: _claimedAt, ...unowned } = workspace;
							await this.#options.store.setActiveCwd(archivedPath, unowned);
						}
					: undefined,
			);
			const reason = outcome.status === "kept" ? outcome.reason : undefined;
			if (reason !== undefined && this.#keptWorkspaces.get(sessionId) !== reason)
				this.#options.diagnostics?.info("session.workspace.kept", { ...fields, reason });
			if (outcome.status === "removed")
				this.#options.diagnostics?.info("session.workspace.removed", fields);
			if (reason === undefined) this.#keptWorkspaces.delete(sessionId);
			else this.#keptWorkspaces.set(sessionId, reason);
			return outcome;
		} catch (error) {
			this.#options.diagnostics?.warn("session.workspace.cleanup_failed", {
				...fields,
				error: String(error),
			});
			return undefined;
		}
	}

	#assertWorkspaceIdle(entry: Entry | undefined): void {
		if (this.#isWorking(entry))
			throw new MicaError("invalid_state", "wait for the session to finish working");
	}

	async #switchWorkspaceNow(
		summary: SessionSummary,
		target: ActiveWorkspace,
		boundary?: { entry: Entry; leaf: string },
	): Promise<SessionSummary> {
		const { cwd } = target;
		const sessionId = summary.id;
		if (cwd === summary.cwd) return summary;
		const owned = await this.#options.store.readOwnedWorkspace(summary.path);
		const previous = this.#entries.get(sessionId);
		if (boundary && boundary.entry !== previous)
			throw new MicaError("invalid_state", "the source agent changed before the worktree switch");
		if (previous) {
			if (!boundary) this.#assertWorkspaceIdle(previous);
			previous.transitioning = true;
			try {
				await previous.settlement;
				await previous.runner.closeForHandoff();
			} catch (error) {
				previous.transitioning = false;
				throw error;
			}
			this.#entries.delete(sessionId);
			await this.#pool.releaseSession(previous.cwd, previous.hostSessionKey, true);
		} else {
			await this.#pool.closeIdleSessionForHandoff(summary.cwd, sessionId);
		}
		const leaf = boundary?.leaf ?? previous?.runner.activeTreeLeafId;
		let path = summary.path;
		try {
			await this.#attachNow(sessionId, {
				cwd,
				leaf,
				commit: async (sessionPath) => {
					await this.#options.store.setActiveCwd(sessionPath, target);
					path = sessionPath;
				},
			});
		} catch (error) {
			if (this.#pool.isHeld(sessionId, cwd)) {
				throw new MicaError(
					"agent_unavailable",
					"Could not confirm the target agent closed. The session checkout was not changed.",
					{ cause: error, retryable: true },
				);
			}
			if (previous) {
				try {
					await this.#attachNow(sessionId, { cwd: summary.cwd, leaf });
				} catch (cause) {
					throw new MicaError(
						"agent_unavailable",
						"The checkout switch failed and the original agent could not reopen.",
						{ cause, retryable: true },
					);
				}
			}
			throw error;
		}
		const { worktree: _previousWorktree, ...base } = summary;
		const switched = (await this.#options.store.findByPath(path).catch(() => null)) ?? {
			...base,
			path,
			cwd,
			repoRoot: target.repoRoot,
			workspaceOriginCwd: summary.workspaceOriginCwd ?? summary.cwd,
		};
		const cleared = [...(this.#fileStatuses.get(sessionId)?.keys() ?? [])];
		this.#fileStatuses.delete(sessionId);
		this.#snapshots.forget(sessionId);
		if (cleared.length > 0)
			this.#options.onSessionEvent(sessionId, { type: "files.status", changes: [], cleared });
		this.#announce({ type: "session.upsert", session: switched });
		const replacement = this.#entries.get(sessionId);
		if (replacement && !boundary) replacement.transitioning = false;
		await this.#cleanupOwnedWorkspace(sessionId, owned);
		return switched;
	}

	/** Hold back a turn that would go on by itself, while no agent is there to be stopped. */
	cancelContinuation(sessionId: string): boolean {
		const recovery = this.#recoveries.get(sessionId);
		if (recovery) {
			recovery.cancelled = true;
			if (recovery.timer) {
				clearTimeout(recovery.timer);
				this.#recoveries.delete(sessionId);
				void this.#endRecovery(sessionId);
				return true;
			}
			return this.get(sessionId) === null;
		}
		const continuation = this.#workspaceContinuations.get(sessionId);
		if (!continuation) return false;
		continuation.cancelled = true;
		return true;
	}

	#continueInWorkspace(
		entry: Entry,
		summary: SessionSummary,
		target: ActiveWorkspace,
		leaf: string,
	): void {
		const sessionId = entry.sessionId;
		if (this.#entries.get(sessionId) !== entry) return;
		entry.transitioning = true;
		const continuation = { cancelled: false };
		this.#workspaceContinuations.set(sessionId, continuation);
		let replacement: Entry | undefined;
		void this.withSessionOperation(sessionId, async () => {
			try {
				if (continuation.cancelled) {
					await entry.runner.abort();
					return;
				}
				await this.#enqueue(sessionId, () =>
					this.#switchWorkspaceNow(summary, target, { entry, leaf }),
				);
				replacement = this.#entries.get(sessionId);
				if (!replacement) throw new Error("agent is not attached after switching worktrees");
				this.#workspaceContinuations.delete(sessionId);
				if (continuation.cancelled) return;
				await replacement.runner.continueTurn();
			} catch (error) {
				if (this.#entries.get(sessionId) === entry && entry.runner.started)
					await entry.runner.abort().catch(() => undefined);
				this.#options.onSessionEvent(sessionId, {
					type: "session.error",
					error: toProtocolError(error),
				});
			} finally {
				this.#workspaceContinuations.delete(sessionId);
				entry.transitioning = false;
				if (replacement) replacement.transitioning = false;
			}
		});
	}

	#switchWorkspaceTool(sessionId: string): HostToolRegistration {
		return {
			name: "switch_worktree",
			description:
				"Use a checkout for this Code conversation. Pass a local branch to reuse its checkout or create one, or create a new branch from baseBranch (defaults to the fetched origin/<default>). The default branch means the main checkout. Use cwd only for a checkout that already exists. Call this tool alone before starting work in the other checkout. The same conversation continues there automatically.",
			parameters: {
				type: "object",
				properties: {
					cwd: { type: "string", description: "Absolute path to an existing checkout root" },
					branch: { type: "string", description: "Local branch to use or create" },
					baseBranch: {
						type: "string",
						description:
							"Base branch when creating a new branch; defaults to the fetched origin/<default>",
					},
				},
			},
			execute: async (input, signal, context) => {
				const selection = SessionWorkspaceSelectionSchema.parse(input);
				const entry = this.#entries.get(sessionId);
				if (
					!entry ||
					context?.agentId ||
					entry.transitioning ||
					entry.lastBackgroundWork ||
					entry.runner.hasBackgroundWork
				)
					throw new Error(
						"only the main agent can switch worktrees, with no background agent work running",
					);
				const summary = await this.#workspaceSession(sessionId);
				if (signal.aborted) throw new Error("worktree switch cancelled");
				const target = await this.#resolveWorkspace(summary, selection);
				if (signal.aborted) throw new Error("worktree switch cancelled");
				if (target.cwd === entry.cwd) return `Already working in ${entry.cwd}`;
				return {
					output: `Worktree switch requested for ${target.cwd}. Continue the task once attached there.`,
					handoff: (leaf) => this.#continueInWorkspace(entry, summary, target, leaf),
				};
			},
		};
	}
	/**
	 * Run `task` after anything already queued under `key`, and before anything
	 * queued after it.
	 *
	 * A rejection is swallowed on the chain, never on the caller's promise, so one
	 * failure cannot poison the key — which is what a single shared queue made so
	 * expensive to get wrong. The entry is dropped once it is the last one, so a
	 * key costs nothing once its work is done.
	 */
	#enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
		const previous = this.#queues.get(key) ?? Promise.resolve();
		const queued = previous.then(task, task);
		const settled = queued.then(
			() => undefined,
			() => undefined,
		);
		this.#queues.set(key, settled);
		void settled.then(() => {
			if (this.#queues.get(key) === settled) this.#queues.delete(key);
		});
		return queued;
	}

	/**
	 * Create a session in `cwd` and attach to it.
	 *
	 * Distinct from `attach` because there is no id yet: the id is whatever omp
	 * assigns, so it can only be read back *after* the child has created the
	 * session. That is why this cannot be expressed through the attach-by-id
	 * flow.
	 *
	 * Serialized per directory, which is where two creates can collide.
	 */
	async createSession(
		cwd: string,
		parentSessionPath?: string,
		experience: SessionExperience = "code",
		target?: ExecutionTarget,
		ownsCheckout = false,
		project?: AgentRunnerOptions["project"],
	): Promise<{ sessionId: string; path: string }> {
		// Keyed by directory: a create has no id yet, and two creates in one
		// directory are the pair that can race on that host's session cap.
		let parentLeaf: string | null | undefined;
		if (parentSessionPath) {
			const parent = await this.#options.store.findByPath(parentSessionPath);
			if (!parent) throw new MicaError("session_not_found", "parent session not found");
			experience = parent.experience ?? "code";
			cwd ||= parent.cwd;
			target ??= parent.target;
			// The copy starts on the file's last entry, which after a branch or rewind is not where the parent is.
			const live = this.#entries.get(parent.id)?.runner.activeTreeLeafId;
			parentLeaf = live !== undefined ? live : this.#options.preferences?.sessionLeaf(parent.id);
		}
		let pc: AgentRunnerOptions["pc"];
		if (target) {
			if (experience !== "code" || !this.#options.pc?.host(target.deviceId))
				throw new MicaError("invalid_request", `${target.deviceName} is not connected`);
			pc = this.#pcContext(target);
			// The agent host needs a directory of its own on this machine; the work happens on the PC.
			cwd = resolve(
				this.#options.agentDir,
				".mica",
				"pc",
				createHash("sha256").update(target.deviceId).digest("hex").slice(0, 16),
			);
			await mkdir(cwd, { recursive: true });
		} else if (experience === "chat") {
			cwd = resolve(this.#options.agentDir, ".mica", "chat");
			await mkdir(cwd, { recursive: true });
		} else if (project && !cwd) {
			// All its folders are on a PC. Not the project's own folder, which it can outlive.
			cwd = resolve(this.#options.agentDir, ".mica", "projects");
			await mkdir(cwd, { recursive: true });
		} else if (!isAbsolute(cwd)) {
			throw new MicaError("invalid_request", "cwd must be an absolute path");
		}
		return this.#enqueue(`cwd:${cwd}`, () =>
			this.#createNow(cwd, parentSessionPath, experience, pc, parentLeaf, ownsCheckout, project),
		);
	}

	async resolvePlanApproval(
		sessionId: string,
		approvalId: string,
		decision: PlanDecision,
	): Promise<PlanState> {
		return this.withSessionOperation(sessionId, async () => {
			const pending = this.#options.plan.getPendingApproval(sessionId);
			if (!pending || pending.approvalId !== approvalId) {
				throw new MicaError("invalid_state", "this draft has been replaced or discarded");
			}
			if (decision.decision === "reject") {
				this.#options.plan.resolve(sessionId, approvalId, decision);
				return this.#options.plan.stateFor(sessionId, true);
			}
			const runner = this.get(sessionId) ?? (await this.attach(sessionId));
			this.assertCommandAllowed(sessionId, runner);
			const state = await runner.getState();
			if (
				state.isStreaming ||
				state.isCompacting ||
				state.queuedMessageCount > 0 ||
				sessionHasBackgroundWork(state) ||
				runner.isStreaming ||
				runner.hasBackgroundWork
			) {
				throw new MicaError(
					"invalid_state",
					"this session is working; wait or stop it before starting the draft",
					{ retryable: true },
				);
			}
			const latest = this.#options.plan.getPendingApproval(sessionId);
			if (latest?.approvalId !== approvalId) {
				throw new MicaError("invalid_state", "this draft has been replaced or discarded");
			}
			if (decision.decision !== "approve") {
				if (decision.feedback?.trim()) {
					await this.captureBeforePrompt(sessionId);
					await runner.prompt(decision.feedback);
				}
				return this.#options.plan.stateFor(sessionId, true);
			}
			const content = decision.editedContent ?? pending.planContent;
			if (!content.trim()) throw new MicaError("invalid_request", "the plan cannot be empty");
			const previousMode = this.#options.plan.stateFor(sessionId).mode;
			if (!this.#options.plan.resolve(sessionId, approvalId, decision)) {
				throw new MicaError("invalid_state", "this draft has been replaced or discarded");
			}
			try {
				await this.#startPlanExecution(
					sessionId,
					{ approvalId, title: pending.title, content },
					decision,
				);
			} catch (error) {
				if (!this.#options.plan.getPendingApproval(sessionId)) {
					this.#options.plan.restoreApproval(sessionId, pending);
					this.#options.plan.setMode(sessionId, previousMode);
					await this.syncHostTools(sessionId).catch(() => undefined);
				}
				throw error;
			}
			return this.#options.plan.stateFor(sessionId, true);
		});
	}

	async #startPlanExecution(
		planningSessionId: string,
		plan: { approvalId: string; title: string; content: string },
		decision: Extract<PlanDecision, { decision: "approve" }>,
	): Promise<void> {
		const planning = this.#entries.get(planningSessionId);
		if (!planning) {
			throw new MicaError("internal", "the planning session detached before its plan could start");
		}
		if (planning.transitioning) {
			throw new MicaError("invalid_state", "this plan is already changing sessions");
		}
		const runner = planning.runner;
		planning.transitioning = true;
		planning.lastUsedAt = this.#clock();
		planLog(this.#options.log, "supervisor plan execution protected", {
			planningSessionId,
			approvalId: plan.approvalId,
		});
		planLog(this.#options.log, "supervisor plan execution dispatch", {
			planningSessionId,
			approvalId: plan.approvalId,
			preserveContext: decision.preserveContext ?? true,
			compactBeforeExecute: decision.compactBeforeExecute ?? false,
			executionModelRole: decision.executionModelRole ?? null,
			planLength: plan.content.length,
		});

		let executionSessionId = planningSessionId;
		let executionSessionPath = planning.sessionPath;
		let handedOff = false;
		let browserHandoff = false;

		try {
			await runner.setPlanning(false);

			if (decision.executionModelRole !== undefined) {
				await this.#applyExecutionModel(planning.cwd, runner, decision.executionModelRole);
			}

			if (decision.preserveContext === false) {
				const created = await runner.newSession(undefined, async (state) => {
					if (!state.sessionPath) {
						throw new MicaError("invalid_state", "omp created an execution session with no file");
					}
					executionSessionId = await this.#handoffRunner(planningSessionId, runner, {
						executionSessionId: state.sessionId,
						executionSessionPath: state.sessionPath,
						title: plan.title,
					});
					browserHandoff = true;
					executionSessionPath = state.sessionPath;
					handedOff = true;
				});
				if (created.cancelled || !created.state) {
					throw new MicaError(
						"invalid_state",
						"omp declined to start the execution session; try approving again",
						{ retryable: true },
					);
				}
			} else if (decision.compactBeforeExecute === true) {
				// Only meaningful with the context kept: a fresh session has nothing to
				// summarize, which is why this is not reachable from the branch above.
				await runner.compact();
			}

			await this.#writeExecutionPlan(executionSessionPath, plan.content);
			this.#options.plan.setMode(planningSessionId, "none");
			this.#options.plan.setMode(executionSessionId, "none");
			await this.syncHostTools(executionSessionId);

			/*
			 * The handoff callback runs inside the runner transaction, after the
			 * supervisor has installed the new identity and before buffered events drain.
			 */
			if (handedOff) {
				const executionTitle = plan.title?.trim();
				if (executionTitle) {
					await runner
						.rename(executionTitle)
						.then((result) => {
							if (result.applied && result.title) {
								this.noteTitle(executionSessionId, result.title);
							}
						})
						.catch((error: unknown) => {
							planLog(this.#options.log, "supervisor execution title persistence failed", {
								executionSessionId,
								error: String(error),
							});
						});
				}
			}
			this.#announce({
				type: "plan.execution.started",
				planningSessionId,
				approvalId: plan.approvalId,
				executionSessionId,
				executionSessionPath,
				planFilePath: EXECUTION_PLAN_LOCAL_PATH,
			});

			planLog(this.#options.log, "supervisor plan execution started", {
				planningSessionId,
				approvalId: plan.approvalId,
				executionSessionId,
				executionSessionChanged: executionSessionId !== planningSessionId,
			});

			await this.captureBeforePrompt(executionSessionId);
			await runner.prompt(
				`Implement the agreed plan below. Adapt implementation details when evidence warrants it, and ask before material scope changes. The plan is also saved at the absolute filesystem path \`${resolve(executionPlanPath(executionSessionPath))}\` for rereading.\n\n${plan.content}`,
			);
		} catch (error) {
			const failureSessionId =
				this.#entryFor(runner)?.sessionId ??
				(browserHandoff ? executionSessionId : planningSessionId);
			if (
				failureSessionId !== planningSessionId &&
				!this.#options.plan.getPendingApproval(failureSessionId)
			) {
				this.#options.plan.setMode(failureSessionId, "none");
			}
			const protocolError = toProtocolError(error);
			this.#options.onSessionEvent(failureSessionId, {
				type: "session.error",
				error: { ...protocolError, retryable: true },
			});
			planLog(this.#options.log, "supervisor plan execution failed", {
				planningSessionId,
				approvalId: plan.approvalId,
				error: protocolError.message,
			});
			throw error;
		} finally {
			/*
			 * By identity, not by id. The handoff re-keys the entry to the execution
			 * session, and `executionSessionId` is only assigned once that returns — so
			 * a failure partway through left this looking up a key that no longer
			 * existed, and `transitioning` stayed set. That flag blocks detach,
			 * eviction, the idle sweep and every command, so the child was pinned in
			 * memory for the life of the process.
			 */
			const current = this.#entryFor(runner);
			if (current) {
				current.transitioning = false;
				current.lastUsedAt = this.#clock();
				this.#pool.markBusy(
					current.cwd,
					current.hostSessionKey,
					this.#needsHost(current.sessionId),
				);
			}
		}
	}

	/**
	 * Delete a session: stop its child, remove its files, tell every client.
	 *
	 * Queued on the same chain as attach and create, which is what makes it safe. The
	 * dangerous interleaving is an attach landing between "stop the child" and "remove
	 * the files" — that would spawn a child pointed at a transcript about to vanish,
	 * leaving an orphan process writing to a deleted path. Sharing the queue means no
	 * attach can run inside this at all.
	 *
	 * A session mid-turn is **refused** rather than killed. It is the same rule
	 * eviction and detach already follow, for the same reason: the agent is doing work
	 * someone is waiting on, and omp is actively appending to the file being removed.
	 * Aborting first is one extra click and it is a click the user should make.
	 */
	async deleteSession(sessionId: string): Promise<void> {
		return this.#enqueue(sessionId, () => this.#deleteNow(sessionId));
	}

	async #deleteNow(sessionId: string): Promise<void> {
		if (this.isBusy(sessionId)) {
			throw new MicaError(
				"invalid_state",
				"this session is working; stop the turn before deleting it",
				{ retryable: true },
			);
		}

		/*
		 * Resolve the summary before stopping anything. A session that is not attached
		 * in this server may still be held by a warm host left by an earlier server.
		 */
		const entry = this.#entries.get(sessionId);
		const summary = await this.#options.store.find(sessionId);
		if (
			!entry &&
			summary &&
			(this.#pool.isHeld(sessionId) || (await this.#pool.probeSession(summary.cwd, sessionId)))
		) {
			throw new MicaError("invalid_state", `session ${sessionId} is held by a live agent host`, {
				retryable: true,
			});
		}

		if (!summary && !entry) {
			throw new MicaError("session_not_found", `no session with id ${sessionId}`);
		}
		await this.#options.browser?.releaseSession(sessionId);

		if (entry) {
			this.#entries.delete(sessionId);
			this.#snapshots.forget(sessionId);
			await entry.runner.stop().catch(() => undefined);
			await this.#pool.releaseSession(entry.cwd, entry.hostSessionKey, true);
		}
		this.#options.plan.forget(sessionId);

		this.#fileStatuses.delete(sessionId);

		const owned = summary ? await this.#options.store.readOwnedWorkspace(summary.path) : undefined;
		let recoveredIds: string[] = [];
		if (summary) {
			/*
			 * What a helper leaves behind goes with the conversation that started it: a
			 * session file of its own, and the extension's scratch directory holding the
			 * transcript the panel reads. Neither is reachable once the conversation is
			 * gone, so leaving them is leaving litter nobody can find.
			 *
			 * The helpers are looked up first, because they are found by the path in
			 * their own headers and the delete removes the file that path names.
			 */
			const helpers = await this.#options.store
				.helperTranscriptsOf(summary.path)
				.catch((error: unknown) => {
					/*
					 * The scan cannot throw today. If a later change makes it, the delete
					 * still has to finish, and a helper left behind has to be said out loud
					 * rather than lost between two lines of code.
					 */
					this.#options.diagnostics?.warn("session.delete.helpers.unreadable", {
						sessionId,
						error: String(error),
					});
					return [] as string[];
				});
			if (this.#options.turns) {
				recoveredIds = (await readEntries(summary.path)).flatMap((entry) => {
					if (entry.type !== "custom" || entry.customType !== "subagents:usage") return [];
					const data = entry.data as { requestId?: unknown; rootSessionId?: unknown } | undefined;
					return typeof data?.requestId === "string" &&
						(data.rootSessionId === undefined || data.rootSessionId === sessionId)
						? [data.requestId]
						: [];
				});
			}
			const removed = await deleteConversation({
				sessionsRoot: this.#options.store.deletionRoots,
				summary,
				helpers,
				usagePath: deletedSessionsPath(this.#options.agentDir),
			});
			if (removed.helpersKept > 0 || removed.scratchKept) {
				this.#options.diagnostics?.info("session.delete.leftovers", {
					sessionId,
					deleted: removed.helpersDeleted,
					// Kept because the helper file could not be removed.
					kept: removed.helpersKept,
					// True when the extension's scratch directory could not be removed.
					scratchKept: removed.scratchKept,
				});
			}
		}
		const removedPath = summary?.path ?? entry?.sessionPath;
		if (removedPath && (!summary || !this.#options.store.isWritable(removedPath))) {
			await this.#options.store.removeGitHubLinksForPath(removedPath).catch(() => {
				this.#options.diagnostics?.warn("session.delete.github_cleanup_failed", { sessionId });
			});
		}
		try {
			await this.#options.artifactShares?.forgetSession(sessionId);
		} catch (cause) {
			this.#options.diagnostics?.warn("session.delete.artifact_cleanup_failed", {
				sessionId,
				reason: cause instanceof Error ? cause.message : String(cause),
			});
		}
		try {
			await this.#options.turns?.noteSessionDeleted(sessionId, recoveredIds);
		} catch (cause) {
			// The transcript is already gone, so clients must still hear about the removal.
			this.#options.diagnostics?.warn("session.delete.usage_cleanup_failed", {
				sessionId,
				reason: cause instanceof Error ? cause.message : String(cause),
			});
		}
		await this.#cleanupOwnedWorkspace(sessionId, owned);
		this.#announce({ type: "session.removed", sessionId });
	}

	/**
	 * Get a host, and make a failure to get one look the same to every client.
	 *
	 * Two things have to happen when no host can be had, and neither is optional.
	 *
	 * The error has to be `agent_unavailable`. A client shows a retryable notice
	 * for that code and an internal error for anything else, so a pool that
	 * throws a bare `Error` would report a recoverable condition as a bug. The
	 * pool already uses this code for the failures it knows about, such as an
	 * exhausted connect retry or a restart cooldown. This covers the rest,
	 * including an externally supplied pool whose own seams throw.
	 *
	 * A named session has to be announced as failed. Attaching is not private to
	 * the caller: other clients are watching that session in their sidebar, and
	 * under omp a child that would not spawn was broadcast to all of them. The
	 * announcement moved when spawning became acquiring, and it has to move with
	 * it or every other client sits on a session that says it is starting.
	 */
	async #acquireHost(cwd: string, hostSessionKey: string, sessionId?: string): Promise<HostLease> {
		try {
			return await this.#pool.acquire(cwd, hostSessionKey);
		} catch (cause) {
			const reason = cause instanceof Error ? cause.message : String(cause);
			this.#options.diagnostics?.error("session.host.acquire_failed", {
				...(sessionId !== undefined ? { sessionId } : {}),
				errorMessage: reason,
			});
			if (sessionId !== undefined) {
				this.#announce({
					type: "session.attachment",
					sessionId,
					attachment: "failed",
					reason,
				});
			}
			// A MicaError already carries a code a client can act on, so it
			// passes through untouched rather than being reworded.
			if (cause instanceof MicaError) throw cause;
			throw new MicaError("agent_unavailable", `no agent host for ${cwd}: ${reason}`, {
				retryable: true,
				cause,
			});
		}
	}

	async #createNow(
		cwd: string,
		parentSessionPath?: string,
		experience: SessionExperience = "code",
		pc?: AgentRunnerOptions["pc"],
		initialLeafId?: string | null,
		ownsCheckout = false,
		project?: AgentRunnerOptions["project"],
	): Promise<{ sessionId: string; path: string }> {
		this.#options.diagnostics?.info("session.create.start", {
			parentSessionProvided: parentSessionPath !== undefined,
		});

		this.#counter += 1;
		const hostSessionKey = `create_${this.#clock().toString(36)}_${this.#counter}`;
		// Read before the host is acquired, because a failure in between would hold it for good.
		const modelRoles = (await this.#options.getModelRoles?.(cwd)) ?? [];
		const trustAnswers = this.#trustAnswers;
		const trust = await this.#projectTrustFor(cwd, experience, pc);
		const host = await this.#acquireHost(cwd, hostSessionKey);
		this.#reconcileHostOwnership();
		let entry: Entry | undefined;
		const runner = new AgentRunner({
			cwd,
			experience,
			...(pc ? { pc } : {}),
			...projectOptions(project),
			...trust,
			modelRoles,
			getModelRoles: () => this.#options.getModelRoles?.(cwd) ?? Promise.resolve([]),
			host: host.session(hostSessionKey),
			...(parentSessionPath !== undefined ? { parentSessionPath } : {}),
			...(initialLeafId !== undefined ? { initialLeafId } : {}),
			diagnostics: this.#options.diagnostics,
			...(this.#options.model !== undefined ? { model: this.#options.model } : {}),
			...(this.#options.generateTitle ? { generateTitle: this.#options.generateTitle } : {}),
			customTools: this.#registeredHostToolsFor(hostSessionKey, cwd, experience, pc, project),
			planning: false,
			approvalGate: true,
			onApprovalRequest: (request) =>
				this.#options.approvals.request({
					sessionId: entry?.sessionId ?? hostSessionKey,
					toolName: request.toolName,
					toolInput: request.input,
					...(request.scope === undefined ? {} : { scope: request.scope }),
					...(request.effectiveOperation === undefined
						? {}
						: { effectiveOperation: request.effectiveOperation }),
					...(request.version === undefined ? {} : { version: request.version }),
					...(request.preview === undefined ? {} : { preview: request.preview }),
				}),
			onEvent: (event) => {
				if (entry) this.#onSessionEvent(entry, event);
			},
			onLeafChange: (leafId) => {
				if (entry) this.#rememberLeaf(entry.sessionId, leafId);
			},
		});

		try {
			await runner.start();
			const state = await runner.getState();
			if (!state.sessionPath) {
				throw new MicaError("invalid_state", "host created a session with no file path");
			}
			const sessionId = state.sessionId;
			if (!pc && experience === "code")
				await this.#rememberWorkspace(state.sessionPath, cwd, ownsCheckout);
			const now = this.#clock();
			entry = {
				sessionId,
				hostSessionKey,
				runner,
				host,
				sessionPath: state.sessionPath,
				cwd,
				createdAt: now,
				transitioning: false,
				busy: false,
				lastUsedAt: now,
				attachment: "attached",
			};
			this.#entries.set(sessionId, entry);
			if (initialLeafId !== undefined) this.#rememberLeaf(sessionId, runner.activeTreeLeafId);
			this.#pool.rekeySession(cwd, hostSessionKey, sessionId);
			await runner.setCustomTools(this.#hostToolsFor(sessionId, cwd));
			runner.setDeathHandler((dead, reason) => {
				void this.#onRunnerDied(entry?.sessionId ?? sessionId, dead, reason);
			});

			const configured =
				this.#options.model === undefined
					? await this.#options.getConfiguredDefaultModel?.(cwd)
					: undefined;
			if (configured) {
				await runner.setModel(configured.model.provider, configured.model.id, {
					...(configured.thinkingLevel !== undefined
						? { thinkingLevel: configured.thinkingLevel }
						: {}),
				});
			}

			this.#announce({
				type: "session.upsert",
				session: {
					id: sessionId,
					path: state.sessionPath,
					experience,
					...(pc ? { target: targetOf(pc) } : {}),
					cwd,
					createdAt: now,
					modifiedAt: now,
					messageCount: state.messageCount,
					sizeBytes: 0,
					...(parentSessionPath ? { parentSessionPath } : {}),
				},
			});
			this.#announce({ type: "session.attachment", sessionId, attachment: "attached" });
			this.#options.diagnostics?.info("session.create.ready", {
				sessionId,
				messageCount: state.messageCount,
				parentSessionProvided: parentSessionPath !== undefined,
			});
			this.#options.turns?.noteAttached(sessionId, runner);
			if (trustAnswers !== this.#trustAnswers) void this.#applyProjectTrust(entry);
			return { sessionId, path: state.sessionPath };
		} catch (error) {
			this.#options.diagnostics?.error("session.create.failed", {
				errorMessage: error instanceof Error ? error.message : String(error),
			});
			if (entry && this.#entries.get(entry.sessionId) === entry) {
				await this.#options.browser?.releaseSession(entry.sessionId);
				this.#entries.delete(entry.sessionId);
				this.#options.plan.forget(entry.sessionId);
			}
			await runner.stop().catch(() => undefined);
			await this.#pool.releaseSession(cwd, hostSessionKey, true);
			throw error;
		} finally {
			this.#pool.markOpened(cwd, hostSessionKey);
		}
	}

	/** The entry holding this runner, found by identity rather than by id. */
	#entryFor(runner: AgentRunner): Entry | undefined {
		for (const entry of this.#entries.values()) {
			if (entry.runner === runner) return entry;
		}
		return undefined;
	}

	async #attachNow(
		sessionId: string,
		workspace?: {
			cwd: string;
			leaf: string | null | undefined;
			commit?: (path: string) => Promise<void>;
		},
	): Promise<AgentRunner> {
		const attachStartedAt = this.#clock();
		this.#options.diagnostics?.info("session.attach.start", { sessionId });
		this.#reconcileHostOwnership();
		const existing = this.#entries.get(sessionId);
		if (existing?.runner.started) {
			existing.lastUsedAt = this.#clock();
			this.#options.diagnostics?.debug("session.attach.reuse", { sessionId });
			return existing.runner;
		}
		if (existing) {
			this.#options.diagnostics?.debug("session.attach.replace_dead", { sessionId });
			this.#entries.delete(sessionId);
			await this.#options.browser?.releaseSession(sessionId);
			await existing.runner.stop().catch(() => undefined);
			await this.#pool.releaseSession(existing.cwd, existing.hostSessionKey, true);
		}

		const saved = await this.#options.store.find(sessionId);
		const summary = workspace && saved ? { ...saved, cwd: workspace.cwd } : saved;
		if (saved?.workspaceOriginCwd && !workspace?.commit)
			await this.#options.store.validateWorkspaceAttachment(saved, workspace?.cwd ?? saved.cwd);
		if (!summary) {
			this.#options.diagnostics?.warn("session.attach.not_found", { sessionId });
			throw new MicaError("session_not_found", `no session with id ${sessionId}`);
		}

		/*
		 * Refuse before spawning anything, and say so plainly.
		 *
		 * A conversation in a read-only root cannot be continued: base Pi will not
		 * open a transcript whose first line is omp's title slot. Attaching used to
		 * start a host, wait for it to fail, and report `agent_unavailable` marked
		 * retryable, which offered the reader a Try again that could never work.
		 */
		/*
		 * A conversation from before the move is copied into the writable root
		 * before the host sees it, because base Pi will not open a transcript whose
		 * first line is omp's title slot. The original is left exactly as it is, and
		 * the copy keeps the same id, so nothing has to learn a new one.
		 */
		let sessionPath = summary.path;
		if (!this.#options.store.isWritable(sessionPath)) {
			sessionPath = await this.#options.store.importForContinuation(sessionPath);
			this.#options.diagnostics?.info("session.attach.imported", { sessionId });
		}

		if (this.#pool.isHeld(sessionId) && !this.#pool.isHeld(sessionId, summary.cwd))
			throw new MicaError("invalid_state", "another checkout still holds this session");
		const modelRoles = (await this.#options.getModelRoles?.(summary.cwd)) ?? [];
		const pc = summary.target && this.#pcContext(summary.target);
		const trustAnswers = this.#trustAnswers;
		const trust = await this.#projectTrustFor(summary.cwd, summary.experience ?? "code", pc);
		const acquireStartedAt = this.#clock();
		const host = await this.#acquireHost(summary.cwd, sessionId, sessionId);
		const acquiredMs = this.#clock() - acquireStartedAt;
		this.#reconcileHostOwnership();
		const storedLeaf =
			workspace?.leaf === undefined
				? this.#options.preferences?.sessionLeaf(sessionId)
				: workspace.leaf;
		let entry: Entry;
		const project = this.#options.projects?.contextFor(sessionId);
		const runnerOptions: AgentRunnerOptions = {
			cwd: summary.cwd,
			experience: summary.experience ?? "code",
			...(pc ? { pc } : {}),
			...projectOptions(project),
			...trust,
			modelRoles,
			getModelRoles: () => this.#options.getModelRoles?.(summary.cwd) ?? Promise.resolve([]),
			host: host.session(sessionId),
			sessionPath,
			diagnostics: this.#options.diagnostics,
			...(this.#options.generateTitle ? { generateTitle: this.#options.generateTitle } : {}),
			customTools: this.#registeredHostToolsFor(
				sessionId,
				summary.cwd,
				summary.experience ?? "code",
				pc,
				project,
			),
			planning: this.#options.plan.isPlanning(sessionId),
			approvalGate: true,
			onApprovalRequest: (request) =>
				this.#options.approvals.request({
					sessionId: entry.sessionId,
					toolName: request.toolName,
					toolInput: request.input,
					...(request.scope === undefined ? {} : { scope: request.scope }),
					...(request.effectiveOperation === undefined
						? {}
						: { effectiveOperation: request.effectiveOperation }),
					...(request.version === undefined ? {} : { version: request.version }),
					...(request.preview === undefined ? {} : { preview: request.preview }),
				}),
			onEvent: (event) => {
				if (!workspace?.commit || this.#entries.get(sessionId) === entry)
					this.#onSessionEvent(entry, event);
			},
			onLeafChange: (leafId) => {
				if (!workspace?.commit || this.#entries.get(sessionId) === entry)
					this.#rememberLeaf(entry.sessionId, leafId);
			},
			/*
			 * Read before the child opens, because opening reports the newest entry and
			 * would overwrite what we are about to restore.
			 */
			...(storedLeaf === undefined ? {} : { initialLeafId: storedLeaf }),
			onLeafUnavailable: () => {
				if (!workspace?.commit) this.#rememberLeaf(entry.sessionId, undefined);
			},
		};
		const runner = new AgentRunner(runnerOptions);
		entry = {
			sessionId,
			hostSessionKey: sessionId,
			runner,
			host,
			sessionPath,
			cwd: summary.cwd,
			createdAt: summary.createdAt,
			transitioning: workspace?.commit !== undefined,
			busy: false,
			lastUsedAt: this.#clock(),
			attachment: "attached",
		};

		// Registered before start so events arriving during startup find their entry.
		// A replacement owns the session, so an older death check must stay silent.
		this.#pendingDeaths.delete(sessionId);
		if (!workspace?.commit) this.#entries.set(sessionId, entry);

		try {
			await runner.start();
			if (workspace?.commit && storedLeaf !== undefined && runner.activeTreeLeafId !== storedLeaf)
				throw new MicaError(
					"invalid_state",
					"could not restore the conversation in the new checkout",
				);
			await runner.setCustomTools(
				this.#hostToolsFor(
					sessionId,
					summary.cwd,
					undefined,
					runner.experience,
					runner.pc,
					runner.project,
				),
			);
			await runner.setPlanning(this.#options.plan.isPlanning(sessionId));
			if (workspace?.commit) {
				await workspace.commit(sessionPath);
				this.#entries.set(sessionId, entry);
				this.#rememberLeaf(sessionId, runner.activeTreeLeafId);
			} else if (!pc && summary.experience !== "chat" && !summary.workspaceOriginCwd) {
				await this.#rememberWorkspace(sessionPath, summary.cwd);
			}
			if (this.#operationQueues.has(sessionId))
				this.#pool.markBusy(entry.cwd, entry.hostSessionKey, true);
		} catch (error) {
			this.#options.diagnostics?.error("session.attach.start_failed", {
				sessionId,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
			if (this.#entries.get(sessionId) === entry) this.#entries.delete(sessionId);
			if (workspace?.commit) {
				await runner.closeForHandoff();
			} else {
				await this.#options.browser?.releaseSession(sessionId);
				await runner.stop().catch(() => undefined);
			}
			await this.#pool.releaseSession(summary.cwd, sessionId, true);
			if (!workspace?.commit)
				this.#announce({
					type: "session.attachment",
					sessionId,
					attachment: "failed",
					reason: error instanceof Error ? error.message : String(error),
				});
			throw error;
		} finally {
			// Also when a handoff could not be confirmed, which keeps the session but not the host.
			this.#pool.markOpened(entry.cwd, entry.hostSessionKey);
		}

		runner.setDeathHandler((dead, reason) => {
			void this.#onRunnerDied(entry.sessionId, dead, reason);
		});
		this.#options.turns?.noteAttached(sessionId, runner);
		if (trustAnswers !== this.#trustAnswers) void this.#applyProjectTrust(entry);
		this.#announce({ type: "session.attachment", sessionId, attachment: "attached" });
		/*
		 * Timed in parts. Finding a host and opening the session fail in different
		 * ways — a host that is full or being evicted against one that has stopped
		 * answering — and an attach that took a minute could not say which.
		 */
		this.#options.diagnostics?.info("session.attach.ready", {
			sessionId,
			durationMs: Math.round(this.#clock() - attachStartedAt),
			acquiredMs: Math.round(acquiredMs),
		});
		return runner;
	}

	/**
	 * Write down which branch a session reads, so it outlives the child that knows it.
	 *
	 * Called for every change, including back to `undefined` when a command appends and
	 * the newest entry is live again. A pointer left behind after an append would rewind
	 * past the work just done.
	 *
	 * The root, `null`, is not written down. It is only reachable by rewinding a session
	 * whose very first entry is a prompt, and none of the 432 session files on this
	 * machine start that way: a session opens with a model entry, so rewinding its first
	 * turn lands on that entry and stores a name like any other. Such a session still
	 * reads as empty while it is open, because the leaf is held in memory. It would come
	 * back after a restart, which is the behaviour every session had before this.
	 */
	#rememberLeaf(sessionId: string, leafId: string | null | undefined): void {
		const preferences = this.#options.preferences;
		if (!preferences) return;
		void preferences.setSessionLeaf(sessionId, leafId ?? undefined).catch((error: unknown) => {
			this.#options.diagnostics?.error("session.leaf.write_failed", {
				sessionId,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		});
	}

	/**
	 * A runner's child died.
	 *
	 * **Gated on the runner's identity, not the session id.** A death can surface long
	 * after the fact: `RpcClient.reapAfterOutputFailure` waits for the child to exit
	 * before rejecting the requests it captured, and by then this session may already
	 * have been detached and re-attached. Acting on the id alone would delete a healthy
	 * replacement entry *without stopping it* — orphaning a live agent, freeing a bridge
	 * token still in use, and denying approvals about to be answered. That is worse than
	 * the zombie this fixes.
	 *
	 * A late death that loses this check needs no cleanup: whatever replaced its runner
	 * already stopped it.
	 */
	async #onRunnerDied(sessionId: string, runner: AgentRunner, reason: string): Promise<void> {
		const entry = this.#entries.get(sessionId);
		if (!entry || entry.runner !== runner) return;

		// What was at work goes on in a new host, so nothing here says that its turn is over.
		const cutOff = runner.isStopping ? undefined : this.#options.interruptedWork?.get(sessionId);
		if (cutOff && !this.#stopped) {
			this.#options.diagnostics?.error("session.child.dead", { sessionId, reason, resumes: true });
			this.#settleTurn(entry);
			this.#options.approvals.denyAllFor(sessionId, "denied: the agent host went away");
			this.#options.asks.cancelAllFor(sessionId, "the agent host went away");
			this.#entries.delete(sessionId);
			const waitMs =
				cutOff.resumes > 0 ? this.#pool.restartWindowMs : this.#pool.restartWaitMs(entry.cwd);
			const released = this.#options.browser?.releaseSession(sessionId).catch(() => undefined);
			await Promise.all([
				this.#pool.releaseSession(entry.cwd, entry.hostSessionKey),
				this.resumeInterrupted(sessionId, cutOff, { died: reason, released, waitMs }),
			]);
			return;
		}

		this.#onSessionEvent(entry, { type: "agent.end" });
		this.#onSessionEvent(entry, { type: "turn.end" });
		this.#reportError(
			sessionId,
			`The agent stopped: ${reason}. Sending a message starts a fresh agent.`,
		);
		void this.#options.interruptedWork
			?.delete(sessionId)
			.catch(() => this.#resumeWriteFailed(sessionId));
		this.#pendingDeaths.set(sessionId, runner);
		this.#entries.delete(sessionId);
		await this.#options.browser?.releaseSession(sessionId);
		// A dead host keeps its record for the bounded lazy restart policy.
		await this.#pool.releaseSession(entry.cwd, entry.hostSessionKey);

		/*
		 * Only promise recovery if there is something to recover from.
		 *
		 * A file can still be unavailable when persistence fails before a child dies.
		 * `attach` resolves through `store.find`, which reads only disk, so every retry would fail
		 * with `session_not_found`. The session would quietly vanish from the sidebar. Say so
		 * instead.
		 */
		const onDisk = await this.#options.store.find(sessionId).catch(() => null);
		if (this.#pendingDeaths.get(sessionId) !== runner || this.#entries.has(sessionId)) return;
		this.#pendingDeaths.delete(sessionId);
		this.#options.diagnostics?.error("session.child.dead", {
			sessionId,
			reason,
			persisted: onDisk !== null,
		});
		this.#announce({
			type: "session.attachment",
			sessionId,
			attachment: "failed",
			reason: onDisk
				? `${reason}. Sending a message starts a fresh agent.`
				: `${reason}. This session was never saved, so it cannot be resumed.`,
		});
	}

	async detach(sessionId: string, reason?: string): Promise<void> {
		return this.#enqueue(sessionId, () => this.#detachNow(sessionId, reason));
	}

	/** For a task of `withSessionOperation`, which itself makes its session count as busy. */
	async detachInOperation(sessionId: string, reason: string): Promise<void> {
		return this.#enqueue(sessionId, () =>
			this.#detachNow(sessionId, reason, this.#isWorking(this.#entries.get(sessionId))),
		);
	}

	async #detachNow(
		sessionId: string,
		reason?: string,
		busy = this.isBusy(sessionId),
	): Promise<void> {
		const entry = this.#entries.get(sessionId);
		if (!entry) return;
		/*
		 * Never stop a child in the middle of a turn.
		 *
		 * Detaching calls `stop()`, which kills the process — so closing the last tab on
		 * a working session, or sweeping one that has just started, would abort the work
		 * and leave omp's file recording a turn that never finished. Eviction has always
		 * refused busy entries for this reason; detach did not, which made the same
		 * hazard reachable by simply navigating away.
		 *
		 * Leaving it attached is the safe end of the trade: the turn finishes, and the
		 * next sweep collects it once it goes quiet.
		 */
		if (entry.transitioning) {
			planLog(this.#options.log, "supervisor transition protected from detach", {
				sessionId,
				reason: reason ?? null,
			});
			this.#options.diagnostics?.warn("session.detach.skipped", {
				sessionId,
				reason: reason ?? null,
				transitioning: true,
			});
			return;
		}
		if (busy) {
			this.#options.diagnostics?.debug("session.detach.skipped", {
				sessionId,
				reason: reason ?? null,
				busy: entry.busy,
				streaming: entry.runner.isStreaming,
				backgroundWork: entry.runner.hasBackgroundWork,
			});
			return;
		}
		await this.#options.browser?.releaseSession(sessionId);
		this.#entries.delete(sessionId);
		// Release the session before an empty host is stopped.
		planLog(this.#options.log, "supervisor runner stopping", {
			sessionId,
			reason: reason ?? null,
		});
		this.#options.diagnostics?.info("session.detached", {
			sessionId,
			reason: reason ?? null,
		});
		await entry.runner.stop().catch(() => undefined);
		await this.#pool.releaseSession(entry.cwd, entry.hostSessionKey, true);
		this.#announce({
			type: "session.attachment",
			sessionId,
			attachment: "detached",
			...(reason ? { reason } : {}),
		});
	}

	/**
	 * Remove entries whose host session no longer belongs to the pool.
	 *
	 * The supervisor-installed eviction callback handles the normal path. A host
	 * pool owned by another lifecycle can evict a session without that callback,
	 * leaving this map with a runner whose host session was closed. Checking
	 * ownership around acquire prevents that stale runner from being reused.
	 */
	#reconcileHostOwnership(): void {
		for (const [sessionId, entry] of this.#entries) {
			if (this.isBusy(sessionId)) continue;
			if (this.#pool.isHeld(entry.hostSessionKey, entry.cwd)) continue;
			this.#entries.delete(sessionId);
			void this.#options.browser?.releaseSession(sessionId);
			void entry.runner.stop().catch(() => undefined);
			this.#announce({
				type: "session.attachment",
				sessionId,
				attachment: "evicted",
				reason: "made room for another host",
			});
		}
	}
	/** Remove idle entries when the pool evicts their now-empty host. */
	#onHostEvicted(host: HostInfo, sessionKeys: string[]): void {
		for (const hostSessionKey of sessionKeys) {
			const match = [...this.#entries.entries()].find(
				([, entry]) => entry.cwd === host.cwd && entry.hostSessionKey === hostSessionKey,
			);
			if (!match) continue;
			const [sessionId, entry] = match;
			if (this.isBusy(sessionId)) continue;
			this.#entries.delete(sessionId);
			void this.#options.browser?.releaseSession(sessionId);
			void entry.runner.stop().catch(() => undefined);
			this.#announce({
				type: "session.attachment",
				sessionId,
				attachment: "evicted",
				reason: "made room for another host",
			});
		}
	}
	#recordFileStatuses(
		sessionId: string,
		event: Extract<SessionEvent, { type: "files.status" }>,
	): void {
		let statuses = this.#fileStatuses.get(sessionId);
		if (!statuses) {
			statuses = new Map();
			this.#fileStatuses.set(sessionId, statuses);
		}
		for (const change of event.changes) statuses.set(change.path, change.status);
		for (const path of event.cleared) statuses.delete(path);
		if (statuses.size === 0) this.#fileStatuses.delete(sessionId);
	}

	/** Clear transient deletion badges once the turn has settled. */
	#clearDeletedStatuses(sessionId: string): void {
		const statuses = this.#fileStatuses.get(sessionId);
		if (!statuses) return;
		const cleared = [...statuses]
			.filter(([, status]) => status === "deleted")
			.map(([path]) => path);
		if (cleared.length === 0) return;
		for (const path of cleared) statuses.delete(path);
		if (statuses.size === 0) this.#fileStatuses.delete(sessionId);
		this.#options.onSessionEvent(sessionId, { type: "files.status", changes: [], cleared });
	}

	/**
	 * Track busy state off the live stream, then forward.
	 *
	 * `agent.start` / `agent.end` bracket a whole run including tool calls, so they
	 * are the correct fence for "do not evict this".
	 */
	#onSessionEvent(entry: Entry, event: SessionEvent): void {
		const sessionId = entry.sessionId;
		const current = this.#entries.get(sessionId) === entry;
		if (current) {
			if (event.type === "usage.request") {
				const recorded = this.#options.turns?.noteHelperSpend(sessionId, event);
				if (recorded) {
					void recorded.then(
						(added) => {
							if (added && this.#entries.get(sessionId) === entry)
								this.#options.onSessionEvent(sessionId, event);
						},
						() => undefined,
					);
					return;
				}
			} else if (event.type === "state") this.#options.turns?.noteHelperSpend(sessionId, event);
			if (
				event.type === "state" &&
				(event.state.backgroundAgentIds !== undefined ||
					event.state.backgroundMcpTaskCount !== undefined)
			) {
				const hadBackgroundWork = entry.lastBackgroundWork === true;
				entry.lastBackgroundWork = sessionHasBackgroundWork(event.state);
				this.#pool.markBusy(entry.cwd, entry.hostSessionKey, this.#needsHost(sessionId));
				if (
					hadBackgroundWork &&
					!entry.lastBackgroundWork &&
					!entry.busy &&
					!entry.runner.isStreaming
				) {
					this.#announceActivity(sessionId, false);
				}
				// Give a settled child a fresh grace period to deliver its completion notice.
				entry.lastUsedAt = this.#clock();
				if (entry.unwatchedAt !== undefined) entry.unwatchedAt = this.#clock();
			}
			if (event.type === "agent.start") {
				entry.busy = true;
				this.#pool.markBusy(entry.cwd, entry.hostSessionKey, true);
				entry.lastUsedAt = this.#clock();
				this.#announceActivity(sessionId, true);
				this.#options.turns?.noteTurnStart(sessionId, entry.cwd);
				/*
				 * The prompt that started this turn now exists, and it is the newest user
				 * message, so this is the first moment the conversation anchor can be read.
				 * The capture itself was taken before the prompt was sent, because by now
				 * the turn may already have written something.
				 */
				void this.#noteRevertAnchor(sessionId, entry.runner);
			} else if (event.type === "agent.end") {
				this.#settleTurn(entry);
				this.#announceActivity(sessionId, false);
			} else if (event.type === "files.status") {
				this.#recordFileStatuses(sessionId, event);
			} else if (event.type === "tool.end" || event.type === "message.end") {
				/*
				 * The only two events a helper reports through. Named here rather than
				 * left to the reader, because every streaming delta comes through this
				 * method and a turn produces a great many of them.
				 */
				this.#options.turns?.noteHelperSpend(sessionId, event);
			}
			const { interruptedWork: store } = this.#options;
			const { runner } = entry;
			if (
				store &&
				runner.experience !== "chat" &&
				(event.type === "agent.start" || event.type === "agent.end" || event.type === "state")
			) {
				if (event.type === "state" && event.state.backgroundAgentIds !== undefined) {
					const state = event.state;
					entry.interruptedHelpers = Array.from(new Set(state.backgroundAgentIds), (id) => ({
						id,
						description:
							state.agentRuns?.[id]?.description ??
							state.workflowRuns?.[id]?.description ??
							state.workflowRuns?.[id]?.name,
					}));
				}
				const turn =
					!runner.isStopping && (entry.busy || (event.type === "state" && event.state.isStreaming));
				const { queueParked } = runner;
				const inFlight =
					turn || entry.lastBackgroundWork === true || (runner.hasQueuedMessages && !queueParked);
				const write = inFlight
					? store.set(sessionId, {
							turn,
							queueParked,
							planning: this.#options.plan.isPlanning(sessionId),
							helpers: entry.interruptedHelpers ?? [],
						})
					: entry.trackedInterruptedWork || event.type === "agent.end"
						? store.delete(sessionId)
						: undefined;
				entry.trackedInterruptedWork = inFlight;
				void write?.catch(() => this.#resumeWriteFailed(sessionId));
			}
		}
		this.#options.onSessionEvent(sessionId, event);
		if (
			current &&
			entry.trustWaits &&
			(event.type === "state" || event.type === "agent.end") &&
			!entry.runner.isStreaming &&
			!entry.runner.hasBackgroundWork
		) {
			entry.trustWaits = false;
			void this.#applyProjectTrust(entry);
		}
		if (current && (event.type === "turn.end" || event.type === "agent.end")) {
			this.#clearDeletedStatuses(sessionId);
		}
	}

	#settleTurn(entry: Entry): void {
		const { sessionId, cwd } = entry;
		entry.busy = false;
		this.#screens.lock.release(sessionId);
		this.#pool.markBusy(cwd, entry.hostSessionKey, this.#needsHost(sessionId));
		entry.lastUsedAt = this.#clock();
		entry.settlement = this.#finishRevertCheckpoint(sessionId, cwd).then((checkpoint) => {
			this.#options.turns?.noteTurnEnd(sessionId, cwd, entry.runner, checkpoint);
		});
	}

	/**
	 * Hand execution to the model a configured role names.
	 *
	 * An unknown role is ignored in silence, which is what the decision schema already
	 * documents: a client should only ever offer roles it has read back, and refusing
	 * the approval over a stale role name would lose the plan for no gain.
	 */
	async #applyExecutionModel(cwd: string, runner: AgentRunner, role: string): Promise<void> {
		const roles = (await this.#options.getModelRoles?.(cwd)) ?? [];
		const configured = roles.find((entry) => entry.role === role);
		const separator = configured ? configured.model.indexOf("/") : -1;
		if (!configured || separator <= 0) {
			planLog(this.#options.log, "supervisor plan execution model ignored", {
				role,
				known: configured !== undefined,
			});
			return;
		}
		const provider = configured.model.slice(0, separator);
		const modelId = configured.model.slice(separator + 1);
		/*
		 * The effort comes with the model. A role that names one and does not apply it
		 * would be a setting the panel writes and nothing reads, which is the whole
		 * fault this feature was meant to avoid.
		 */
		await runner.setModel(provider, modelId, {
			...(configured.thinking !== undefined ? { thinkingLevel: configured.thinking } : {}),
		});
		planLog(this.#options.log, "supervisor plan execution model applied", {
			role,
			provider,
			modelId,
			thinking: configured.thinking ?? null,
		});
	}

	/**
	 * Persist the approved plan beside the session that will carry it out.
	 *
	 * Written by the server rather than by the agent: the plan arrived as a tool
	 * argument, so this file is the only durable copy, and it is what a browser reload
	 * recovers the plan from through `store.readExecutionPlan`.
	 */
	async #writeExecutionPlan(sessionPath: string, content: string): Promise<void> {
		const path = executionPlanPath(sessionPath);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content, "utf8");
		planLog(this.#options.log, "supervisor plan file written", {
			bytes: Buffer.byteLength(content, "utf8"),
		});
	}

	/**
	 * Re-key a live runner after it is pointed at a fresh execution session.
	 *
	 * No second child is spawned: the child has already switched session files, and
	 * keeping the original key would route its remaining frames and future prompts to
	 * the conversation it just left.
	 */
	async #handoffRunner(
		planningSessionId: string,
		runner: AgentRunner,
		handoff: RunnerHandoff,
	): Promise<string> {
		const stored = await this.#options.store.findByPath(handoff.executionSessionPath);
		const executionSessionId = stored?.id ?? handoff.executionSessionId;
		planLog(this.#options.log, "supervisor rekey evaluation", {
			planningSessionId,
			executionSessionId,
			resolvedFromStore: stored !== null,
		});
		if (this.#entries.get(executionSessionId)?.runner === runner) {
			this.#options.onPlanExecutionHandoff?.(planningSessionId, executionSessionId);
			return executionSessionId;
		}
		const entry = this.#entries.get(planningSessionId);
		if (!entry || entry.runner !== runner) {
			throw new MicaError(
				"internal",
				"the planning session detached while its approval was resolving",
			);
		}
		if (this.#entries.has(executionSessionId)) {
			throw new MicaError("internal", "the execution session already has a live runner");
		}

		const sessionPath = handoff.executionSessionPath;
		const now = this.#clock();
		const execution: SessionSummary = stored ?? {
			id: executionSessionId,
			path: sessionPath,
			cwd: entry.cwd,
			createdAt: now,
			modifiedAt: now,
			messageCount: 0,
			sizeBytes: 0,
		};
		const title = handoff.title?.trim();
		if (title) execution.title = title;

		this.#entries.delete(planningSessionId);
		entry.sessionId = executionSessionId;
		entry.sessionPath = sessionPath;
		entry.cwd = execution.cwd;
		entry.createdAt = execution.createdAt;
		entry.title = execution.title;
		this.#entries.set(executionSessionId, entry);
		this.#pool.rekeySession(entry.cwd, entry.hostSessionKey, executionSessionId);
		runner.setEventSink((event) => this.#onSessionEvent(entry, event));
		// The host session remains the same while its transcript identity changes.
		// The runner now serves a different session, whose totals start again from zero.
		this.#options.turns?.noteAttached(executionSessionId, runner);
		/*
		 * Move the watchers in the same tick the sink is re-keyed, before anything can
		 * await. Both are synchronous, so nothing can be delivered between them.
		 *
		 * This used to sit after the tool install below. Events emitted during that
		 * await were already addressed to the execution session — `entry.sessionId`
		 * changed above — while every subscription was still on the planning id, so
		 * they were broadcast to nobody and lost.
		 */
		this.#options.onPlanExecutionHandoff?.(planningSessionId, executionSessionId);
		await this.#options.browser?.releaseSession(planningSessionId);
		/*
		 * Re-point the plan tool at the session this child now serves. This is
		 * inside the transaction: a failure leaves the runner unusable rather than
		 * draining events with an approval tool bound to the old id.
		 */
		await runner.setCustomTools(this.#hostToolsFor(executionSessionId, runner.cwd));
		await runner.setPlanning(this.#options.plan.isPlanning(executionSessionId));
		planLog(this.#options.log, "supervisor runner rekeyed", {
			planningSessionId,
			executionSessionId,
			resolvedFromStore: stored !== null,
		});

		this.#announce({
			type: "session.attachment",
			sessionId: planningSessionId,
			attachment: "detached",
		});
		this.#announce({ type: "session.upsert", session: execution });
		this.#announce({
			type: "session.attachment",
			sessionId: executionSessionId,
			attachment: "attached",
		});
		return executionSessionId;
	}

	/**
	 * Tell every client this session started or stopped working.
	 *
	 * Announced from the same `agent.start` / `agent.end` fence that drives `busy`,
	 * which is what keeps this cheap: those bracket a whole run and fire once each, so
	 * a turn producing thousands of deltas produces exactly two of these.
	 *
	 * Global rather than session-scoped because the point is to show activity for
	 * sessions nobody is watching — a session event would only reach its subscribers.
	 */
	#announceActivity(sessionId: string, streaming: boolean): void {
		this.#announce({ type: "session.activity", sessionId, streaming });
	}

	/**
	 * The tools this process runs on the child's behalf.
	 *
	 * Both are bound to a session, because what they do has to reach that session's
	 * watchers. They travel together so a re-keyed child never ends up with one.
	 */
	/**
	 * The tools this server runs on the child's behalf.
	 *
	 * `read` is ours rather than base Pi's, so a directory lists its entries instead
	 * of throwing an errno and a long file arrives as a stated window.
	 *
	 * The working directory is required rather than looked up. It used to default to
	 * the entry's, which reads well and is wrong on both paths that build a runner
	 * before the entry exists: the tool was dropped in silence and base Pi's `read`
	 * answered instead, so an attached conversation threw `EISDIR` again.
	 */
	#hostToolsFor(
		sessionId: string,
		cwd: string,
		planning = this.#options.plan.isPlanning(sessionId),
		experience: SessionExperience = this.#entries.get(sessionId)?.runner.experience ?? "code",
		pc: AgentRunnerOptions["pc"] = this.#entries.get(sessionId)?.runner.pc,
		project: AgentRunnerOptions["project"] = this.#entries.get(sessionId)?.runner.project,
		/** With the tools for PCs that the project can come to have. */
		registering = false,
	): HostToolRegistration[] {
		const tools: HostToolRegistration[] = [
			askToolFor(this.#options.asks, sessionId),
			readToolFor(cwd, { sessionId, snapshots: this.#snapshots }),
			grepToolFor(cwd, { sessionId, snapshots: this.#snapshots }),
			globToolFor(cwd),
		];
		if (this.#options.artifacts) {
			const artifact = artifactToolFor(this.#options.artifacts, {
				sessionId,
				// Asked per call: a deleted project's running conversations keep this tool.
				owner: () => this.#options.projects?.artifactOwner(sessionId) ?? sessionId,
				browser: this.#options.browser,
			});
			tools.push({
				...artifact,
				execute: async (params, signal, context) => {
					const result = await artifact.execute(params, signal, context);
					if (
						context?.agentId &&
						!signal.aborted &&
						typeof result !== "string" &&
						!result.isError
					) {
						const details = ArtifactDetailsSchema.safeParse(result.details);
						if (details.success)
							this.#options.onSessionEvent(sessionId, {
								type: "artifact.updated",
								details: details.data,
							});
					}
					return result;
				},
			});
		}
		const onPc = pc && this.#pcRuns(sessionId, targetOf(pc));
		const files = project && projectPaths(project.dir);
		const fileFolders = files ? [files.uploads, files.results] : [];
		const machineOf = this.#machinesFor(sessionId, project, onPc, registering);
		const serviceTools = this.#options.services
			? serviceToolsFor(this.#options.services, {
					sessionId,
					cwd,
					...(onPc && { pc: onPc }),
					...(machineOf && { machineOf }),
					watches: this.#options.github?.watches,
					ownerTitle: async (id) => (await this.#options.store.find(id))?.title,
				})
			: [];
		if (planning) tools.unshift(this.#options.plan.hostToolFor(sessionId));
		if (experience === "code") tools.push(this.#switchWorkspaceTool(sessionId));
		tools.push(editToolFor(cwd, { sessionId, snapshots: this.#snapshots }));
		tools.push(writeToolFor(cwd, { sessionId, snapshots: this.#snapshots }));
		if (this.#options.browser) {
			tools.push(
				...browserToolsFor(this.#options.browser, { sessionId, services: this.#options.services }),
			);
		}
		tools.push(...serviceTools);
		if (machineOf)
			tools.push(copyToolFor({ machineOf, files: fileFolders, ...(onPc ? {} : { cwd }) }));
		const screen = this.#screenTool(sessionId, project, onPc, machineOf, registering);
		if (screen) tools.push(screen);
		if (experience === "code" && this.#options.github) {
			const { watches } = this.#options.github;
			tools.push(
				...githubToolsFor(this.#options.github, sessionId),
				watchToolFor(watches, sessionId, cwd),
				cancelWatchToolFor(watches, sessionId),
			);
		}
		if (onPc) {
			const pcTools = pcToolsFor(onPc, machineOf);
			return [
				...tools.filter((tool) => PC_SERVER_TOOLS.has(tool.name)),
				...(files ? withProjectFiles(pcTools, tools, fileFolders) : pcTools),
			];
		}
		if (machineOf) tools.push(sessionPowershell(undefined, machineOf));
		if (experience === "chat")
			return tools.filter(
				(tool) =>
					["ask_user", "read", "artifact"].includes(tool.name) || tool.name.startsWith("browser_"),
			);
		if (project?.role === "coordinator" && this.#options.projects) {
			tools.push(...this.#options.projects.coordinatorTools(project.id));
			return tools.filter((tool) => !COORDINATOR_WITHHELD_TOOLS.includes(tool.name));
		}
		return tools;
	}

	/**
	 * Every host tool a session may use, for the open call.
	 *
	 * Opening a session both registers its host tools and makes them active, and
	 * `setHostTools` afterwards can only choose among the names registered then. So
	 * the open call has to carry the superset, including tools this session will not
	 * be allowed to use, and narrowing is what `#hostToolsFor` is for.
	 */
	#registeredHostToolsFor(
		sessionId: string,
		cwd: string,
		experience: SessionExperience = "code",
		pc?: AgentRunnerOptions["pc"],
		project?: AgentRunnerOptions["project"],
	): HostToolRegistration[] {
		const tools = this.#hostToolsFor(
			sessionId,
			cwd,
			experience === "code",
			experience,
			pc,
			project,
			true,
		);
		if (project?.role !== "coordinator") return tools;
		const names = new Set(tools.map(({ name }) => name));
		const later = this.#options.projects?.coordinatorTools(project.id, true) ?? [];
		return [...tools, ...later.filter(({ name }) => !names.has(name))];
	}

	/** Running something on the PC a session works on, under the access the user gave it there. */
	#pcRuns(sessionId: string, target: ExecutionTarget): PcPlace | undefined {
		const { pc: access, projects } = this.#options;
		if (!access) return undefined;
		// Asked per call, because a session can join or leave a project.
		const subject = () =>
			projects?.pcSubject(sessionId, target) ?? {
				id: sessionId,
				title: this.#entries.get(sessionId)?.title ?? "Untitled session",
			};
		return {
			target,
			prepare: async (signal: AbortSignal) => {
				// Ahead of the restore, which holds up others in that repository while it runs.
				await access.ensureGrant(subject(), target, signal);
				await projects?.restorePcWorktree(target, (git) =>
					access.run(subject(), target, git, signal),
				);
				return target.cwd;
			},
			run: (operation, signal, job, update) =>
				access.run(subject(), target, operation, signal, update, job),
			dropCopy: (copyId) => dropCopy(access, target, copyId),
			access: () => access.access(subject().id),
		};
	}

	/** How a thread's calls find the machine they name, for a project that has PCs. */
	#machinesFor(
		sessionId: string,
		project: AgentRunnerOptions["project"],
		home: PcPlace | undefined,
		registering: boolean,
	): MachineOf | undefined {
		const { pc: access, projects } = this.#options;
		if (!access || !projects || (project?.role !== "thread" && project?.role !== "added"))
			return undefined;
		if (!registering && projects.machines(project.id).length === 0) return undefined;
		return (name) => {
			if (typeof name !== "string")
				throw new MicaError("invalid_request", "machine must be a name");
			const target = projects.machine(sessionId, home?.target, name);
			if (!target || target === home?.target) return home;
			// Asked per call, because the project can lose its folder there.
			const subject = () => projects.otherPcSubject(sessionId, target);
			return {
				target,
				prepare: async (signal, update) => {
					if (access.access(subject().id) !== "granted")
						update?.(`Waiting for access to ${target.deviceName}, which is approved there`);
					await access.ensureGrant(subject(), target, signal);
					return projects.workFolder(sessionId, target, (operation) =>
						access.run(subject(), target, operation, signal),
					);
				},
				run: (operation, signal, job, update) =>
					access.run(subject(), target, operation, signal, update, job),
				dropCopy: (copyId) => dropCopy(access, target, copyId),
				access: () => {
					try {
						return access.access(subject().id);
					} catch {
						// The project has no folder there any more.
						return "ended";
					}
				},
			};
		};
	}

	/** For threads and standalone sessions that can reach a machine whose screen is for agents. */
	#screenTool(
		sessionId: string,
		project: AgentRunnerOptions["project"],
		home: PcPlace | undefined,
		machineOf: MachineOf | undefined,
		registering: boolean,
	): HostToolRegistration | undefined {
		const { pc: access, projects } = this.#options;
		if (!access || project?.role === "coordinator" || (!home && !machineOf)) return undefined;
		const offered = () => {
			const own = home && [{ name: home.target.deviceName, target: home.target }];
			const all =
				machineOf && projects && project ? projects.machines(project.id, home?.target) : own;
			return (all ?? []).filter(({ target }) => access.offersScreen(target.deviceId));
		};
		if (!registering && offered().length === 0) return undefined;
		const machines = (): ScreenMachine[] =>
			offered().flatMap(({ name }) => {
				const place = machineOf ? machineOf(name) : home;
				return place ? [{ name, place }] : [];
			});
		return screenToolFor({
			screens: this.#screens,
			machines,
			agent: () => this.#entries.get(sessionId)?.runner ?? this,
			user: ({ place }) => {
				const { deviceId } = place.target;
				const connection = access.connection(deviceId);
				return {
					sessionId,
					title: this.#entries.get(sessionId)?.title ?? "Untitled session",
					isEntitled: () =>
						this.#entries.get(sessionId)?.busy === true &&
						access.connection(deviceId) === connection &&
						place.access() === "granted",
				};
			},
		});
	}

	/** Sessions that are open get the tool with their next prompt. */
	screenOffered(): void {
		for (const entry of this.#entries.values()) entry.toolsOutdated = true;
	}

	#pcContext(target: ExecutionTarget): NonNullable<AgentRunnerOptions["pc"]> {
		const host = this.#options.pc?.host(target.deviceId);
		return {
			deviceId: target.deviceId,
			deviceName: host?.name ?? target.deviceName,
			cwd: target.cwd,
			...(host
				? {
						account: host.account,
						roots: host.roots,
						cloneFolder: host.defaultCloneFolder ?? host.home,
					}
				: {}),
		};
	}

	/**
	 * Record what the working directory looks like, before a prompt is forwarded.
	 *
	 * Called from the prompt path rather than from `agent.start`, because by the time
	 * the agent has started it may already have written a file, and a capture that
	 * raced the turn's first write would be no use for putting it back.
	 *
	 * Never throws and never blocks a prompt for long: a directory that is not a git
	 * repository simply gets no checkpoint, and the turn is recorded without one.
	 */
	async captureBeforePrompt(sessionId: string): Promise<void> {
		const entry = this.#entries.get(sessionId);
		if (!entry) return;
		if (entry.toolsOutdated) {
			entry.toolsOutdated = false;
			await this.syncHostTools(sessionId).catch(() => {
				entry.toolsOutdated = true;
			});
		}
		try {
			const before = await captureWorktree(entry.cwd);
			if (before !== undefined) this.#pendingCheckpoints.set(sessionId, { before });
		} catch (error) {
			this.#options.diagnostics?.warn("turn.checkpoint.failed", {
				sessionId,
				error: String(error),
			});
		}
	}

	/** Read the user message this turn started from, once it exists. */
	async #noteRevertAnchor(sessionId: string, runner: AgentRunner): Promise<void> {
		const pending = this.#pendingCheckpoints.get(sessionId);
		if (pending === undefined) return;
		try {
			const points = await runner.getBranchPoints();
			const newest = points.at(-1);
			if (newest) pending.anchor = newest.entryId;
		} catch {
			// A turn without an anchor still reverts its files; only the rewind is lost.
		}
	}

	/** Close the checkpoint as the turn settles, adding where the directory ended up. */
	async #finishRevertCheckpoint(
		sessionId: string,
		cwd: string,
	): Promise<TurnCheckpoint | undefined> {
		const pending = this.#pendingCheckpoints.get(sessionId);
		this.#pendingCheckpoints.delete(sessionId);
		if (pending === undefined) return undefined;
		const after = await captureWorktree(cwd).catch(() => undefined);
		return {
			before: pending.before,
			...(after === undefined ? {} : { after }),
			...(pending.anchor === undefined ? {} : { anchor: pending.anchor }),
		};
	}

	#announce(event: GlobalEvent): void {
		this.#options.onGlobalEvent(event);
	}

	/**
	 * Stop every attached session.
	 *
	 * Session close requests are independent. Releasing each host session after
	 * its runner stops lets the pool terminate a host only once it is empty.
	 */
	async stopAll(): Promise<void> {
		this.#stopped = true;
		for (const { timer } of this.#recoveries.values()) clearTimeout(timer);
		this.#recoveries.clear();
		const entries = [...this.#entries.entries()];
		this.#entries.clear();
		for (const [sessionId] of entries) {
			this.#options.plan.forget(sessionId);
			this.#snapshots.forget(sessionId);
		}
		await Promise.allSettled(
			entries.map(async ([sessionId, entry]) => {
				await this.#options.browser?.releaseSession(sessionId);
				await entry.runner.stop().catch(() => undefined);
				await this.#pool.releaseSession(entry.cwd, entry.hostSessionKey, true);
			}),
		);
		for (const [sessionId] of entries) {
			this.#announce({
				type: "session.attachment",
				sessionId,
				attachment: "detached",
				reason: "server shutting down",
			});
		}
	}
}
