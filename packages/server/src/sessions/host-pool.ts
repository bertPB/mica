import { chmod, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BUN_IN_REPOSITORY } from "@mica/agent-host/bun-command";
import {
	connectHost,
	type HostClient,
	HostCommandError,
	type HostSessionClient,
} from "@mica/agent-host/client";
import { type HostStartup, hostSocketName } from "@mica/agent-host/wire";
import { MicaError, type SessionState, sessionHasBackgroundWork } from "@mica/protocol";

function unresolvedHandoff(cause?: unknown): MicaError {
	return new MicaError("agent_unavailable", "Could not confirm ownership of the source checkout.", {
		cause,
		retryable: true,
	});
}

const SOCKET_PATH_LIMIT = 100;
const DEFAULT_MAX_HOSTS = 6;
const DEFAULT_MAX_SESSIONS_PER_HOST = 16;
const DEFAULT_RESTART_WINDOW_MS = 60_000;
const CONNECT_RETRY_MS = 20;
const MAX_CONNECT_RETRY_MS = 250;
/** How long a host gets to exit on SIGTERM before it is killed outright. */
const KILL_GRACE_MS = 5_000;
/**
 * How long one attempt at the socket may take before it is abandoned.
 *
 * `Bun.connect` has no timeout of its own, and a unix connect does not fail when
 * nobody is accepting: it waits in the listen backlog. One attempt sat there for
 * sixty seconds and then succeeded — measured as `retryMs: 60101` across
 * `retryAttempts: 2`, so a single attempt had eaten the whole wait. The loop
 * around it counted attempts, never elapsed time, so it could not notice.
 *
 * A host that is up answers immediately; one that is not should be retried, not
 * waited on. A second is far past the former and far short of the latter.
 */
const CONNECT_ATTEMPT_MS = 1_000;
/**
 * How long the whole wait for a new host's socket may take.
 *
 * A wall clock now, not a count of attempts. A host here binds its socket about
 * a second and a half after it is spawned, so this is twenty times a normal
 * start — generous for a slow one, and bounded, which is what it was not.
 */
const CONNECT_TIMEOUT_MS = 30_000;
/** How much of a host's stderr to keep for its death notice. */
const STDERR_TAIL_LIMIT = 8_192;

type HostProcess = {
	/** Without a signal, the runtime's default, which for Bun is SIGTERM. */
	kill: (signal?: number | NodeJS.Signals) => void;
	exited: Promise<number>;
	signalCode?: string | number | null;
	/**
	 * The host's standard error, when it was piped.
	 *
	 * Optional because an injected spawner has no reason to provide one. Read by
	 * `#drainStderr` — see there for why leaving it unread is not an option.
	 */
	stderr?: ReadableStream<Uint8Array> | undefined;
};

type HostSpawnOptions = {
	cwd: string;
	env: Record<string, string>;
	stdout: "ignore";
	stderr: "ignore" | "pipe";
};

export type HostSpawner = (
	command: string[],
	options: HostSpawnOptions,
) => HostProcess | Promise<HostProcess>;

export type HostConnector = (socketPath: string) => Promise<HostClient>;

export type HostPoolOptions = {
	/** Agent state shared by every host. */
	agentDir: string;
	/** Directory containing host socket files. Defaults to `<agentDir>/run/hosts`. */
	runDir?: string;
	/** The host executable, including argv before its flags. */
	hostCommand?: string[];
	/**
	 * Transcript root handed to each host.
	 *
	 * Separate from `agentDir` because that directory holds base Pi's
	 * credentials and settings. Pointing a host's agent directory at a scratch
	 * path to isolate transcripts also hides every provider credential, which
	 * shows up as "no API key found" on the first turn.
	 */
	sessionsRoot?: string;
	maxHosts?: number;
	maxSessionsPerHost?: number;
	env?: Record<string, string>;
	clock?: () => number;
	/** Injectable transport and process seams used by focused tests. */
	connect?: HostConnector;
	spawn?: HostSpawner;
	processAlive?: (pid: number) => boolean;
	/**
	 * Whether a session's directory is still there.
	 *
	 * Part of the spawn seam: a fake spawner needs no real directory, so a focused
	 * test injects this alongside it. The default asks the filesystem.
	 */
	directoryExists?: (path: string) => Promise<boolean>;
	connectTimeoutMs?: number;
	/** How long one attempt at the socket may take. Present so a test need not wait. */
	connectAttemptMs?: number;
	restartWindowMs?: number;
	onHostEvicted?: (host: HostInfo, sessionKeys: string[]) => void;
	/**
	 * Told when a host dies, and what ended it.
	 *
	 * The reason used to be taken and dropped on the floor. A host whose socket
	 * closed left no line anywhere: the pool marked its record dead, the next
	 * acquire would have reconnected, and the only evidence a reader ever saw was
	 * the commands that failed afterwards. Two separate investigations ended at
	 * "we never learned why that host stopped answering" for want of this.
	 */
	onHostDied?: (host: HostInfo, death: HostDeath) => void;
	/** Told where the time went in every acquire. */
	onHostAcquired?: (report: AcquireReport) => void;
	/** Told when a host is slow to answer a command, and again if it gives up. */
	onSlowCommand?: (info: {
		cwd: string;
		command: string;
		waitedMs: number;
		gaveUp: boolean;
	}) => void;
	admissionConnection?: () => Pick<
		import("@mica/agent-host/client").HostClientOptions,
		"onAdmission" | "onAdmissionDisconnect"
	> & { onAdmissionExit?: () => void };
};

export type HostInfo = {
	cwd: string;
	socketPath: string;
	lastUsedAt: number;
	dead: boolean;
	sessionKeys: string[];
};

/**
 * Where the time went inside one `acquire`.
 *
 * Reported as parts rather than a total because the total says nothing. An
 * attach on this machine was logged at `acquiredMs: 42338` with the host it
 * started reporting 936 ms: forty-two seconds went somewhere inside `acquire`,
 * and there was no way to tell whether it was evicting a host, waiting for a
 * socket to accept, or a handshake, because one number covered all of them.
 *
 * Every field is milliseconds spent in that stage, and a stage that did not
 * happen is 0.
 */
export type AcquireReport = {
	cwd: string;
	/** The whole call, including the parts no stage below accounts for. */
	totalMs: number;
	/** Evicting another host to stay under the cap. */
	roomMs: number;
	/** Checking the session's directory is still there. */
	directoryMs: number;
	/** Trying the socket a host may already be listening on. */
	connectMs: number;
	/** Starting a host process. */
	spawnMs: number;
	/** Waiting for a newly started host to accept on its socket. */
	retryMs: number;
	/** Attempts abandoned because the socket did not answer promptly. */
	retryTimeouts: number;
	/** Connect attempts made during the readiness wait. */
	retryAttempts: number;
	/** The protocol handshake, once something accepted. */
	helloMs: number;
	startup?: HostStartup;
	error?: string;
	/** Waiting on a start another caller had already begun. */
	sharedMs: number;
	/** Whether this call started a host process. */
	spawned: boolean;
	/** Whether the call ended in an error. A slow failure is worth seeing too. */
	failed: boolean;
};

/** The mutable half of an `AcquireReport`, filled in as the stages happen. */
type AcquireStages = Omit<AcquireReport, "cwd" | "totalMs" | "failed">;

function newStages(): AcquireStages {
	return {
		roomMs: 0,
		directoryMs: 0,
		connectMs: 0,
		spawnMs: 0,
		retryMs: 0,
		retryAttempts: 0,
		retryTimeouts: 0,
		helloMs: 0,
		sharedMs: 0,
		spawned: false,
	};
}

/** What ended a host, for the log that used to say nothing at all. */
export type HostDeath = {
	reason: string;
	/** The host's last words on stderr, when it left any. */
	stderr: string | undefined;
	/** Sessions that were mid-turn on it, and so are reported as failed. */
	interruptedSessionKeys: string[];
	/** Sessions this death put beyond retrying. */
	quarantinedSessionKeys: string[];
};

export type HostLease = {
	cwd: string;
	socketPath: string;
	client: HostClient;
	session: (sessionKey: string) => HostSessionClient;
};

type HostRecord = {
	cwd: string;
	socketPath: string;
	client: HostClient | undefined;
	process: HostProcess | undefined;
	ready: Promise<void> | undefined;
	dead: boolean;
	stopping: boolean;
	stop: AbortController;
	lastUsedAt: number;
	lastRestartAt: number | undefined;
	sessions: Set<string>;
	/** Server-facing ids that currently point at a host session key. */
	sessionAliases: Map<string, string>;
	/** Sessions being acquired or opened. A host with one is not idle, so it is never evicted. */
	pendingSessions: Set<string>;
	busySessions: Set<string>;
	backgroundSessions: Set<string>;
	/**
	 * Session keys whose close is in flight.
	 *
	 * Held only across the awaited `close()` inside `releaseSession`, and cleared
	 * in a `finally`, so it can never outlive that call and wedge a key. It exists
	 * so `acquire` can refuse a dying session instead of joining it.
	 */
	closingSessions: Set<string>;
	/**
	 * Which installation of each session key is live.
	 *
	 * Bumped every time a client is installed for a key. Listeners capture the
	 * value they were registered under, so a stale one can recognise itself and
	 * decline to erase a newer session's ownership.
	 */
	sessionEpochs: Map<string, number>;
	sessionClients: Map<string, HostSessionClient>;
	removeClosedListener: (() => void) | undefined;
	/** The tail of what the host wrote to stderr, kept for its death notice. */
	stderrTail: string;
};

/**
 * A bounded set of cwd-bound agent hosts.
 *
 * The pool deliberately knows only session ownership and turn activity. Session
 * policy stays in SessionSupervisor; this layer is responsible for process
 * identity, socket reattachment and host-level capacity.
 */
/** One attempt gave up on the socket; the loop may still have time for another. */
class ConnectAttemptTimeout extends Error {
	constructor() {
		super("connect attempt timed out");
		this.name = "ConnectAttemptTimeout";
	}
}

async function isDirectory(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isDirectory();
	} catch {
		return false;
	}
}

export class HostPool {
	readonly #agentDir: string;
	readonly #runDir: string;
	readonly #sessionsRoot: string | undefined;
	readonly #hostCommand: string[];
	readonly #maxHosts: number;
	readonly #maxSessionsPerHost: number;
	readonly #env: Record<string, string>;
	readonly #clock: () => number;
	readonly #processAlive: (pid: number) => boolean;
	readonly #connect: HostConnector;
	readonly #spawn: HostSpawner;
	readonly #directoryExists: (path: string) => Promise<boolean>;
	readonly #connectTimeoutMs: number;
	readonly #connectAttemptMs: number;
	readonly #restartWindowMs: number;
	readonly #onHostEvicted: ((host: HostInfo, sessionKeys: string[]) => void) | undefined;
	readonly #onHostDied: ((host: HostInfo, death: HostDeath) => void) | undefined;
	readonly #onHostAcquired: ((report: AcquireReport) => void) | undefined;
	readonly #hosts = new Map<string, HostRecord>();
	readonly #admissionConnections = new Map<
		string,
		NonNullable<ReturnType<NonNullable<HostPoolOptions["admissionConnection"]>>>
	>();
	readonly #processWatchers = new Map<
		string,
		{
			pid: number;
			add: (exit: (() => void) | undefined) => void;
			check: () => void;
			dispose: () => void;
			exit: () => void;
		}
	>();
	/**
	 * Serializes making room for a new host, and nothing else.
	 *
	 * The cap is a property of the pool, so deciding to evict and then registering
	 * the replacement has to happen one at a time or two callers both read a size
	 * under the limit and both add. It used to be honoured by serializing *attach*,
	 * a whole directory up — which also serialized connecting, and starting a child,
	 * and every slow thing an attach does. One conversation whose host took a minute
	 * to answer held every other conversation behind it, with "Connecting to
	 * agent..." on screen for a session that was ready in under two seconds.
	 *
	 * Only the bookkeeping is held here. Everything that waits on a host happens
	 * outside it.
	 */
	#roomQueue: Promise<unknown> = Promise.resolve();

	/** The directory a socket belongs to, for saying which host went quiet. */
	#cwdForSocket(socketPath: string): string | undefined {
		for (const record of this.#hosts.values()) {
			if (record.socketPath === socketPath) return record.cwd;
		}
		return undefined;
	}
	readonly #deathCounts = new Map<string, number>();
	readonly #quarantined = new Set<string>();

	constructor(options: HostPoolOptions) {
		this.#agentDir = options.agentDir;
		this.#runDir = options.runDir ?? join(options.agentDir, "run", "hosts");
		this.#sessionsRoot = options.sessionsRoot;
		this.#hostCommand = options.hostCommand ?? defaultHostCommand();
		this.#maxHosts = Math.max(1, options.maxHosts ?? DEFAULT_MAX_HOSTS);
		this.#maxSessionsPerHost = Math.max(
			1,
			options.maxSessionsPerHost ?? DEFAULT_MAX_SESSIONS_PER_HOST,
		);
		this.#env = cleanHostEnvironment(options.env);
		this.#clock = options.clock ?? (() => Date.now());
		this.#processAlive =
			options.processAlive ??
			((pid) => {
				try {
					process.kill(pid, 0);
					return true;
				} catch (error) {
					return (error as NodeJS.ErrnoException).code !== "ESRCH";
				}
			});
		/*
		 * Wrapped rather than passed straight through, so a host that has gone quiet
		 * is reported against the directory it runs, which is the only part of it a
		 * reader of the log can recognise. An injected connector is left alone.
		 */
		const report = options.onSlowCommand;
		const connectionAdmission = (socketPath: string) => {
			const connection = options.admissionConnection?.();
			if (connection) this.#admissionConnections.set(socketPath, connection);
			return connection;
		};
		const injectedConnect = options.connect;
		this.#connect =
			(injectedConnect
				? (socketPath) => {
						connectionAdmission(socketPath);
						return injectedConnect(socketPath);
					}
				: undefined) ??
			((socketPath) =>
				connectHost({
					socketPath,
					...connectionAdmission(socketPath),
					...(report
						? {
								onSlowCommand: (info) =>
									report({ ...info, cwd: this.#cwdForSocket(socketPath) ?? socketPath }),
							}
						: {}),
				}));
		this.#spawn = options.spawn ?? defaultHostSpawner;
		this.#directoryExists = options.directoryExists ?? isDirectory;
		this.#connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
		this.#connectAttemptMs = options.connectAttemptMs ?? CONNECT_ATTEMPT_MS;
		this.#restartWindowMs = options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS;
		this.#onHostEvicted = options.onHostEvicted;
		this.#onHostDied = options.onHostDied;
		this.#onHostAcquired = options.onHostAcquired;
	}

	get hostCount(): number {
		return this.#hosts.size;
	}

	get maxHosts(): number {
		return this.#maxHosts;
	}

	get maxSessionsPerHost(): number {
		return this.#maxSessionsPerHost;
	}

	/** Hosts currently known to this server, including a dead host awaiting restart. */
	hosts(): HostInfo[] {
		return [...this.#hosts.values()].map((record) => this.#info(record));
	}
	/** Return whether this pool currently knows a host owns a session. */
	isHeld(sessionKey: string, cwd?: string): boolean {
		const records = cwd === undefined ? this.#hosts.values() : [this.#hosts.get(cwd)];
		for (const record of records) {
			if (!record) continue;
			const hostSessionKey = record.sessionAliases.get(sessionKey) ?? sessionKey;
			if (record.sessions.has(hostSessionKey)) return true;
		}
		return false;
	}

	/** Alias useful to callers that phrase the check as ownership. */
	holds(sessionKey: string, cwd?: string): boolean {
		return this.isHeld(sessionKey, cwd);
	}

	/**
	 * Probe an existing host without spawning one. This is for cold operations
	 * such as delete or rename, where creating a host would be surprising.
	 */
	async probeSession(cwd: string, sessionKey: string): Promise<boolean> {
		const record = await this.#probeHost(cwd);
		return record?.sessions.has(record.sessionAliases.get(sessionKey) ?? sessionKey) ?? false;
	}

	async #probeHost(cwd: string, strict = false): Promise<HostRecord | undefined> {
		const known = this.#hosts.get(cwd);
		if (known && !known.dead) {
			if (strict && (!known.client || known.stopping)) throw unresolvedHandoff();
			return known;
		}

		const socketPath = socketPathFor(cwd, this.#agentDir, this.#runDir);
		let client: HostClient;
		try {
			client = await this.#connect(socketPath);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (strict && code !== "ENOENT" && code !== "ECONNREFUSED") throw unresolvedHandoff(error);
			return undefined;
		}
		let hello: Awaited<ReturnType<HostClient["connect"]>>;
		try {
			hello = await client.connect();
			if (hello.cwd !== cwd) throw new Error("agent host returned a different checkout path");
		} catch (error) {
			await client.close().catch(() => undefined);
			if (strict) throw unresolvedHandoff(error);
			return undefined;
		}
		const record = known ?? this.#newRecord(cwd, socketPath);
		record.client = client;
		record.dead = false;
		record.sessions = new Set(hello.sessions);
		record.lastUsedAt = this.#clock();
		this.#hosts.set(cwd, record);
		this.#watchClient(record, client);
		if (!record.process) this.#watchReattachedProcess(record, hello.pid);
		await this.#restoreActivity(record);
		if (strict && (!record.client || record.stopping)) throw unresolvedHandoff();
		return record;
	}

	async closeIdleSessionForHandoff(cwd: string, sessionKey: string): Promise<void> {
		const record = await this.#probeHost(cwd, true);
		if (!record) return;
		if (!this.isHeld(sessionKey, cwd)) {
			// A restarted supervisor may see only the temporary key used to create the session.
			for (const key of record.sessions) {
				if (!key.startsWith("create_") || [...record.sessionAliases.values()].includes(key))
					continue;
				try {
					const { state } = await this.#session(record, key).send<"state">({
						type: "session.state",
					});
					this.#rememberHostIdentity(record, key, state);
				} catch (error) {
					if (!(error instanceof HostCommandError && error.code === "unknown_session"))
						throw unresolvedHandoff(error);
				}
			}
		}
		if (this.#hosts.get(cwd) !== record || record.dead || record.stopping)
			throw unresolvedHandoff();
		if (this.isHeld(sessionKey, cwd)) await this.#releaseSession(cwd, sessionKey, true, true);
	}

	/**
	 * Acquire a host for a session. Existing sockets are tried before a process
	 * is spawned, allowing a restarted server to reattach to a warm host.
	 */
	async acquire(cwd: string, sessionKey?: string): Promise<HostLease> {
		const stages = newStages();
		const startedAt = this.#clock();
		let failed = true;
		try {
			const lease = await this.#acquireNow(cwd, sessionKey, stages);
			failed = false;
			return lease;
		} catch (error) {
			stages.error = error instanceof Error ? error.message : String(error);
			throw error;
		} finally {
			this.#onHostAcquired?.({
				cwd,
				totalMs: this.#clock() - startedAt,
				...stages,
				failed,
			});
		}
	}

	async #acquireNow(
		cwd: string,
		sessionKey: string | undefined,
		stages: AcquireStages,
	): Promise<HostLease> {
		if (sessionKey && this.#quarantined.has(this.#sessionKey(cwd, sessionKey))) {
			throw this.#quarantineError(cwd, sessionKey);
		}

		/*
		 * Say which directory is gone, rather than blaming the interpreter.
		 *
		 * A host is spawned with the session's own directory as its working
		 * directory. When that directory has been removed, and a deleted git
		 * worktree is the usual way, `posix_spawn` fails with ENOENT and names the
		 * binary it was asked to run. The message then reads `no such file or
		 * directory, posix_spawn '/usr/local/bin/bun'`, which sends the reader after
		 * a interpreter that is present and fine. It was also reported as
		 * retryable, and no number of retries brings a directory back.
		 */
		const directoryStartedAt = this.#clock();
		const exists = await this.#directoryExists(cwd);
		stages.directoryMs = this.#clock() - directoryStartedAt;
		if (!exists) {
			throw new MicaError(
				"invalid_state",
				`the directory this conversation ran in no longer exists: ${cwd}`,
			);
		}

		const record = await this.#recordFor(cwd, sessionKey, stages);

		const hostSessionKey = sessionKey
			? (record.sessionAliases.get(sessionKey) ?? sessionKey)
			: undefined;
		try {
			await this.#ensureReady(record, stages);
			this.#requireCurrent(record);
			/*
			 * Check again on the far side of the wait. Reconnecting a dead host is a
			 * real wait, so a release for this key can begin behind us, and the
			 * entry check above is then stale. Re-entering an installation that is
			 * being closed would hand back a lease whose ownership the release then
			 * erases, leaving a caller holding a session the pool does not record.
			 */
			if (hostSessionKey !== undefined && record.closingSessions.has(hostSessionKey)) {
				throw new MicaError("invalid_state", `session ${hostSessionKey} is closing`, {
					retryable: true,
				});
			}
			if (hostSessionKey) {
				record.sessions.add(hostSessionKey);
				this.#observeSession(record, hostSessionKey);
			}
			record.lastUsedAt = this.#clock();
			return {
				cwd: record.cwd,
				socketPath: record.socketPath,
				client: this.#requireClient(record),
				session: (key) => this.#session(record, key),
			};
		} catch (error) {
			if (hostSessionKey) record.pendingSessions.delete(hostSessionKey);
			/*
			 * A record that never got a client and holds nothing is dropped, and the
			 * process it may have spawned goes with it: a host that started but never
			 * accepted a connection used to be left running, listening on a socket the
			 * next attempt would then spawn a second host onto. A dead record is kept,
			 * because it carries the restart window that stops a crash loop.
			 */
			if (
				this.#hosts.get(cwd) === record &&
				!record.dead &&
				record.sessions.size === 0 &&
				record.pendingSessions.size === 0 &&
				!record.client
			) {
				this.#reap(record);
				this.#hosts.delete(cwd);
			}
			throw error;
		}
	}

	/**
	 * The record for a directory, made if there is not one yet.
	 *
	 * The making is serialized; the having is not. A caller that finds a record
	 * already there never joins the queue at all.
	 *
	 * The session is reserved in the same step that finds or makes the record. The
	 * next caller in the queue would otherwise see an idle host and evict it.
	 */
	async #recordFor(
		cwd: string,
		sessionKey: string | undefined,
		stages: AcquireStages,
	): Promise<HostRecord> {
		const existing = this.#hosts.get(cwd);
		if (existing) return this.#reserve(existing, sessionKey);
		const run = async (): Promise<HostRecord> => {
			// Checked again inside the queue: another caller may have made it while
			// this one waited its turn.
			const made = this.#hosts.get(cwd);
			if (made) return this.#reserve(made, sessionKey);
			const roomStartedAt = this.#clock();
			await this.#makeRoom();
			stages.roomMs = this.#clock() - roomStartedAt;
			const record = this.#newRecord(cwd, socketPathFor(cwd, this.#agentDir, this.#runDir));
			this.#hosts.set(cwd, record);
			return this.#reserve(record, sessionKey);
		};
		const queued = this.#roomQueue.then(run, run);
		// The chain must not carry a rejection forward into the next caller.
		this.#roomQueue = queued.then(
			() => undefined,
			() => undefined,
		);
		return queued;
	}

	#reserve(record: HostRecord, sessionKey: string | undefined): HostRecord {
		if (!sessionKey) return record;
		const hostSessionKey = record.sessionAliases.get(sessionKey) ?? sessionKey;
		/*
		 * Refuse rather than join. Handing back a lease on a session that is
		 * being closed puts a second writer behind the same key, which is the
		 * gap `releaseSession` closes from its side. Retryable, because the
		 * close it is waiting on is bounded and the key frees up after it.
		 */
		if (record.closingSessions.has(hostSessionKey)) {
			throw new MicaError("invalid_state", `session ${hostSessionKey} is closing`, {
				retryable: true,
			});
		}
		const held = new Set([...record.sessions, ...record.pendingSessions]);
		if (!held.has(hostSessionKey) && held.size >= this.#maxSessionsPerHost) {
			throw new MicaError(
				"capacity_exhausted",
				`host for ${record.cwd} already holds ${this.#maxSessionsPerHost} sessions`,
				{ retryable: true },
			);
		}
		record.pendingSessions.add(hostSessionKey);
		return record;
	}

	/** Acquire without reserving a session key. */
	async get(cwd: string): Promise<HostLease> {
		return this.acquire(cwd);
	}

	/** Opening the session an `acquire` was for has ended, so its host may be evicted when idle. */
	markOpened(cwd: string, sessionKey: string): void {
		const record = this.#hosts.get(cwd);
		if (!record) return;
		record.pendingSessions.delete(record.sessionAliases.get(sessionKey) ?? sessionKey);
		record.lastUsedAt = this.#clock();
	}

	/** Mark a session as active so host eviction will not interrupt its turn. */
	markBusy(cwd: string, sessionKey: string, busy: boolean): void {
		const record = this.#hosts.get(cwd);
		if (!record) return;
		const hostSessionKey = record.sessionAliases.get(sessionKey) ?? sessionKey;
		if (!record.sessions.has(hostSessionKey)) return;
		if (busy) record.busySessions.add(hostSessionKey);
		else record.busySessions.delete(hostSessionKey);
		record.lastUsedAt = this.#clock();
	}

	/**
	 * Release one session from its host.
	 *
	 * The close is awaited before ownership is dropped, so no second writer can
	 * enter the gap. Two things make that promise true rather than merely
	 * intended. While the close is in flight the key is held in
	 * `closingSessions`, so `acquire` refuses it instead of joining a session
	 * that is going away. And every delete below is conditional on this still
	 * being the generation we closed, because `onGone` may have fired during the
	 * await and a replacement may already own this key.
	 */
	async releaseSession(cwd: string, sessionKey: string, stopIfEmpty = false): Promise<void> {
		await this.#releaseSession(cwd, sessionKey, stopIfEmpty, false);
	}

	async #releaseSession(
		cwd: string,
		sessionKey: string,
		stopIfEmpty: boolean,
		idleHandoff: boolean,
	): Promise<void> {
		const record = this.#hosts.get(cwd);
		if (!record) return;
		const hostSessionKey = record.sessionAliases.get(sessionKey) ?? sessionKey;
		if (
			idleHandoff &&
			(record.stopping ||
				record.closingSessions.has(hostSessionKey) ||
				record.pendingSessions.has(hostSessionKey))
		)
			throw new MicaError("invalid_state", "wait for the session to finish working");
		const session = idleHandoff
			? this.#session(record, hostSessionKey)
			: record.sessionClients.get(hostSessionKey);
		const epoch = record.sessionEpochs.get(hostSessionKey);
		record.pendingSessions.delete(hostSessionKey);
		if (session && !record.dead) {
			record.closingSessions.add(hostSessionKey);
			try {
				if (idleHandoff) {
					try {
						const { state } = await session.send<"state">({ type: "session.state" });
						if (
							state.isStreaming ||
							state.isCompacting ||
							state.queuedMessageCount > 0 ||
							sessionHasBackgroundWork(state) ||
							record.busySessions.has(hostSessionKey)
						)
							throw new MicaError("invalid_state", "wait for the session to finish working");
						await session.close();
					} catch (error) {
						if (!(error instanceof HostCommandError && error.code === "unknown_session"))
							throw error;
					}
				} else {
					await session.close().catch(() => undefined);
				}
			} finally {
				record.closingSessions.delete(hostSessionKey);
			}
		}
		/*
		 * Only tear down ownership we still hold. Deleting unconditionally would
		 * strip a live replacement of its client and aliases, orphaning it inside
		 * a host that still believes it is running.
		 *
		 * A key with no generation was never installed here: a host reports the
		 * sessions it already had and those are adopted into `sessions` without a
		 * client. There is nothing to strip from anyone, and refusing to release it
		 * would hold the session for the life of the process.
		 */
		if (epoch === undefined || this.#stillCurrent(record, hostSessionKey, epoch)) {
			record.sessionClients.delete(hostSessionKey);
			record.sessions.delete(hostSessionKey);
			record.busySessions.delete(hostSessionKey);
			record.backgroundSessions.delete(hostSessionKey);
			for (const [alias, target] of record.sessionAliases) {
				if (target === hostSessionKey) record.sessionAliases.delete(alias);
			}
		}
		record.lastUsedAt = this.#clock();
		if (stopIfEmpty && record.sessions.size === 0 && record.pendingSessions.size === 0) {
			await this.#stopRecord(record);
		}
	}

	/** Alias retained for the session supervisor's release wording. */
	async release(cwd: string, sessionKey: string, stopIfEmpty = false): Promise<void> {
		await this.releaseSession(cwd, sessionKey, stopIfEmpty);
	}

	/**
	 * Re-key the server-facing id after a fresh session is created.
	 *
	 * The host socket remains keyed by the temporary create key, so the alias
	 * lets ownership and cleanup continue to use the id returned by Pi.
	 */
	rekeySession(cwd: string, hostSessionKey: string, sessionKey: string): void {
		const record = this.#hosts.get(cwd);
		if (!record?.sessions.has(hostSessionKey)) return;
		record.sessionAliases.set(sessionKey, hostSessionKey);
	}

	/** Return whether a session is quarantined after repeated host deaths. */
	isQuarantined(cwd: string, sessionKey: string): boolean {
		const record = this.#hosts.get(cwd);
		const hostSessionKey = record?.sessionAliases.get(sessionKey) ?? sessionKey;
		return this.#quarantined.has(this.#sessionKey(cwd, hostSessionKey));
	}

	/** Test and diagnostics seam for a host process or transport death. */
	noteHostDeath(cwd: string, reason = "host process exited", causedSession?: string): void {
		const record = this.#hosts.get(cwd);
		if (!record) return;
		if (causedSession !== undefined) record.busySessions.add(causedSession);
		this.#markDead(record, reason);
	}

	/** Stop pool-owned host processes and disconnect reattached clients. */
	async close(): Promise<void> {
		const records = [...this.#hosts.values()];
		await Promise.all(records.map((record) => this.#stopRecord(record)));
		for (const watcher of this.#processWatchers.values()) watcher.dispose();
		this.#processWatchers.clear();
	}

	async shutdown(): Promise<void> {
		await this.close();
	}

	async #ensureReady(record: HostRecord, stages: AcquireStages): Promise<void> {
		/*
		 * Someone else is already starting this host, so none of the stages below
		 * are ours to account for. Counted apart, because "waited on work another
		 * attach had begun" and "spent thirty seconds connecting" are the same
		 * number of milliseconds and want different answers.
		 */
		if (record.ready) {
			const sharedStartedAt = this.#clock();
			try {
				await record.ready;
			} finally {
				stages.sharedMs = this.#clock() - sharedStartedAt;
			}
			return;
		}
		record.ready = this.#startOrReattach(record, stages).finally(() => {
			record.ready = undefined;
		});
		try {
			await record.ready;
		} catch (error) {
			record.ready = undefined;
			throw error;
		}
	}

	#requireCurrent(record: HostRecord): void {
		if (record.stopping || this.#hosts.get(record.cwd) !== record) {
			throw new MicaError("invalid_state", `host for ${record.cwd} is stopping`, {
				retryable: true,
			});
		}
	}

	async #startOrReattach(record: HostRecord, stages: AcquireStages): Promise<void> {
		if (record.client && !record.dead) return;
		if (record.dead) {
			const lastRestartAt = record.lastRestartAt;
			if (lastRestartAt !== undefined && this.#clock() - lastRestartAt < this.#restartWindowMs) {
				throw new MicaError(
					"agent_unavailable",
					`host for ${record.cwd} restarted too recently; retry later`,
					{ retryable: true },
				);
			}
			record.lastRestartAt = this.#clock();
		}

		let client: HostClient | undefined;
		const connectStartedAt = this.#clock();
		try {
			/*
			 * Bounded like the attempts after it. A host that is already listening
			 * answers at once; one whose socket accepts and then says nothing would
			 * otherwise be waited on here with no limit at all, before the retry loop
			 * that does have one is ever reached.
			 */
			client = await this.#connectWithinAttempt(
				record.socketPath,
				this.#connectAttemptMs,
				record.stop.signal,
			);
		} catch {
			client = undefined;
		}
		stages.connectMs = this.#clock() - connectStartedAt;
		if (!client) this.#requireCurrent(record);
		if (!client) {
			const spawnStartedAt = this.#clock();
			const startup = new AbortController();
			const process = await this.#spawnHost(record, startup);
			stages.spawned = true;
			stages.spawnMs = this.#clock() - spawnStartedAt;
			const retryStartedAt = this.#clock();
			try {
				client = await this.#connectWithRetry(
					record.socketPath,
					AbortSignal.any([startup.signal, record.stop.signal]),
					stages,
				);
			} catch (error) {
				const failure = startup.signal.aborted ? await startup.signal.reason : error;
				if (record.process === process) this.#reap(record, process);
				throw failure;
			} finally {
				stages.retryMs = this.#clock() - retryStartedAt;
			}
		}
		let installed = false;
		try {
			this.#requireCurrent(record);
			const helloStartedAt = this.#clock();
			const hello = await client.connect();
			stages.helloMs = this.#clock() - helloStartedAt;
			if (hello.startup) stages.startup = hello.startup;
			this.#requireCurrent(record);
			if (hello.cwd !== record.cwd) {
				throw new Error(`host cwd mismatch: expected ${record.cwd}, got ${hello.cwd}`);
			}
			record.client = client;
			installed = true;
			record.dead = false;
			for (const sessionKey of hello.sessions) record.sessions.add(sessionKey);
			this.#watchClient(record, client);
			if (!record.process) this.#watchReattachedProcess(record, hello.pid);
			await this.#restoreActivity(record);
		} catch (error) {
			if (!installed) await client.close().catch(() => undefined);
			throw error;
		}
	}

	#rememberHostIdentity(record: HostRecord, key: string, state: SessionState): void {
		if (state.sessionPath && state.sessionId !== key && record.sessions.has(key)) {
			record.sessionAliases.set(state.sessionId, key);
		}
	}

	/** A server restart must not mistake an already-running child for an idle host. */
	async #restoreActivity(record: HostRecord): Promise<void> {
		for (const key of record.sessions) record.backgroundSessions.add(key);
		await Promise.all(
			[...record.sessions].map(async (key) => {
				const session = this.#session(record, key);
				const epoch = record.sessionEpochs.get(key);
				let observed = false;
				const remove = session.onEvent((event) => {
					if (event.type === "state" || event.type === "agent.start" || event.type === "agent.end")
						observed = true;
				});
				try {
					const { state } = await session.send<"state">({ type: "session.state" });
					if (!this.#stillCurrent(record, key, epoch)) return;
					this.#rememberHostIdentity(record, key, state);
					if (observed) return;
					if (state.isStreaming) record.busySessions.add(key);
					if (!sessionHasBackgroundWork(state)) record.backgroundSessions.delete(key);
				} catch {
					// Unknown activity is protected until a live state or session-gone event arrives.
				} finally {
					remove();
				}
			}),
		);
	}

	async #connectWithRetry(
		socketPath: string,
		signal: AbortSignal,
		stages: AcquireStages,
	): Promise<HostClient> {
		const deadline = performance.now() + this.#connectTimeoutMs;
		let delay = CONNECT_RETRY_MS;
		let lastError: unknown;
		let attempt = 0;
		while (performance.now() < deadline) {
			signal.throwIfAborted();
			attempt += 1;
			stages.retryAttempts = attempt;
			try {
				// Never wait past the deadline: with a short budget the attempt bound
				// would otherwise outlive the loop it belongs to.
				return await this.#connectWithinAttempt(
					socketPath,
					Math.min(this.#connectAttemptMs, Math.max(1, deadline - performance.now())),
					signal,
				);
			} catch (error) {
				lastError = error;
				signal.throwIfAborted();
				if (error instanceof ConnectAttemptTimeout) stages.retryTimeouts += 1;
				const remaining = deadline - performance.now();
				if (remaining <= 0) break;
				await sleep(Math.ceil(Math.min(delay, remaining)), undefined, { signal }).catch((error) => {
					signal.throwIfAborted();
					throw error;
				});
				delay = Math.min(delay * 2, MAX_CONNECT_RETRY_MS);
			}
		}
		signal.throwIfAborted();
		throw new MicaError(
			"agent_unavailable",
			`agent host did not become ready at ${socketPath} after ${attempt} attempts: ${String(lastError)}`,
			{ retryable: true },
		);
	}

	/**
	 * One attempt at the socket, abandoned if it does not land promptly.
	 *
	 * The attempt is not cancellable — nothing here can take back a connect that
	 * is sitting in a backlog — so a late one is closed rather than left holding a
	 * socket nobody will read. What matters is that the caller stops waiting on it.
	 */
	async #connectWithinAttempt(
		socketPath: string,
		allowanceMs: number,
		signal: AbortSignal,
	): Promise<HostClient> {
		signal.throwIfAborted();
		let settled = false;
		const attempt = this.#connect(socketPath).then((client) => {
			if (settled) void client.close().catch(() => undefined);
			return client;
		});
		const timer = Promise.withResolvers<never>();
		const abort = () => timer.reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		const handle = setTimeout(() => timer.reject(new ConnectAttemptTimeout()), allowanceMs);
		handle.unref?.();
		try {
			const client = await Promise.race([attempt, timer.promise]);
			settled = true;
			return client;
		} catch (error) {
			settled = true;
			// The connect may still land; it must not be left open behind us.
			void attempt.catch(() => undefined);
			throw error;
		} finally {
			clearTimeout(handle);
			signal.removeEventListener("abort", abort);
		}
	}

	async #spawnHost(record: HostRecord, startup: AbortController): Promise<HostProcess> {
		this.#processWatchers.get(record.socketPath)?.exit();
		const directory = dirname(record.socketPath);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		await chmod(directory, 0o700);
		this.#requireCurrent(record);
		const command = [
			...this.#hostCommand,
			"--cwd",
			record.cwd,
			"--agent-dir",
			this.#agentDir,
			...(this.#sessionsRoot !== undefined ? ["--sessions-root", this.#sessionsRoot] : []),
			"--socket",
			record.socketPath,
		];
		const process = await this.#spawn(command, {
			cwd: record.cwd,
			env: this.#env,
			stdout: "ignore",
			// Kept rather than ignored: a host that cannot start says why here, and
			// discarding it leaves only an exit code to explain a dead session.
			stderr: "pipe",
		});
		if (record.stopping || this.#hosts.get(record.cwd) !== record) {
			this.#reap(record, process);
			this.#requireCurrent(record);
		}
		record.process = process;
		record.stderrTail = "";
		const drained = this.#drainStderr(record, process);
		void process.exited.then(async (code) => {
			const status = process.signalCode ? `signal ${process.signalCode}` : `code ${code}`;
			const reason = `host exited with ${status}`;
			const failure = Promise.race([drained, Bun.sleep(50)]).then(() => {
				const tail = record.stderrTail.slice(-2048);
				return new MicaError("agent_unavailable", `${reason}${tail ? `: ${tail}` : ""}`, {
					retryable: true,
				});
			});
			startup.abort(failure);
			await failure;
			/*
			 * Only the process this record still owns gets to end it. A host whose
			 * transport died was killed and replaced; when the old one finally exits,
			 * its report must not be taken as the death of the one that took its
			 * place, which would drop a healthy client and spawn a third host onto the
			 * same socket path.
			 */
			if (record.process !== process) return;
			this.#admissionConnections.get(record.socketPath)?.onAdmissionExit?.();
			this.#admissionConnections.delete(record.socketPath);
			if (!record.stopping) this.#markDead(record, reason);
		});
		return process;
	}

	/**
	 * Read the host's stderr, and keep the tail of it.
	 *
	 * Two reasons, and the second is the one that bites. The comment on the spawn
	 * says stderr is piped rather than ignored so a host that cannot start can say
	 * why — but nothing read it, so it never said anything to anyone.
	 *
	 * And an unread pipe is not free. It holds about 64 KB, and a host that fills
	 * it blocks on its next write. A blocked host stops answering its socket while
	 * staying alive and listening, which is exactly the shape of "the agent host
	 * stopped answering" that cost a minute per attach and had no explanation.
	 * Draining it is what stops that, and keeping the tail is what explains it.
	 */
	async #drainStderr(record: HostRecord, process: HostProcess): Promise<void> {
		const stream = process.stderr;
		if (!stream) return;
		const decoder = new TextDecoder();
		const reader = stream.getReader();
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (record.process !== process) continue;
				record.stderrTail = (record.stderrTail + decoder.decode(value, { stream: true })).slice(
					-STDERR_TAIL_LIMIT,
				);
			}
		} catch {
			// Keep the bytes already read if the pipe closes with an error.
		} finally {
			reader.releaseLock();
		}
	}

	#watchReattachedProcess(record: HostRecord, pid: number): void {
		const admission = this.#admissionConnections.get(record.socketPath);
		const previous = this.#processWatchers.get(record.socketPath);
		if (previous?.pid === pid) {
			previous.add(admission?.onAdmissionExit);
			return;
		}
		previous?.exit();
		const callbacks = new Set<() => void>();
		const watcher = {
			pid,
			add: (exit: (() => void) | undefined) => {
				if (exit) callbacks.add(exit);
			},
			dispose: () => clearInterval(timer),
			exit: () => {
				watcher.dispose();
				for (const callback of callbacks) callback();
				callbacks.clear();
				if (this.#processWatchers.get(record.socketPath) === watcher) {
					this.#processWatchers.delete(record.socketPath);
					if (this.#admissionConnections.get(record.socketPath) === admission)
						this.#admissionConnections.delete(record.socketPath);
				}
			},
			check: () => {
				if (this.#processWatchers.get(record.socketPath) !== watcher || this.#processAlive(pid))
					return;
				watcher.exit();
				this.#markDead(record, "reattached host exited");
			},
		};
		watcher.add(admission?.onAdmissionExit);
		// The handshake has no process start identity, so PID reuse can delay cleanup.
		const timer = setInterval(watcher.check, 1000);
		timer.unref?.();
		this.#processWatchers.set(record.socketPath, watcher);
	}

	#watchClient(record: HostRecord, client: HostClient): void {
		record.removeClosedListener?.();
		record.removeClosedListener = client.onClosed((reason) => {
			if (!record.stopping) this.#markDead(record, reason);
			this.#processWatchers.get(record.socketPath)?.check();
		});
	}

	#observeSession(record: HostRecord, sessionKey: string): void {
		if (record.sessionClients.has(sessionKey) || !record.client) return;
		const session = record.client.session(sessionKey);
		record.sessionClients.set(sessionKey, session);
		/*
		 * Stamp this installation. `client.session` returns a cached object per
		 * key, so re-acquiring the same key registers a second set of listeners on
		 * the very same object and the first set stays live. The number is what
		 * separates them.
		 */
		const epoch = (record.sessionEpochs.get(sessionKey) ?? 0) + 1;
		record.sessionEpochs.set(sessionKey, epoch);
		session.onEvent((event) => {
			if (!this.#stillCurrent(record, sessionKey, epoch)) return;
			if (event.type === "agent.start") record.busySessions.add(sessionKey);
			else if (event.type === "agent.end") record.busySessions.delete(sessionKey);
			else if (event.type === "state") {
				if (sessionHasBackgroundWork(event.state)) record.backgroundSessions.add(sessionKey);
				else record.backgroundSessions.delete(sessionKey);
			}
			record.lastUsedAt = this.#clock();
		});
		/*
		 * A death can surface long after the fact, so this proves it is still the
		 * current generation before erasing anything. Without that check a stale
		 * listener wipes the ownership of whatever now holds this key, orphaning a
		 * live session inside a running host.
		 */
		session.onGone(() => {
			if (!this.#stillCurrent(record, sessionKey, epoch)) return;
			record.sessions.delete(sessionKey);
			record.pendingSessions.delete(sessionKey);
			record.busySessions.delete(sessionKey);
			record.backgroundSessions.delete(sessionKey);
			record.sessionClients.delete(sessionKey);
			for (const [alias, target] of record.sessionAliases) {
				if (target === sessionKey) record.sessionAliases.delete(alias);
			}
		});
	}

	#session(record: HostRecord, sessionKey: string): HostSessionClient {
		if (!record.client) throw new Error(`host for ${record.cwd} is not connected`);
		this.#observeSession(record, sessionKey);
		const session = record.sessionClients.get(sessionKey);
		if (!session) throw new Error(`could not create host session ${sessionKey}`);
		return session;
	}

	/**
	 * Whether `epoch` is still the live incarnation of `sessionKey`.
	 *
	 * Ownership teardown is keyed by a string, and a string is reused: a session
	 * can be released and re-acquired under the same key. The client object
	 * cannot tell those apart, because `HostClientImpl.session` caches one object
	 * per key and hands the same one back every time. So each installation gets a
	 * number instead, captured by the listeners it registers, and any path that
	 * erases ownership proves it is erasing its own generation.
	 */
	#stillCurrent(record: HostRecord, sessionKey: string, epoch: number | undefined): boolean {
		if (epoch === undefined) return false;
		return record.sessionEpochs.get(sessionKey) === epoch;
	}

	async #makeRoom(): Promise<void> {
		if (this.#hosts.size < this.#maxHosts) return;
		let victim: HostRecord | undefined;
		for (const record of this.#hosts.values()) {
			if (
				record.stopping ||
				record.ready ||
				record.pendingSessions.size > 0 ||
				record.closingSessions.size > 0
			)
				continue;
			if (record.busySessions.size > 0 || record.backgroundSessions.size > 0) continue;
			if (!victim || record.lastUsedAt < victim.lastUsedAt) victim = record;
		}
		if (!victim) {
			throw new MicaError(
				"capacity_exhausted",
				`all ${this.#maxHosts} agent hosts are busy; try again once a turn finishes`,
				{ retryable: true },
			);
		}
		const keys = [...victim.sessions];
		this.#onHostEvicted?.(this.#info(victim), keys);
		await this.#stopRecord(victim);
	}

	async #stopRecord(record: HostRecord): Promise<void> {
		if (record.stopping) {
			await record.ready?.catch(() => undefined);
			return;
		}
		const ready = record.ready;
		record.stopping = true;
		record.stop.abort(
			new MicaError("invalid_state", `host for ${record.cwd} is stopping`, {
				retryable: true,
			}),
		);
		this.#hosts.delete(record.cwd);
		record.removeClosedListener?.();
		record.removeClosedListener = undefined;
		for (const session of record.sessionClients.values())
			await session.close().catch(() => undefined);
		record.sessionClients.clear();
		await record.client?.close().catch(() => undefined);
		record.client = undefined;
		this.#reap(record);
		await ready?.catch(() => undefined);
	}

	/**
	 * End the process a record spawned, and forget it.
	 *
	 * Politely first. A host that still runs its event loop persists what it was
	 * writing and exits; one that does not is ended by force after a grace, so a
	 * wedged host cannot hold its socket path against its replacement. Forgetting
	 * it first is what lets the exit handler tell this process from the next one.
	 */
	#reap(record: HostRecord, process = record.process): void {
		if (!process) return;
		/*
		 * A process spawned after its record was stopped was never taken by it. The
		 * admission under this socket path belongs to whichever host connected there
		 * since, which may be the record's replacement, so it is left alone.
		 */
		const owned = record.process === process;
		if (owned) record.process = undefined;
		const admission = owned ? this.#admissionConnections.get(record.socketPath) : undefined;
		if (owned) this.#admissionConnections.delete(record.socketPath);
		let exited = false;
		const settle = (): void => {
			exited = true;
			admission?.onAdmissionExit?.();
		};
		void process.exited.then(settle, settle);
		try {
			process.kill();
		} catch {
			// Already gone, which is the outcome wanted.
		}
		const handle = setTimeout(() => {
			if (exited) return;
			try {
				process.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		}, KILL_GRACE_MS);
		handle.unref?.();
	}

	#markDead(record: HostRecord, reason: string): void {
		if (record.dead || record.stopping) return;
		record.dead = true;
		record.client = undefined;
		const interrupted = [...record.busySessions];
		const quarantined: string[] = [];
		for (const sessionKey of record.busySessions) {
			const key = this.#sessionKey(record.cwd, sessionKey);
			const deaths = (this.#deathCounts.get(key) ?? 0) + 1;
			this.#deathCounts.set(key, deaths);
			if (deaths >= 2) {
				this.#quarantined.add(key);
				quarantined.push(sessionKey);
			}
		}
		/*
		 * Said out loud, at last.
		 *
		 * The reason used to end here as `void reason`, and a host death wrote
		 * nothing anywhere. A socket that closed under a healthy host left only the
		 * commands that failed afterwards to explain itself, and they say
		 * "not connected" whatever killed it. Quarantine was invisible in the same
		 * way: a second death puts a session beyond retrying, silently.
		 */
		const info = this.#info(record);
		record.busySessions.clear();
		record.backgroundSessions.clear();
		record.sessionClients.clear();
		/*
		 * The host has these sessions no longer, whatever it believes: nothing can
		 * reach them through a transport that is gone. Kept, they counted against the
		 * host's capacity, and any adopted from a warm host stayed "held by a live
		 * agent host" for renames and deletes until the server restarted. Epochs and
		 * aliases stay: an epoch that restarted at one would let a stale listener
		 * mistake the next installation for its own.
		 */
		record.sessions.clear();
		record.pendingSessions.clear();
		/*
		 * And the process itself goes. A host whose socket closed under it was left
		 * running: after the restart window the pool connected to its still-listening
		 * socket, waited the whole hello timeout on a host that no longer answered,
		 * failed, re-armed the window and did it again, without end. That is what a
		 * conversation stuck on "connecting to the agent" was. A reattached host,
		 * which this server did not spawn, has no process here and is left alone.
		 */
		this.#reap(record);
		this.#onHostDied?.(info, {
			reason,
			stderr: record.stderrTail === "" ? undefined : record.stderrTail,
			interruptedSessionKeys: interrupted,
			quarantinedSessionKeys: quarantined,
		});
	}

	#newRecord(cwd: string, socketPath: string): HostRecord {
		return {
			cwd,
			socketPath,
			client: undefined,
			process: undefined,
			ready: undefined,
			dead: false,
			stopping: false,
			stop: new AbortController(),
			lastUsedAt: this.#clock(),
			lastRestartAt: undefined,
			sessions: new Set(),
			sessionAliases: new Map(),
			pendingSessions: new Set(),
			busySessions: new Set(),
			backgroundSessions: new Set(),
			closingSessions: new Set(),
			sessionEpochs: new Map(),
			stderrTail: "",
			sessionClients: new Map(),
			removeClosedListener: undefined,
		};
	}

	#requireClient(record: HostRecord): HostClient {
		if (!record.client || record.dead) throw new Error(`host for ${record.cwd} is unavailable`);
		return record.client;
	}

	#sessionKey(cwd: string, sessionKey: string): string {
		return `${cwd}\u0000${sessionKey}`;
	}

	#quarantineError(cwd: string, sessionKey: string): MicaError {
		return new MicaError(
			"agent_unavailable",
			`session ${sessionKey} is quarantined after causing repeated host failures in ${cwd}`,
			{ retryable: false },
		);
	}

	#info(record: HostRecord): HostInfo {
		return {
			cwd: record.cwd,
			socketPath: record.socketPath,
			lastUsedAt: record.lastUsedAt,
			dead: record.dead,
			sessionKeys: [...record.sessions],
		};
	}
}
export function socketPathFor(
	cwd: string,
	agentDir: string,
	runDir = join(agentDir, "run", "hosts"),
): string {
	const name = hostSocketName(cwd);
	const preferred = join(runDir, name);
	if (Buffer.byteLength(preferred) <= SOCKET_PATH_LIMIT) return preferred;
	const uid = typeof process.getuid === "function" ? process.getuid() : 0;
	return join("/tmp", `mica-hosts-${uid}`, name);
}

function cleanHostEnvironment(overrides?: Record<string, string>): Record<string, string> {
	const environment: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) environment[name] = value;
	}
	for (const [name, value] of Object.entries(overrides ?? {})) environment[name] = value;
	for (const name of ["PI_CODING_AGENT_DIR", "PI_CONFIG_FILES", "PI_PROFILE", "OMP_PROFILE"]) {
		delete environment[name];
	}
	return environment;
}

function defaultHostCommand(): string[] {
	const main = Bun.resolveSync("@mica/agent-host/main", import.meta.dir);
	return [...BUN_IN_REPOSITORY, main];
}

const defaultHostSpawner: HostSpawner = (command, options) =>
	Bun.spawn(command, {
		cwd: options.cwd,
		env: options.env,
		stdout: options.stdout,
		stderr: options.stderr,
	});
