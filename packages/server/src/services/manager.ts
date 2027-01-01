import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	type GitHubWatchStatus,
	MicaError,
	type ServiceDefinition,
	type ServiceDefinitionInput,
	type ServiceInfo,
} from "@mica/protocol";
import { appended, appendInOrder } from "../append-queue.ts";
import type { JobSilence } from "../github/watches.ts";
import type { PcRunOutcome } from "../pc/access.ts";
import { format } from "../pc/tools.ts";
import { writeFileAtomically } from "../settings/store.ts";
import type { TerminalManager } from "../terminal/manager.ts";
import { stripTerminalControls } from "../terminal/output.ts";
import {
	listenerOwnsHost,
	listenersOnce,
	listeningTargetsForProcessTree,
	type ProcPortDiscoveryOptions,
	type ServiceTarget,
} from "./ports.ts";
import { ServiceDefinitionStore } from "./store.ts";
import { portOpen, readiness, readServiceLogs } from "./tools.ts";

export const MAX_SERVICE_OUTPUT_BYTES = 32 * 1024;
export const MAX_SERVICES_PER_SESSION = 8;
export const MAX_SERVICES_TOTAL = 32;
/** `mica-runner` runs 8 commands at once, and the ones an agent waits for need room beside jobs. */
export const MAX_JOBS_PER_PC = 4;
export const SERVICE_OUTPUT_FLUSH_MS = 50;
export const SERVICE_PORT_SWEEP_MS = 250;
export const SERVICE_STOP_GRACE_MS = 3_000;
/**
 * How long a running job prints nothing before its session is woken to look: once, and a last
 * time if it is ever quiet for an hour. Every wake costs a turn.
 */
export const JOB_SILENCES_MS: readonly number[] = [10 * 60_000, 60 * 60_000];
/** How much of its output a job wakes its session with. */
const WAKE_OUTPUT_LINES = 40;

type RunningRecord = Pick<
	ServiceInfo,
	| "id"
	| "kind"
	| "sessionId"
	| "projectId"
	| "agentId"
	| "name"
	| "command"
	| "cwd"
	| "pc"
	| "definitionId"
	| "startedAt"
	| "logPath"
> & {
	hadPort?: boolean;
	ready?: unknown;
	jobTimeoutMs?: number;
};

type ServiceRecord = {
	info: ServiceInfo;
	hadPort?: boolean;
	ready?: unknown;
	jobTimeoutMs?: number;
	targets?: ServiceTarget[];
	process?: ChildProcess;
	/** Ends a job on a PC. */
	pcAbort?: AbortController;
	terminalId?: string;
	pid?: number;
	pendingControl: string;
	lastOutputAt?: number;
	stopping: boolean;
	/** The process is over. Its final status follows in `settled`, once its log can be read. */
	finished: boolean;
	settled?: Promise<void>;
	rootExited: Promise<void>;
	resolveRootExited: () => void;
	updateTimer?: ReturnType<typeof setTimeout>;
	stopPromise?: Promise<ServiceInfo>;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	timeoutReason?: string;
};

export type ServiceSpawner = (command: string, options: { cwd: string }) => ChildProcess;

/** Where a job runs when that is not the server. The run is already allowed by the user. */
export type PcJob = NonNullable<ServiceInfo["pc"]> & {
	run(id: string, signal: AbortSignal, output: (chunk: string) => void): Promise<PcRunOutcome>;
};

export type ServiceManagerOptions = {
	stateDir?: string;
	onJobFinished?: (id: string) => void;
	/** This server lost track of a job that a PC may go on with until then. */
	onPcJobLost?: (deviceId: string, id: string, until: number) => void;
	noticeOwner?: (sessionId: string, text: string) => void | Promise<void>;
	onUpdate?: (service: ServiceInfo) => void;
	terminal?: TerminalManager;
	definitions?: ServiceDefinitionStore;
	getSessionCwd?: (sessionId: string) => Promise<string>;
	spawn?: ServiceSpawner;
	discoverTargets?: (
		pid: number,
		options?: ProcPortDiscoveryOptions,
	) => ServiceTarget[] | undefined;
	clock?: () => number;
	maxServicesPerSession?: number;
	maxServicesTotal?: number;
	maxOutputBytes?: number;
	outputFlushMs?: number;
	portSweepMs?: number;
	stopGraceMs?: number;
};

/** Owns long-lived command processes; unlike an action, a service has no turn timeout. */
export class ServiceManager {
	readonly #onUpdate: (service: ServiceInfo) => void;
	readonly #spawn: ServiceSpawner;
	readonly #terminal: TerminalManager | undefined;
	readonly #definitions: ServiceDefinitionStore | undefined;
	readonly #getSessionCwd: ((sessionId: string) => Promise<string>) | undefined;
	readonly #discoverTargets: NonNullable<ServiceManagerOptions["discoverTargets"]>;
	readonly #clock: () => number;
	readonly #maxServicesPerSession: number;
	readonly #maxServicesTotal: number;
	readonly #maxOutputBytes: number;
	readonly #outputFlushMs: number;
	readonly #stopGraceMs: number;
	readonly #services = new Map<string, ServiceRecord>();
	readonly #restarting = new Set<string>();
	readonly #portSweep: ReturnType<typeof setInterval> | undefined;
	#stopping = false;
	readonly #logDir: string;
	readonly #runningPath?: string;
	#persistTimer?: ReturnType<typeof setTimeout>;
	#persisting = Promise.resolve();
	#restoring = false;
	readonly #noticeOwner: ServiceManagerOptions["noticeOwner"];

	constructor(private readonly options: ServiceManagerOptions = {}) {
		this.#logDir = join(options.stateDir ?? tmpdir(), "mica", "services", "logs");
		if (options.stateDir) this.#runningPath = join(dirname(this.#logDir), "running.json");
		this.#noticeOwner = options.noticeOwner;
		this.#onUpdate = options.onUpdate ?? (() => undefined);
		this.#spawn = options.spawn ?? spawnServiceProcess;
		this.#terminal = options.terminal;
		this.#definitions = options.definitions;
		this.#getSessionCwd = options.getSessionCwd;
		this.#discoverTargets = options.discoverTargets ?? listeningTargetsForProcessTree;
		this.#clock = options.clock ?? Date.now;
		this.#maxServicesPerSession = options.maxServicesPerSession ?? MAX_SERVICES_PER_SESSION;
		this.#maxServicesTotal = options.maxServicesTotal ?? MAX_SERVICES_TOTAL;
		this.#maxOutputBytes = options.maxOutputBytes ?? MAX_SERVICE_OUTPUT_BYTES;
		this.#outputFlushMs = options.outputFlushMs ?? SERVICE_OUTPUT_FLUSH_MS;
		this.#stopGraceMs = options.stopGraceMs ?? SERVICE_STOP_GRACE_MS;
		const portSweepMs = options.portSweepMs ?? SERVICE_PORT_SWEEP_MS;
		if (portSweepMs > 0) {
			this.#portSweep = setInterval(() => this.#refreshAllPorts(), portSweepMs);
			this.#portSweep.unref?.();
		}
	}

	async start(input: {
		sessionId: string;
		agentId?: string;
		boundCwd: string;
		name: string;
		command: string;
		cwd: string;
		definitionId?: string;
		jobTimeoutMs?: number;
		ready?: unknown;
		recovering?: boolean;
		pc?: PcJob;
		/** Reuse an id, for a restart. Absent for a fresh service. */
		id?: string;
	}): Promise<ServiceInfo> {
		if (this.#stopping) throw new MicaError("invalid_state", "service manager is stopping");
		const { pc } = input;
		const serviceCwd = pc ? input.cwd : await ServiceDefinitionStore.canonicalDirectory(input.cwd);
		// Without a project, only the conversation whose access it runs under sees it or stops it.
		const projectId = pc ? undefined : await this.projectId(serviceCwd);
		await mkdir(this.#logDir, { recursive: true, mode: 0o700 });
		if (this.#stopping) throw new MicaError("invalid_state", "service manager is stopping");
		const name = input.name.trim();
		if (name.length === 0 || name.length > 200)
			throw new MicaError("invalid_request", "service name must be 1 to 200 characters");
		if (input.command.length === 0 || input.command.length > 128 * 1024) {
			throw new MicaError("invalid_request", "service command must be 1 to 131072 characters");
		}
		if (input.command.trim().length === 0)
			throw new MicaError("invalid_request", "service command must not be blank");
		if (this.#activeCountForSession(input.sessionId) >= this.#maxServicesPerSession) {
			throw new MicaError(
				"capacity_exhausted",
				`the session already has ${this.#maxServicesPerSession} active services`,
			);
		}
		if (this.#activeCount() >= this.#maxServicesTotal) {
			throw new MicaError(
				"capacity_exhausted",
				`the server already has ${this.#maxServicesTotal} active services`,
			);
		}
		if (pc && this.#activeCountOnPc(pc.deviceId) >= MAX_JOBS_PER_PC)
			throw new MicaError(
				"capacity_exhausted",
				`${pc.deviceName} already runs ${MAX_JOBS_PER_PC} jobs`,
			);

		let resolveRootExited!: () => void;
		const rootExited = new Promise<void>((resolve) => {
			resolveRootExited = resolve;
		});
		const serviceId = input.id ?? randomUUID();
		const logPath = join(this.#logDir, `${serviceId}.log`);
		appendToLog(logPath, input.id ? "\n=== Restart ===\n" : "");
		const info: ServiceInfo = {
			id: serviceId,
			kind: input.jobTimeoutMs === undefined ? "service" : "job",
			projectId,
			logPath,
			sessionId: input.sessionId,
			...(input.agentId ? { agentId: input.agentId } : {}),
			...(input.definitionId ? { definitionId: input.definitionId } : {}),
			...(pc ? { pc: { deviceId: pc.deviceId, deviceName: pc.deviceName } } : {}),
			...(this.#terminal && !pc ? { terminalId: serviceId } : {}),
			name,
			command: input.command,
			cwd: serviceCwd,
			status: "starting",
			ports: [],
			output: "",
			truncated: false,
			startedAt: this.#clock(),
		};
		const record: ServiceRecord = {
			info,
			ready: input.ready,
			jobTimeoutMs: input.jobTimeoutMs,
			hadPort: input.recovering,
			terminalId: info.terminalId,
			pendingControl: "",
			stopping: false,
			finished: false,
			rootExited,
			resolveRootExited,
		};
		this.#services.set(info.id, record);
		this.#schedulePersist();
		this.#publish(record);

		if (pc) {
			void this.#runOnPc(record, pc);
		} else if (this.#terminal) {
			try {
				const terminal = await this.#terminal.open({
					id: serviceId,
					sessionId: input.sessionId,
					cwd: serviceCwd,
					cols: 120,
					rows: 40,
					serviceOwned: true,
					command: input.command,
					onOutput: (chunk) => void this.#appendOutput(record, chunk),
					onExit: (result) => this.#onTerminalExit(record, result),
				});
				record.terminalId = terminal.id;
				record.pid = terminal.pid;
				if (!record.finished && !record.stopping) {
					record.info = { ...record.info, status: "running" };
					this.#publish(record);
					this.#refreshPorts(record);
				}
			} catch (error) {
				this.#finish(record, "failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		} else {
			try {
				const child = this.#spawn(input.command, { cwd: serviceCwd });
				record.process = child;
				this.#attachOutput(record, child.stdout);
				this.#attachOutput(record, child.stderr);
				child.once("spawn", () => this.#onSpawn(record, child));
				child.once("error", (error) => this.#onError(record, error));
				child.once("exit", () => {
					if (child.pid !== undefined && process.platform !== "win32") {
						try {
							process.kill(-child.pid, "SIGKILL");
						} catch {
							/* Group already exited. */
						}
					}
				});
				child.once("close", (code, signal) => this.#onExit(record, code, signal));
			} catch (error) {
				this.#finish(record, "failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		const timeout = input.jobTimeoutMs;
		// The PC ends its own, and says so.
		if (timeout !== undefined && !pc && !record.finished) {
			record.timeoutTimer = setTimeout(
				() => {
					if (record.stopping) return;
					record.timeoutReason = `timed out after ${timeout / 1000}s`;
					void this.stop(serviceId);
				},
				Math.max(0, timeout - (this.now() - info.startedAt)),
			);
			record.timeoutTimer.unref();
		}
		await record.settled;
		return this.#snapshot(record);
	}

	/**
	 * Run a finished service again, keeping its id.
	 *
	 * The transcript card that announced the service is anchored to the tool call that
	 * started it and keyed by this id, and so is any forwarding a client holds. A new id
	 * would orphan both; the same id lets the card and the switch follow the process that
	 * took over. Only a finished service can be restarted: stop a live one first.
	 */
	async restart(serviceId: string, actor?: ServiceInfo["stoppedBy"]): Promise<ServiceInfo> {
		if (this.#stopping) throw new MicaError("invalid_state", "service manager is stopping");
		const previous = this.#services.get(serviceId);
		if (!previous) throw new MicaError("invalid_state", `no service with id ${serviceId}`);
		if (previous.info.kind === "job")
			throw new MicaError("invalid_state", "only services can restart");
		if (this.#restarting.has(serviceId))
			throw new MicaError("invalid_state", `service ${serviceId} is already restarting`);
		this.#restarting.add(serviceId);
		try {
			await this.stop(serviceId);
			if (this.#terminal && previous.terminalId)
				await this.#terminal.close(previous.terminalId, { force: true });
			const service = await this.start({
				sessionId: previous.info.sessionId,
				...(previous.info.agentId ? { agentId: previous.info.agentId } : {}),
				boundCwd: previous.info.cwd,
				name: previous.info.name,
				command: previous.info.command,
				cwd: previous.info.cwd,
				...(previous.info.definitionId ? { definitionId: previous.info.definitionId } : {}),
				id: serviceId,
				ready: previous.ready,
			});
			this.#noticeActor(service, actor, "restarted");
			return service;
		} finally {
			this.#restarting.delete(serviceId);
		}
	}

	async projectId(cwd: string): Promise<string> {
		return ServiceDefinitionStore.projectId(cwd);
	}

	/** The project whose services a session sees, or undefined when it has none. */
	async visibleProjectId(sessionId: string, cwd?: string): Promise<string | undefined> {
		return (
			cwd
				? this.projectId(cwd)
				: this.#project(sessionId).then(({ canonical }) => this.projectId(canonical))
		).catch(() => undefined);
	}

	async listVisible(sessionId: string, cwd?: string): Promise<ServiceInfo[]> {
		const projectId = await this.visibleProjectId(sessionId, cwd);
		return this.list().filter(
			(service) =>
				service.sessionId === sessionId ||
				(projectId !== undefined && service.projectId === projectId),
		);
	}

	async requireVisible(sessionId: string, serviceId: string, cwd?: string): Promise<ServiceInfo> {
		const service = (await this.listVisible(sessionId, cwd)).find(({ id }) => id === serviceId);
		if (!service) throw new MicaError("invalid_state", `no visible service with id ${serviceId}`);
		return service;
	}

	now(): number {
		return this.#clock();
	}

	async sweep(): Promise<void> {
		const cutoff = this.#clock() - 86_400_000;
		const closing: Promise<void>[] = [];
		for (const [id, { info, terminalId }] of this.#services) {
			if (info.finishedAt === undefined || info.finishedAt >= cutoff || this.#restarting.has(id))
				continue;
			this.#services.delete(id);
			if (info.logPath) closing.push(rm(info.logPath, { force: true }));
			if (terminalId && this.#terminal)
				closing.push(this.#terminal.close(terminalId, { force: true }));
		}
		await Promise.all(closing);
		let files: string[];
		try {
			files = await readdir(this.#logDir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const file of files) {
			if (!file.endsWith(".log") || this.#services.has(file.slice(0, -4))) continue;
			const path = join(this.#logDir, file);
			const info = await stat(path).catch(() => undefined);
			if (info?.isFile() && info.mtimeMs < cutoff && !this.#services.has(file.slice(0, -4)))
				await rm(path, { force: true });
		}
	}

	#noticeActor(
		service: ServiceInfo,
		actor: ServiceInfo["stoppedBy"],
		action: "stopped" | "restarted",
	): void {
		if (service.kind !== "service" || !actor || isOwner(actor, service)) return;
		this.#notice(
			service.sessionId,
			`Service ${service.name} (${service.id}) ${action} by ${actorName(actor)}.`,
		);
	}

	#notice(sessionId: string, text: string): void {
		void Promise.resolve()
			.then(() => this.#noticeOwner?.(sessionId, text))
			.catch((error) => {
				console.warn("Could not deliver service notice", error);
			});
	}

	/** List all services, or only the services owned by one session/workspace. */
	list(filter: string | { sessionId?: string; cwd?: string } = {}, cwd?: string): ServiceInfo[] {
		const options =
			typeof filter === "string" ? { sessionId: filter, ...(cwd ? { cwd } : {}) } : filter;
		return [...this.#services.values()]
			.filter(
				(record) =>
					(options.sessionId === undefined || record.info.sessionId === options.sessionId) &&
					(options.cwd === undefined || record.info.cwd === options.cwd),
			)
			.map((record) => this.#snapshot(record));
	}

	get(serviceId: string, refreshPorts = false): ServiceInfo | undefined {
		const record = this.#services.get(serviceId);
		if (record && refreshPorts) this.#refreshPorts(record);
		return record ? this.#snapshot(record) : undefined;
	}

	async pollJob(
		id: string,
	): Promise<{ status: GitHubWatchStatus; detail?: string; silence?: JobSilence }> {
		const record = this.#services.get(id);
		const pc = record?.info.pc;
		if (!record || (record.info.status === "interrupted" && !record.info.error))
			return {
				status: "failed",
				detail: pc
					? `The job was cut off by a mica restart while it ran on ${pc.deviceName}. The outcome is unknown and it was not rerun; check before running it again.`
					: "The job was cut off by a mica restart; it was not rerun.",
			};
		const { info } = record;
		if (info.finishedAt === undefined) return { status: "pending", silence: this.#silence(record) };
		// The session that stopped its own job already knows, so it gets nothing to wake up for.
		if (info.stoppedBy && isOwner(info.stoppedBy, info)) return { status: "stopped" };
		const output = await readServiceLogs(info, { tail: WAKE_OUTPUT_LINES }).then(
			(log) => log.output,
			() => lastLines(info.output),
		);
		const status = record.timeoutReason
			? "timed_out"
			: info.status === "exited"
				? "passed"
				: info.status === "stopped"
					? "stopped"
					: "failed";
		return {
			status,
			detail: JSON.stringify({
				stoppedBy: info.stoppedBy && actorName(info.stoppedBy),
				exitCode: info.exitCode ?? null,
				elapsedMs: info.finishedAt - info.startedAt,
				error: info.error,
				// A session on a PC has no tool that reads this path.
				...(pc ? {} : { logPath: info.logPath }),
				output,
			}),
		};
	}

	#silence({ info, lastOutputAt, stopping, finished }: ServiceRecord): JobSilence | undefined {
		if (stopping || finished) return undefined;
		const since = lastOutputAt ?? info.startedAt;
		const level = JOB_SILENCES_MS.filter((limit) => this.now() - since >= limit).length;
		return level ? { level, since, output: lastLines(info.output) } : undefined;
	}

	async listDefinitions(sessionId: string): Promise<ServiceDefinition[]> {
		const project = await this.#project(sessionId);
		return this.#definitionStore().list(project.canonical, [project.raw]);
	}

	async saveDefinition(
		sessionId: string,
		input: ServiceDefinitionInput,
	): Promise<ServiceDefinition> {
		const project = await this.#project(sessionId);
		return this.#definitionStore().save(project.canonical, input, [project.raw]);
	}

	async deleteDefinition(sessionId: string, definitionId: string): Promise<void> {
		const project = await this.#project(sessionId);
		return this.#definitionStore().delete(project.canonical, definitionId, [project.raw]);
	}

	async startDefinition(sessionId: string, definitionId: string): Promise<ServiceInfo> {
		const project = await this.#project(sessionId);
		const definition = (await this.#definitionStore().list(project.canonical, [project.raw])).find(
			(candidate) => candidate.id === definitionId,
		);
		const projectCwd = await ServiceDefinitionStore.checkoutRoot(project.canonical);
		if (!definition)
			throw new MicaError("invalid_state", `service definition ${definitionId} was not found`);
		const cwd = await ServiceDefinitionStore.relativeDirectory(projectCwd, definition.cwd);
		return this.start({
			sessionId,
			boundCwd: projectCwd,
			name: definition.name,
			command: definition.command,
			cwd,
			definitionId: definition.id,
		});
	}

	/** True only while this manager still owns a live listening port. */
	isServicePort(serviceId: string, port: number): boolean {
		return this.serviceHost(serviceId, port) !== undefined;
	}

	serviceHost(serviceId: string, port: number, refresh = false): "127.0.0.1" | "::1" | undefined {
		const targets = this.listeningTargets(serviceId, refresh);
		return (["127.0.0.1", "::1"] as const).find((host) =>
			targets?.some((target) => target.port === port && listenerOwnsHost(target.host, host)),
		);
	}

	listeningTargets(serviceId: string, refresh = false): readonly ServiceTarget[] | undefined {
		const record = this.#services.get(serviceId);
		if (!record || record.finished || record.stopping || record.info.status !== "running")
			return [];
		if (refresh) this.#refreshPorts(record);
		return (this.#terminal ? record.pid : record.process?.pid) === undefined ? [] : record.targets;
	}

	async stop(serviceId: string, actor?: ServiceInfo["stoppedBy"]): Promise<ServiceInfo> {
		const record = this.#services.get(serviceId);
		if (!record) throw new MicaError("invalid_state", `no service with id ${serviceId}`);
		if (record.finished) {
			await record.settled;
			return this.#snapshot(record);
		}
		if (record.stopPromise) return record.stopPromise;
		record.stopping = true;
		if (actor) record.info = { ...record.info, stoppedBy: actor };
		this.#noticeActor(record.info, actor, "stopped");
		record.stopPromise = this.#stopRecord(record);
		return record.stopPromise;
	}

	async stopSession(sessionId: string): Promise<void> {
		await Promise.allSettled(
			[...this.#services.values()]
				.filter((record) => record.info.sessionId === sessionId && !record.finished)
				.map((record) => this.stop(record.info.id)),
		);
	}

	/** Move live records when a plan handoff changes the server-owned session id. */
	rekeySession(fromSessionId: string, toSessionId: string): void {
		if (fromSessionId === toSessionId) return;
		for (const record of this.#services.values()) {
			if (record.info.sessionId !== fromSessionId) continue;
			record.info = { ...record.info, sessionId: toSessionId };
			this.#publish(record);
			// Revoking the new session's access would not reach a run under the old one's.
			if (record.info.pc) void this.stop(record.info.id);
		}
		this.#schedulePersist();
	}

	async stopAll(): Promise<void> {
		if (this.#stopping) return;
		if (this.#persistTimer !== undefined) this.#persist();
		this.#stopping = true;
		if (this.#portSweep !== undefined) clearInterval(this.#portSweep);
		await Promise.allSettled(
			[...this.#services.values()].map((record) => this.stop(record.info.id)),
		);
		await this.#persisting;
	}

	async restore(after: Promise<unknown> = Promise.resolve()): Promise<void> {
		if (!this.#runningPath) return;
		this.#restoring = true;
		const notices = new Map<string, { restarted: string[]; skipped: string[] }>();
		let loaded = false;
		try {
			const file = Bun.file(this.#runningPath);
			const entries: RunningRecord[] = (await file.exists()) ? await file.json() : [];
			loaded = true;
			await Promise.all(
				entries.map(async ({ hadPort, ready, jobTimeoutMs, ...saved }) => {
					let error: string | undefined;
					let result: ServiceInfo | undefined;
					if (saved.kind === "service" && hadPort) {
						try {
							const check = ready === undefined ? undefined : readiness(ready);
							const port = check?.ownedPort;
							if (
								check &&
								port !== undefined &&
								(
									await Promise.all(
										check.hosts.map((host) => portOpen(port, host, AbortSignal.timeout(250))),
									)
								).some(Boolean)
							) {
								throw new Error(`port ${port} is already in use`);
							}
							result = await this.start({
								...saved,
								pc: undefined,
								boundCwd: saved.cwd,
								ready,
								recovering: true,
							});
							error = result.error;
						} catch (cause) {
							error = cause instanceof Error ? cause.message : String(cause);
						}
					}
					const restarted =
						result !== undefined && result.status !== "failed" && result.finishedAt === undefined;
					if (!result) {
						const record: ServiceRecord = {
							info: {
								...saved,
								status: error ? "failed" : "interrupted",
								error,
								finishedAt: this.now(),
								ports: [],
								output: "",
								truncated: false,
							},
							ready,
							jobTimeoutMs,
							pendingControl: "",
							finished: true,
							stopping: false,
							rootExited: Promise.resolve(),
							resolveRootExited: () => undefined,
						};
						this.#services.set(saved.id, record);
						this.#publish(record);
						if (saved.pc && this.#mayRunOn(record))
							this.options.onPcJobLost?.(
								saved.pc.deviceId,
								saved.id,
								saved.startedAt + (jobTimeoutMs ?? 0),
							);
					}
					if (saved.kind === "service") {
						const notice = notices.get(saved.sessionId) ?? { restarted: [], skipped: [] };
						if (restarted) notice.restarted.push(saved.name);
						else notice.skipped.push(error ? `${saved.name} (${error})` : saved.name);
						notices.set(saved.sessionId, notice);
					}
				}),
			);
		} finally {
			this.#restoring = false;
			if (loaded && !this.#stopping) await this.#persist();
		}
		// Sent after interrupted sessions re-attach, since a notice never reaches a session without a host.
		await after;
		for (const [sessionId, { restarted, skipped }] of notices) {
			this.#notice(
				sessionId,
				[
					"Services after mica restart:",
					...(restarted.length ? [`Restarted: ${restarted.join(", ")}`] : []),
					...(skipped.length ? [`Not restarted: ${skipped.join(", ")}`] : []),
				].join("\n"),
			);
		}
	}

	#schedulePersist(): void {
		if (!this.#runningPath || this.#stopping || this.#restoring || this.#persistTimer !== undefined)
			return;
		this.#persistTimer = setTimeout(() => {
			void this.#persist();
		}, this.#outputFlushMs);
		this.#persistTimer.unref();
	}

	#persist(): Promise<void> {
		clearTimeout(this.#persistTimer);
		this.#persistTimer = undefined;
		const path = this.#runningPath;
		if (!path) return this.#persisting;
		const entries = [...this.#services.values()]
			.filter((record) => !record.finished || this.#mayRunOn(record))
			.map(({ info, hadPort, ready, jobTimeoutMs }): RunningRecord => {
				const {
					id,
					kind,
					sessionId,
					projectId,
					agentId,
					name,
					command,
					cwd,
					pc,
					definitionId,
					startedAt,
					logPath,
				} = info;
				return {
					id,
					kind,
					sessionId,
					projectId,
					agentId,
					name,
					command,
					cwd,
					pc,
					definitionId,
					startedAt,
					logPath,
					hadPort,
					ready,
					jobTimeoutMs,
				};
			});
		this.#persisting = this.#persisting
			.then(async () => {
				await mkdir(dirname(path), { recursive: true, mode: 0o700 });
				await writeFileAtomically(path, JSON.stringify(entries));
			})
			.catch((error) => console.warn("Could not persist running services", error));
		return this.#persisting;
	}

	#definitionStore(): ServiceDefinitionStore {
		if (!this.#definitions)
			throw new MicaError("internal", "service definition store is unavailable");
		return this.#definitions;
	}

	async #project(sessionId: string): Promise<{ raw: string; canonical: string }> {
		if (!this.#getSessionCwd)
			throw new MicaError("internal", "service session cwd resolver is unavailable");
		const raw = await this.#getSessionCwd(sessionId);
		return { raw, canonical: await ServiceDefinitionStore.canonicalDirectory(raw) };
	}

	#activeCount(): number {
		return [...this.#services.values()].filter(({ info }) => info.finishedAt === undefined).length;
	}

	#activeCountOnPc(deviceId: string): number {
		return [...this.#services.values()].filter(
			({ info }) => info.pc?.deviceId === deviceId && info.finishedAt === undefined,
		).length;
	}

	/** The PC never said how this job ended, so it is kept for the next start to stop it there. */
	#mayRunOn({ info, jobTimeoutMs = 0 }: ServiceRecord): boolean {
		return (
			info.pc !== undefined &&
			info.status === "interrupted" &&
			info.startedAt + jobTimeoutMs > this.#clock()
		);
	}

	#activeCountForSession(sessionId: string): number {
		return [...this.#services.values()].filter(
			({ info }) => info.sessionId === sessionId && info.finishedAt === undefined,
		).length;
	}

	#attachOutput(record: ServiceRecord, stream: NodeJS.ReadableStream | null): void {
		stream?.on("data", (chunk: Buffer | string) => {
			if (record.finished) return;
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			if (this.#appendOutput(record, text)) return;
			stream.pause();
			void appended(record.info.logPath ?? "").then(() => stream.resume());
		});
	}

	/** False when the log is falling behind and the source should pause. */
	#appendOutput(record: ServiceRecord, chunk: string): boolean {
		if (chunk.length === 0) return true;
		record.lastOutputAt = this.now();
		const clean = cleanServiceOutput(record, chunk);
		if (clean.length === 0 || record.finished) return true;
		const keepsUp = !record.info.logPath || appendToLog(record.info.logPath, clean);
		const bytes = Buffer.from(`${record.info.output}${clean}`, "utf8");
		let output = bytes;
		if (bytes.byteLength > this.#maxOutputBytes) {
			output = bytes.subarray(bytes.byteLength - this.#maxOutputBytes);
			record.info = { ...record.info, truncated: true };
		}
		record.info = { ...record.info, output: utf8Suffix(output) };
		this.#schedulePublish(record);
		return keepsUp;
	}

	async #runOnPc(record: ServiceRecord, pc: PcJob): Promise<void> {
		const abort = new AbortController();
		record.pcAbort = abort;
		record.info = { ...record.info, status: "running" };
		this.#publish(record);
		const outcome = await pc
			.run(record.info.id, abort.signal, (chunk) => this.#appendOutput(record, chunk))
			.catch(
				(error): PcRunOutcome => ({
					status: "error",
					message: error instanceof Error ? error.message : String(error),
				}),
			);
		record.resolveRootExited();
		if (outcome.status === "ok" && outcome.op === "shell") {
			const exitCode = outcome.exitCode ?? undefined;
			if (exitCode === 0) this.#finish(record, "exited", { exitCode });
			else
				this.#finish(record, "failed", {
					exitCode,
					error: `job exited with code ${exitCode ?? "unknown"}`,
				});
			return;
		}
		if (outcome.status === "cancelled") {
			this.#finish(
				record,
				"stopped",
				record.stopping ? {} : { error: `Stopped on ${pc.deviceName}.` },
			);
			return;
		}
		if (outcome.status === "timeout")
			record.timeoutReason = `timed out after ${(record.jobTimeoutMs ?? 0) / 1000}s`;
		const result = format(outcome);
		this.#finish(record, outcome.unknown ? "interrupted" : "failed", {
			error: typeof result === "string" ? result : result.output,
		});
	}

	#onTerminalExit(record: ServiceRecord, result: { exitCode?: number; cancelled: boolean }): void {
		record.resolveRootExited();
		if (record.finished) return;
		if (record.stopping || this.#stopping || result.cancelled) {
			this.#finish(record, "stopped", {
				...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
			});
			return;
		}
		if (result.exitCode === 0) this.#finish(record, "exited", { exitCode: 0 });
		else
			this.#finish(record, "failed", {
				...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
				error: `service exited with code ${result.exitCode ?? "unknown"}`,
			});
	}

	#onSpawn(record: ServiceRecord, child: ChildProcess): void {
		if (record.finished) {
			this.#signal(child.pid, "SIGKILL");
			return;
		}
		if (record.stopping || this.#stopping) {
			void this.#stopRecord(record);
			return;
		}
		record.info = { ...record.info, status: "running" };
		this.#publish(record);
		this.#refreshPorts(record);
	}

	#onError(record: ServiceRecord, error: Error): void {
		if (record.finished) return;
		if (record.stopping || this.#stopping) {
			this.#finish(record, "stopped");
			return;
		}
		this.#finish(record, "failed", { error: error.message });
	}

	#onExit(record: ServiceRecord, code: number | null, signal: NodeJS.Signals | null): void {
		record.resolveRootExited();
		if (record.finished) return;
		if (record.stopping || this.#stopping) {
			this.#finish(record, "stopped", { exitCode: code ?? undefined });
			return;
		}
		if (code === 0) {
			this.#finish(record, "exited", { exitCode: 0 });
			return;
		}
		this.#finish(record, "failed", {
			exitCode: code ?? undefined,
			error: signal
				? `service terminated by ${signal}`
				: `service exited with code ${code ?? "unknown"}`,
		});
	}

	async #stopRecord(record: ServiceRecord): Promise<ServiceInfo> {
		if (record.pcAbort) {
			record.pcAbort.abort();
			// It answers within seconds, or the run is given up. A server that stops cannot wait for that.
			await Promise.race([
				record.rootExited,
				...(this.#stopping ? [Bun.sleep(this.#stopGraceMs)] : []),
			]);
			if (!record.finished) this.#finish(record, "interrupted");
			await record.settled;
			return this.#snapshot(record);
		}
		if (this.#terminal && record.terminalId) {
			await this.#terminal.stop(record.terminalId).catch(() => undefined);
			if (!record.finished) this.#finish(record, "stopped");
			await record.settled;
			return this.#snapshot(record);
		}
		const child = record.process;
		if (child) {
			this.#signal(child.pid, "SIGTERM");
			await Promise.race([record.rootExited, Bun.sleep(this.#stopGraceMs)]);
			if (!record.finished) {
				this.#signal(child.pid, "SIGKILL");
				await Promise.race([record.rootExited, Bun.sleep(1_000)]);
			}
		}
		if (!record.finished) this.#finish(record, "stopped");
		await record.settled;
		return this.#snapshot(record);
	}

	#finish(
		record: ServiceRecord,
		status: ServiceInfo["status"],
		fields: { exitCode?: number; error?: string } = {},
	): void {
		if (record.finished) return;
		record.finished = true;
		clearTimeout(record.timeoutTimer);
		if (record.timeoutReason) {
			status = "failed";
			fields.error = record.timeoutReason;
		}
		if (record.updateTimer !== undefined) clearTimeout(record.updateTimer);
		record.updateTimer = undefined;
		record.targets = [];
		const finishedAt = this.#clock();
		record.settled = appended(record.info.logPath ?? "").then(() =>
			this.#settle(record, status, finishedAt, fields),
		);
	}

	#settle(
		record: ServiceRecord,
		status: ServiceInfo["status"],
		finishedAt: number,
		fields: { exitCode?: number; error?: string },
	): void {
		record.info = {
			...record.info,
			status,
			ports: [],
			finishedAt,
			...(fields.exitCode === undefined ? {} : { exitCode: fields.exitCode }),
			...(fields.error === undefined ? {} : { error: fields.error }),
		};
		this.#schedulePersist();
		this.#publish(record);
		if (record.info.kind === "job") this.options.onJobFinished?.(record.info.id);
		else if (status !== "stopped") {
			const tail = record.info.output.trimEnd().split("\n").slice(-5).join("\n").slice(-2000);
			this.#notice(
				record.info.sessionId,
				`Service ${record.info.name} (${record.info.id}) exited with code ${fields.exitCode ?? "unknown"}.${tail ? `\n${tail}` : ""}`,
			);
		}
	}

	#refreshAllPorts(): void {
		const listeners = listenersOnce();
		for (const record of this.#services.values()) this.#refreshPorts(record, { listeners });
	}

	#refreshPorts(record: ServiceRecord, options?: ProcPortDiscoveryOptions): void {
		if (record.info.kind === "job") return;
		if (record.finished || record.info.status !== "running" || record.stopping) return;
		const pid = this.#terminal ? record.pid : record.process?.pid;
		if (pid === undefined) return;
		let ports: number[];
		try {
			record.targets = this.#discoverTargets(pid, options);
			ports = [
				...new Set(
					(record.targets ?? [])
						.filter(
							({ host }) => listenerOwnsHost(host, "127.0.0.1") || listenerOwnsHost(host, "::1"),
						)
						.map((target) => target.port),
				),
			].sort((left, right) => left - right);
		} catch {
			record.targets = [];
			ports = [];
		}
		if (!record.hadPort && record.targets?.length) {
			record.hadPort = true;
			this.#schedulePersist();
		}
		if (sameNumbers(record.info.ports, ports)) return;
		record.info = { ...record.info, ports };
		this.#schedulePublish(record);
	}

	#schedulePublish(record: ServiceRecord): void {
		if (record.finished || record.updateTimer !== undefined) return;
		record.updateTimer = setTimeout(() => {
			record.updateTimer = undefined;
			if (!record.finished) this.#publish(record);
		}, this.#outputFlushMs);
		record.updateTimer.unref?.();
	}

	#publish(record: ServiceRecord): void {
		this.#onUpdate(this.#snapshot(record));
	}

	#snapshot(record: ServiceRecord): ServiceInfo {
		return { ...record.info, ports: [...record.info.ports] };
	}

	#signal(pid: number | undefined, signal: NodeJS.Signals): void {
		if (pid === undefined) return;
		if (process.platform === "linux" || process.platform === "darwin") {
			try {
				process.kill(-pid, signal);
				return;
			} catch {
				// The process group may already be gone; signal the leader below.
			}
		}
		try {
			process.kill(pid, signal);
		} catch {
			// Already stopped.
		}
	}
}

function appendToLog(path: string, text: string): boolean {
	return appendInOrder(path, text, {
		mode: 0o600,
		onError: (error) => console.warn("Could not append service log", error),
	});
}

type Actor = NonNullable<ServiceInfo["stoppedBy"]>;

function isOwner(actor: Actor, service: ServiceInfo): boolean {
	return actor.by === "session" && actor.sessionId === service.sessionId;
}

function actorName(actor: Actor): string {
	return actor.by === "user" ? "the user" : `session ${actor.sessionId}`;
}

function spawnServiceProcess(command: string, options: { cwd: string }): ChildProcess {
	return spawn(command, {
		cwd: options.cwd,
		shell: true,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
		// Python buffers piped output, which would hold back the line a log readiness check waits for.
		env: { PYTHONUNBUFFERED: "1", ...process.env },
	});
}

function sameNumbers(left: readonly number[], right: readonly number[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function lastLines(output: string): string {
	return output.replace(/\n$/, "").split("\n").slice(-WAKE_OUTPUT_LINES).join("\n");
}

function cleanServiceOutput(record: ServiceRecord, chunk: string): string {
	return stripTerminalControls(record, chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function utf8Suffix(bytes: Uint8Array): string {
	let offset = 0;
	while (offset < bytes.length) {
		const byte = bytes[offset];
		if (byte === undefined || (byte & 0xc0) !== 0x80) break;
		offset += 1;
	}
	return Buffer.from(bytes.subarray(offset)).toString("utf8");
}
