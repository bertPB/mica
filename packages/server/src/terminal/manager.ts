import { randomUUID } from "node:crypto";
import { MicaError, type ServerFrame, type TerminalInfo } from "@mica/protocol";
import type { ClientHub, ClientSocket } from "../hub.ts";
import { spawnTerminalProcess, type TerminalProcess, type TerminalProcessFactory } from "./pty.ts";

export const TERMINAL_BACKLOG_BYTES = 256 * 1024;
export const TERMINAL_PENDING_BYTES = 256 * 1024;
export const TERMINAL_FLUSH_MS = 16;
export const TERMINAL_SOCKET_HIGH_WATER = 4 * 1024 * 1024;
/** How long a session's terminals outlive the last client watching that session. */
export const TERMINAL_SESSION_GRACE_MS = 10 * 60 * 1000;
export const TERMINAL_SWEEP_MS = 60 * 1000;
export const MAX_TERMINALS_PER_SESSION = 4;
export const MAX_TERMINALS_TOTAL = 16;
export const MAX_SERVICE_TERMINALS_PER_SESSION = 8;
export const MAX_SERVICE_TERMINALS_TOTAL = 32;

type TerminalRecord = {
	id: string;
	sessionId: string;
	index: number;
	cwd: string;
	process: TerminalProcess | null;
	spawnPromise: Promise<TerminalProcess> | null;
	socket: ClientSocket | null;
	cols: number;
	rows: number;
	createdAt: number;
	backlog: string[];
	backlogBytes: number;
	pending: string[];
	pendingBytes: number;
	droppedBytes: number;
	flushTimer: ReturnType<typeof setTimeout> | undefined;
	onOutput?: (chunk: string) => void;
	onExit?: (result: { exitCode?: number; cancelled: boolean }) => void;
	serviceOwned: boolean;
	exited: boolean;
	exitCode: number | undefined;
	exitNotified: boolean;
	killRequested: boolean;
	closed: boolean;
};

export type TerminalManagerOptions = {
	hub: Pick<ClientHub, "sendTo" | "subscriberCount">;
	spawn?: TerminalProcessFactory;
	clock?: () => number;
	sweepIntervalMs?: number;
};

export class TerminalManager {
	readonly #hub: Pick<ClientHub, "sendTo" | "subscriberCount">;
	readonly #spawn: TerminalProcessFactory;
	readonly #clock: () => number;
	readonly #terminals = new Map<string, TerminalRecord>();
	readonly #nextIndex = new Map<string, number>();
	readonly #nextServiceIndex = new Map<string, number>();
	readonly #idleSince = new Map<string, number>();
	readonly #sweepTimer: ReturnType<typeof setInterval>;
	#stopping = false;

	constructor(options: TerminalManagerOptions) {
		this.#hub = options.hub;
		this.#spawn = options.spawn ?? spawnTerminalProcess;
		this.#clock = options.clock ?? Date.now;
		this.#sweepTimer = setInterval(
			() => void this.#sweepIdleSessions(),
			options.sweepIntervalMs ?? TERMINAL_SWEEP_MS,
		);
		this.#sweepTimer.unref?.();
	}
	sessionOf(terminalId: string): string | undefined {
		return this.#terminals.get(terminalId)?.sessionId;
	}
	isAttachedTo(terminalId: string, socket: ClientSocket): boolean {
		return this.#terminals.get(terminalId)?.socket === socket;
	}

	async open(input: {
		sessionId: string;
		cwd: string;
		cols: number;
		rows: number;
		command?: string;
		id?: string;
		serviceOwned?: boolean;
		onOutput?: (chunk: string) => void;
		onExit?: (result: { exitCode?: number; cancelled: boolean }) => void;
	}): Promise<TerminalInfo> {
		if (this.#stopping) throw new MicaError("invalid_state", "terminal manager is stopping");
		const serviceOwned = input.serviceOwned === true;
		const activeCount = this.#activeCount(input.sessionId, serviceOwned);
		const perSessionLimit = serviceOwned
			? MAX_SERVICE_TERMINALS_PER_SESSION
			: MAX_TERMINALS_PER_SESSION;
		if (activeCount >= perSessionLimit)
			throw new MicaError(
				"capacity_exhausted",
				`the session already has ${perSessionLimit} ${serviceOwned ? "service terminals" : "terminals"}`,
			);
		const totalLimit = serviceOwned ? MAX_SERVICE_TERMINALS_TOTAL : MAX_TERMINALS_TOTAL;
		if (this.#activeTotal(serviceOwned) >= totalLimit)
			throw new MicaError(
				"capacity_exhausted",
				`the server already has ${totalLimit} ${serviceOwned ? "service terminals" : "terminals"}`,
			);

		const id = input.id ?? randomUUID();
		if (this.#terminals.has(id))
			throw new MicaError("invalid_state", "terminal id is already in use");
		const indexes = serviceOwned ? this.#nextServiceIndex : this.#nextIndex;
		const index = indexes.get(input.sessionId) ?? 1;
		indexes.set(input.sessionId, index + 1);
		const record: TerminalRecord = {
			id,
			sessionId: input.sessionId,
			index,
			cwd: input.cwd,
			process: null,
			spawnPromise: null,
			socket: null,
			cols: input.cols,
			rows: input.rows,
			createdAt: this.#clock(),
			backlog: [],
			backlogBytes: 0,
			pending: [],
			pendingBytes: 0,
			droppedBytes: 0,
			flushTimer: undefined,
			onOutput: input.onOutput,
			onExit: input.onExit,
			serviceOwned,
			exited: false,
			exitCode: undefined,
			exitNotified: false,
			killRequested: false,
			closed: false,
		};
		this.#terminals.set(id, record);

		let process: TerminalProcess | undefined;
		const spawnPromise = (async (): Promise<TerminalProcess> => {
			const spawned = await this.#spawn({
				cwd: input.cwd,
				cols: input.cols,
				rows: input.rows,
				...(input.command === undefined ? {} : { command: input.command }),
				onChunk: (chunk) => {
					if (process !== undefined && record.process !== process) return;
					this.#appendChunk(record, chunk);
				},
			});
			process = spawned;
			record.process = spawned;
			void spawned.exited.then((result) => this.#onExit(record, spawned, result));
			if (record.closed || this.#stopping || this.#terminals.get(id) !== record) {
				record.killRequested = true;
				spawned.kill();
				await spawned.exited;
				throw new MicaError("invalid_state", "terminal was closed while starting");
			}
			return spawned;
		})();
		record.spawnPromise = spawnPromise;
		try {
			await spawnPromise;
			if (record.closed || this.#stopping || this.#terminals.get(id) !== record)
				throw new MicaError("invalid_state", "terminal was closed while starting");
			return this.#toInfo(record);
		} catch (error) {
			record.closed = true;
			if (this.#terminals.get(id) === record) this.#remove(record);
			throw error;
		} finally {
			record.spawnPromise = null;
		}
	}
	attach(input: { socket: ClientSocket; terminalId: string; cols: number; rows: number }): {
		terminal: TerminalInfo;
		backlog: string;
	} {
		const record = this.#require(input.terminalId);
		if (record.socket !== null && record.socket !== input.socket) {
			this.#sendEvent(record.socket, record.id, {
				type: "terminal.detached",
				reason: "replaced",
			});
		}
		record.socket = input.socket;
		record.pending = [];
		record.pendingBytes = 0;
		record.droppedBytes = 0;
		if (!record.exited && record.process !== null) record.process.resize(input.cols, input.rows);
		record.cols = input.cols;
		record.rows = input.rows;
		return { terminal: this.#toInfo(record), backlog: record.backlog.join("") };
	}

	detach(input: { socket: ClientSocket; terminalId: string }): void {
		const record = this.#require(input.terminalId);
		if (record.socket === input.socket) record.socket = null;
	}

	write(input: { terminalId: string; data: string }): void {
		const record = this.#requireLive(input.terminalId);
		record.process?.write(input.data);
	}

	resize(input: { terminalId: string; cols: number; rows: number }): void {
		const record = this.#requireLive(input.terminalId);
		record.process?.resize(input.cols, input.rows);
		record.cols = input.cols;
		record.rows = input.rows;
	}

	async stop(terminalId: string): Promise<TerminalInfo> {
		const record = this.#require(terminalId);
		if (record.exited) return this.#toInfo(record);
		await record.spawnPromise?.catch(() => undefined);
		if (!record.exited) await record.process?.stop();
		await record.process?.exited;
		return this.#toInfo(record);
	}

	async close(terminalId: string, options: { force?: boolean } = {}): Promise<void> {
		const record = this.#require(terminalId);
		if (record.serviceOwned && options.force !== true) {
			record.socket = null;
			this.#clearFlush(record);
			return;
		}
		record.closed = true;
		record.socket = null;
		this.#clearFlush(record);
		const spawnPromise = record.spawnPromise;
		try {
			if (!record.exited) await record.process?.stop();
			await spawnPromise?.catch(() => undefined);
		} finally {
			this.#remove(record);
		}
	}

	list(sessionId: string): TerminalInfo[] {
		return [...this.#terminals.values()]
			.filter((record) => record.sessionId === sessionId && !record.closed && !record.serviceOwned)
			.sort((left, right) => left.index - right.index)
			.map((record) => this.#toInfo(record));
	}

	/** Detach every terminal this socket held. The terminals stay alive. */
	releaseSocket(socket: ClientSocket): void {
		for (const record of this.#terminals.values()) {
			if (record.socket === socket) record.socket = null;
		}
	}

	/** Move a session's terminals when omp switches session id under a plan handoff. */
	rekeySession(fromSessionId: string, toSessionId: string): void {
		if (fromSessionId === toSessionId) return;
		for (const record of this.#terminals.values()) {
			if (record.sessionId === fromSessionId) record.sessionId = toSessionId;
		}
		this.#rekeyIndexes(this.#nextIndex, fromSessionId, toSessionId);
		this.#rekeyIndexes(this.#nextServiceIndex, fromSessionId, toSessionId);
		const idleSince = this.#idleSince.get(fromSessionId);
		if (idleSince !== undefined) {
			if (!this.#idleSince.has(toSessionId)) this.#idleSince.set(toSessionId, idleSince);
			this.#idleSince.delete(fromSessionId);
		}
	}

	/** Kill everything belonging to a deleted session, including its services. */
	async killSession(sessionId: string): Promise<void> {
		this.#idleSince.delete(sessionId);
		await this.#terminate(
			[...this.#terminals.values()].filter((record) => record.sessionId === sessionId),
			"session_deleted",
		);
	}
	async stopAll(): Promise<void> {
		if (this.#stopping) return;
		this.#stopping = true;
		clearInterval(this.#sweepTimer);
		await this.#terminate([...this.#terminals.values()], "server_shutdown");
	}

	async #terminate(
		records: TerminalRecord[],
		reason: "session_deleted" | "server_shutdown",
	): Promise<void> {
		for (const record of records) {
			if (!record.serviceOwned) record.closed = true;
			this.#clearFlush(record);
			if (record.socket !== null) {
				this.#sendEvent(record.socket, record.id, { type: "terminal.detached", reason });
			}
			record.socket = null;
		}
		await Promise.allSettled(
			records.map(async (record) => {
				await record.spawnPromise?.catch(() => undefined);
				const process = record.process;
				if (process && !record.exited && !record.killRequested) {
					record.killRequested = true;
					process.kill();
				}
				const result = await process?.exited;
				if (record.serviceOwned && !record.exitNotified) {
					this.#notifyExit(record, result ?? { cancelled: true });
				}
				this.#remove(record);
			}),
		);
	}

	#remove(record: TerminalRecord): void {
		this.#terminals.delete(record.id);
		const remaining = [...this.#terminals.values()].filter(
			(candidate) => candidate.sessionId === record.sessionId,
		);
		if (!remaining.some((candidate) => candidate.serviceOwned))
			this.#nextServiceIndex.delete(record.sessionId);
		if (!remaining.some((candidate) => !candidate.serviceOwned))
			this.#idleSince.delete(record.sessionId);
		// Clients can still show old terminal labels after a detach, so ordinary indexes stay monotonic.
	}

	#require(terminalId: string): TerminalRecord {
		const record = this.#terminals.get(terminalId);
		if (!record || record.closed)
			throw new MicaError("terminal_not_found", `no terminal with id ${terminalId}`);
		return record;
	}

	#requireLive(terminalId: string): TerminalRecord {
		const record = this.#require(terminalId);
		if (record.exited) throw new MicaError("invalid_state", "the terminal has exited");
		if (record.process === null)
			throw new MicaError("invalid_state", "the terminal is unavailable");
		return record;
	}

	#activeCount(sessionId: string, serviceOwned: boolean): number {
		let count = 0;
		for (const record of this.#terminals.values()) {
			if (
				record.sessionId === sessionId &&
				record.serviceOwned === serviceOwned &&
				!record.closed &&
				!record.exited
			)
				count += 1;
		}
		return count;
	}

	#activeTotal(serviceOwned: boolean): number {
		let count = 0;
		for (const record of this.#terminals.values()) {
			if (record.serviceOwned === serviceOwned && !record.closed && !record.exited) count += 1;
		}
		return count;
	}

	#rekeyIndexes(indexes: Map<string, number>, fromSessionId: string, toSessionId: string): void {
		const fromIndex = indexes.get(fromSessionId);
		const toIndex = indexes.get(toSessionId);
		if (fromIndex === undefined) return;
		indexes.set(toSessionId, Math.max(fromIndex, toIndex ?? 1));
		indexes.delete(fromSessionId);
	}

	#toInfo(record: TerminalRecord): TerminalInfo {
		const pid = record.process?.pid;
		return {
			id: record.id,
			sessionId: record.sessionId,
			index: record.index,
			cwd: record.cwd,
			shell: record.process?.shell ?? "unknown",
			cols: record.cols,
			rows: record.rows,
			createdAt: record.createdAt,
			...(pid === undefined ? {} : { pid }),
			...(record.serviceOwned ? { serviceOwned: true } : {}),
			attached: record.socket !== null,
			exited: record.exited,
			...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
		};
	}

	#appendChunk(record: TerminalRecord, chunk: string): void {
		if (record.closed || chunk.length === 0) return;
		const bytes = Buffer.byteLength(chunk);
		record.onOutput?.(chunk);
		record.backlog.push(chunk);
		record.backlogBytes += bytes;
		this.#trimBacklog(record);
		if (record.socket === null) return;
		record.pending.push(chunk);
		record.pendingBytes += bytes;
		this.#trimPending(record);
		this.#scheduleFlush(record);
	}

	#trimPending(record: TerminalRecord): void {
		while (record.pendingBytes > TERMINAL_PENDING_BYTES) {
			const dropped = record.pending.shift();
			if (dropped === undefined) break;
			record.pendingBytes -= Buffer.byteLength(dropped);
			record.droppedBytes += Buffer.byteLength(dropped);
		}
	}

	#trimBacklog(record: TerminalRecord): void {
		let trimmed = false;
		while (record.backlogBytes > TERMINAL_BACKLOG_BYTES) {
			const removed = record.backlog.shift();
			if (removed === undefined) break;
			record.backlogBytes -= Buffer.byteLength(removed);
			trimmed = true;
		}
		if (!trimmed) return;
		const oldest = record.backlog.at(0);
		if (oldest === undefined) return;
		const newline = oldest.indexOf("\n");
		if (newline < 0) {
			record.backlog.shift();
			record.backlogBytes -= Buffer.byteLength(oldest);
			return;
		}
		const remainder = oldest.slice(newline + 1);
		record.backlogBytes -= Buffer.byteLength(oldest) - Buffer.byteLength(remainder);
		if (remainder.length === 0) record.backlog.shift();
		else record.backlog[0] = remainder;
	}

	#scheduleFlush(record: TerminalRecord): void {
		if (record.flushTimer !== undefined) return;
		record.flushTimer = setTimeout(() => {
			record.flushTimer = undefined;
			this.#flush(record);
		}, TERMINAL_FLUSH_MS);
	}

	#clearFlush(record: TerminalRecord): void {
		if (record.flushTimer !== undefined) clearTimeout(record.flushTimer);
		record.flushTimer = undefined;
		record.pending = [];
		record.pendingBytes = 0;
		record.droppedBytes = 0;
	}

	#flush(record: TerminalRecord): void {
		if (record.closed) return;
		const socket = record.socket;
		if (socket === null) {
			record.pending = [];
			record.pendingBytes = 0;
			record.droppedBytes = 0;
			return;
		}
		if ((socket.bufferedAmount?.() ?? 0) > TERMINAL_SOCKET_HIGH_WATER) {
			this.#scheduleFlush(record);
			return;
		}
		const droppedBytes = record.droppedBytes;
		const output = record.pending.join("");
		record.pending = [];
		record.pendingBytes = 0;
		record.droppedBytes = 0;
		if (droppedBytes > 0) {
			this.#sendEvent(socket, record.id, { type: "terminal.dropped", bytes: droppedBytes });
		}
		if (output.length > 0)
			this.#sendEvent(socket, record.id, { type: "terminal.output", data: output });
	}

	#onExit(
		record: TerminalRecord,
		process: TerminalProcess,
		result: { exitCode?: number; cancelled: boolean },
	): void {
		if (record.closed || record.process !== process) return;
		this.#notifyExit(record, result);
		if (record.socket !== null) {
			this.#sendEvent(record.socket, record.id, {
				type: "terminal.exit",
				exitCode: result.exitCode,
				cancelled: result.cancelled,
			});
		}
	}

	#notifyExit(record: TerminalRecord, result: { exitCode?: number; cancelled: boolean }): void {
		if (record.exitNotified) return;
		record.exitNotified = true;
		record.exited = true;
		record.exitCode = result.exitCode;
		record.onExit?.(result);
	}

	#sendEvent(
		socket: ClientSocket,
		terminalId: string,
		event: Extract<ServerFrame, { kind: "terminal-event" }>["event"],
	): void {
		this.#hub.sendTo(socket, { kind: "terminal-event", terminalId, event });
	}

	async #sweepIdleSessions(): Promise<void> {
		const sessionIds = new Set<string>();
		for (const record of this.#terminals.values()) {
			if (!record.serviceOwned && !record.closed) sessionIds.add(record.sessionId);
		}
		const now = this.#clock();
		for (const sessionId of sessionIds) {
			if (this.#hub.subscriberCount(sessionId) > 0) {
				this.#idleSince.delete(sessionId);
				continue;
			}
			const idleSince = this.#idleSince.get(sessionId);
			if (idleSince === undefined) {
				this.#idleSince.set(sessionId, now);
				if (TERMINAL_SESSION_GRACE_MS > 0) continue;
			}
			if (TERMINAL_SESSION_GRACE_MS <= 0 || now - (idleSince ?? now) >= TERMINAL_SESSION_GRACE_MS) {
				await this.#terminate(
					[...this.#terminals.values()].filter(
						(record) => record.sessionId === sessionId && !record.serviceOwned,
					),
					"server_shutdown",
				);
			}
		}
	}
}
