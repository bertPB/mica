import { chmod, lstat, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
	AdmissionClient,
	activeAdmissionRequestIds,
	activeAdmissionRequests,
	setAdmissionClient,
} from "./admission.ts";
import { FrameCodecError, FrameDecoder, FrameWriter } from "./codec.ts";
import type { HostRuntime } from "./host.ts";
import { withoutLoginHelp } from "./session.ts";
import {
	type Command,
	type ErrorResponse,
	HOST_PROTOCOL_VERSION,
	type HostErrorCode,
	HostSessionError,
	type HostStartup,
	isAdmissionReply,
	type Push,
	type Response,
	type ResponseData,
	SESSION_COMMAND_TYPES,
	type SessionCommand,
} from "./wire.ts";

const DEFAULT_MAX_BUFFERED_PUSHES = 256;
const SOCKET_PROBE_TIMEOUT_MS = 250;
const STALE_SOCKET_ERRORS = new Set(["ECONNREFUSED", "ENOENT", "ENXIO", "ECONNRESET", "EPIPE"]);

type SocketLike = {
	write(data: Uint8Array): number;
	end(): void;
};

type Connection = {
	socket: SocketLike;
	writer: FrameWriter;
	decoder: FrameDecoder<unknown>;
	handshaken: boolean;
	flushing: boolean;
	closed: boolean;
	admission: AdmissionClient;
	/** Host-level commands, one at a time. */
	commands: Promise<void>;
	/**
	 * One lane per session, so a slow command for one conversation never holds a
	 * read for another. Within a lane commands still run in arrival order, which
	 * is what keeps `open` before anything else for that key.
	 */
	lanes: Map<string, Promise<void>>;
};

export type SocketServerOptions = {
	runtime: HostRuntime;
	socketPath: string;
	startup?: Omit<HostStartup, "socketListeningMs">;
	/** Number of pushes retained while no server connection is available. */
	maxBufferedPushes?: number;
	/** Called whenever queued pushes are discarded because the buffer is full. */
	onPushesDropped?: (count: number) => void;
	/** Receives command and framing errors without stopping the host. */
	onError?: (error: unknown) => void;
};

export type HostSocketServer = {
	readonly socketPath: string;
	readonly droppedPushes: number;
	stop(): Promise<void>;
	/** Stop accepting and ask the host runtime to shut its sessions down. */
	shutdown(): Promise<void>;
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringProperty(value: UnknownRecord, key: string): string | undefined {
	const property = value[key];
	return typeof property === "string" ? property : undefined;
}

function commandId(value: unknown): string | undefined {
	return isRecord(value) ? stringProperty(value, "id") : undefined;
}

/**
 * Whether this frame settles something a turn is already waiting for.
 *
 * Named separately from `isCommand` because it runs before validation: the point
 * is to get the answer to the runtime without waiting for the queue, and a
 * malformed one still falls through to the normal path and its error response.
 */
function isReply(value: unknown): boolean {
	if (!isRecord(value)) return false;
	return (
		value.type === "tool.result" ||
		value.type === "tool.update" ||
		value.type === "approval.decision" ||
		/*
		 * Stopping a turn is the same case, and it is the sharpest one. A prompt is
		 * awaited for as long as the turn runs, so an abort behind it on this queue
		 * only reaches the session once the turn it was meant to stop has ended. Four
		 * presses of Stop were logged arriving, and all four completed after
		 * `agent.end`. From the outside the button did nothing at all.
		 */
		value.type === "session.abort"
	);
}

/**
 * Whether this frame runs for as long as the work it starts.
 *
 * `session.prompt` is answered when the turn ends, because that is what the answer
 * means and what the caller checks. What it must not do is hold the queue while it
 * waits: commands are handled one at a time *per connection*, and one connection
 * carries every session on the host — up to sixteen of them. So a conversation
 * that was working blocked every command for every other conversation in the same
 * directory. A `session.branchPoints`, which is a read of a list already in
 * memory, waited sixty seconds behind a turn; the server concluded the host had
 * stopped answering and dropped it, killing a host that was doing exactly what it
 * had been asked to do.
 *
 * Running it off the queue changes nothing about the answer, only about what else
 * can happen meanwhile. Responses carry the id they answer, so arriving out of
 * order is already ordinary.
 */
function runsWhileOthersWait(value: unknown): boolean {
	if (!isRecord(value)) return false;
	/*
	 * `session.compact` is a model call too, and it must not hold its own lane:
	 * the abort that would end it early, and the state read that shows it is
	 * running, both arrive behind it. Held there, the state read waited out the
	 * server's bound and got the whole host dropped, compaction included.
	 */
	return (
		value.type === "session.prompt" ||
		value.type === "session.continue" ||
		value.type === "session.compact" ||
		value.type === "session.reloadTools"
	);
}

/** Which session a command belongs to, when it belongs to one. */
function laneOf(value: unknown): string | undefined {
	if (!isRecord(value)) return undefined;
	return typeof value.sessionKey === "string" ? value.sessionKey : undefined;
}

function isCommand(value: unknown): value is Command {
	if (!isRecord(value)) return false;
	const id = value.id;
	const type = value.type;
	if (typeof id !== "string" || typeof type !== "string") return false;
	if (type === "host.hello")
		return typeof value.protocolVersion === "number" && Number.isInteger(value.protocolVersion);
	if (type === "host.sessions" || type === "host.shutdown") return true;
	if (type === "tool.update") {
		return (
			typeof value.sessionKey === "string" &&
			typeof value.callId === "string" &&
			typeof value.output === "string"
		);
	}
	if (type === "tool.result") {
		return (
			typeof value.sessionKey === "string" &&
			typeof value.callId === "string" &&
			typeof value.output === "string" &&
			(value.isError === undefined || typeof value.isError === "boolean") &&
			(value.terminate === undefined || typeof value.terminate === "boolean") &&
			(value.handoff === undefined || typeof value.handoff === "boolean")
		);
	}
	if (type === "approval.decision") {
		return (
			typeof value.sessionKey === "string" &&
			typeof value.requestId === "string" &&
			typeof value.allow === "boolean" &&
			(value.reason === undefined || typeof value.reason === "string")
		);
	}
	return SESSION_COMMAND_TYPES.has(type) && typeof value.sessionKey === "string";
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
function errorResponse(id: string, error: unknown, code: HostErrorCode): ErrorResponse {
	return { type: "response", id, success: false, code, error: errorMessage(error) };
}

function commandErrorResponse(id: string, error: unknown): ErrorResponse {
	const code = error instanceof HostSessionError ? error.code : "internal";
	return errorResponse(id, withoutLoginHelp(errorMessage(error)), code);
}

function getErrorCode(error: unknown): string | undefined {
	if (!isRecord(error)) return undefined;
	const code = error.code;
	return typeof code === "string" ? code : undefined;
}

function isStaleSocketError(error: unknown): boolean {
	return STALE_SOCKET_ERRORS.has(getErrorCode(error) ?? "");
}

async function pathExists(path: string): Promise<Awaited<ReturnType<typeof lstat>> | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if (getErrorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

async function probeExistingSocket(path: string): Promise<"live" | "stale"> {
	const result = Promise.withResolvers<"live" | "stale">();
	let settled = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const settle = (value: "live" | "stale"): void => {
		if (settled) return;
		settled = true;
		if (timer !== undefined) clearTimeout(timer);
		result.resolve(value);
	};

	timer = setTimeout(() => settle("live"), SOCKET_PROBE_TIMEOUT_MS);
	void Bun.connect({
		unix: path,
		socket: {
			open(socket) {
				socket.end();
				settle("live");
			},
			data() {},
			close() {},
			error(_socket, error) {
				if (isStaleSocketError(error)) settle("stale");
				else settle("live");
			},
		},
	}).then(
		(socket) => {
			socket.end();
			settle("live");
		},
		(error: unknown) => {
			if (isStaleSocketError(error)) settle("stale");
			else settle("live");
		},
	);
	return result.promise;
}

async function prepareSocketPath(path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const existing = await pathExists(path);
	if (!existing) return;
	if (!existing.isSocket()) {
		throw new Error(`Cannot start host: socket path exists and is not a Unix socket: ${path}`);
	}
	if ((await probeExistingSocket(path)) === "live") {
		throw new Error(`Cannot start host: a live socket already exists at ${path}`);
	}
	await unlink(path);
}

class HostSocketServerImpl implements HostSocketServer {
	readonly socketPath: string;
	private readonly runtime: HostRuntime;
	private readonly maxBufferedPushes: number;
	private readonly onPushesDropped: ((count: number) => void) | undefined;
	private readonly onError: (error: unknown) => void;
	private readonly pushes: Push[] = [];
	private readonly removePushListener: () => void;
	private readonly socketConnections = new WeakMap<object, Connection>();
	private listener: ReturnType<typeof Bun.listen> | undefined;
	private connection: Connection | undefined;
	private stopping = false;
	private stopped = false;
	private runtimeShutdown: Promise<void> | undefined;
	private _droppedPushes = 0;

	private startup?: HostStartup;

	private constructor(options: SocketServerOptions) {
		this.socketPath = options.socketPath;
		this.runtime = options.runtime;
		this.maxBufferedPushes = Math.max(1, options.maxBufferedPushes ?? DEFAULT_MAX_BUFFERED_PUSHES);
		this.onPushesDropped = options.onPushesDropped;
		this.onError =
			options.onError ??
			((error) => console.error(`mica-host socket error: ${errorMessage(error)}`));
		this.removePushListener = options.runtime.onPush((push) => this.queuePush(push));
	}

	static async start(options: SocketServerOptions): Promise<HostSocketServerImpl> {
		await prepareSocketPath(options.socketPath);
		const server = new HostSocketServerImpl(options);
		try {
			const previousUmask = process.umask(0o077);
			try {
				server.listener = Bun.listen({
					unix: options.socketPath,
					socket: {
						open: (socket) => server.accept(socket),
						// A large response, such as a model catalog, does not fit
						// the socket buffer in one write. Flushing on drain is what
						// finishes it; without it the frame arrives truncated.
						drain: (socket) => server.drained(socket),
						data: (socket, data) => server.receive(socket, data),
						close: (socket) => server.connectionClosed(socket),
						error: (socket, error) => {
							server.onError(error);
							server.connectionClosed(socket);
						},
					},
				});
				if (options.startup) {
					server.startup = { ...options.startup, socketListeningMs: performance.now() };
				}
				await chmod(options.socketPath, 0o600);
				return server;
			} finally {
				process.umask(previousUmask);
			}
		} catch (error) {
			server.removePushListener();
			try {
				server.listener?.stop(true);
			} catch {
				// The listener was not fully created.
			}
			throw error;
		}
	}

	get droppedPushes(): number {
		return this._droppedPushes;
	}

	async stop(): Promise<void> {
		if (this.stopped) return;
		this.stopping = true;
		if (this.connection) this.closeConnection(this.connection);
		this.listener?.stop(true);
		this.listener = undefined;
		this.removePushListener();
		this.stopped = true;
		const existing = await pathExists(this.socketPath);
		if (existing?.isSocket()) await unlink(this.socketPath);
	}

	async shutdown(): Promise<void> {
		if (this.runtimeShutdown) return this.runtimeShutdown;
		this.runtimeShutdown = (async () => {
			// A missing socket signals that the old checkout can no longer own a transcript.
			this.stopping = true;
			if (this.connection) this.closeConnection(this.connection);
			await this.runtime.shutdown();
			await this.stop();
		})();
		return this.runtimeShutdown;
	}

	private accept(socket: SocketLike): void {
		if (this.stopping || this.stopped) {
			socket.end();
			return;
		}
		if (this.connection) this.closeConnection(this.connection);
		const connection: Connection = {
			socket,
			writer: new FrameWriter(socket),
			decoder: new FrameDecoder(),
			handshaken: false,
			flushing: false,
			closed: false,
			admission: new AdmissionClient((frame) => {
				if (connection.closed || !connection.handshaken)
					throw new Error("Admission connection unavailable");
				connection.writer.write(frame);
			}),
			commands: Promise.resolve(),
			lanes: new Map(),
		};
		this.socketConnections.set(socket, connection);
		this.connection = connection;
		setAdmissionClient(connection.admission);
	}

	private receive(socket: object, data: Uint8Array): void {
		const connection = this.socketConnections.get(socket);
		if (!connection || connection.closed || this.connection !== connection) return;
		let frames: unknown[];
		try {
			frames = connection.decoder.push(data);
		} catch (error) {
			this.onError(error);
			this.closeConnection(connection);
			return;
		}
		for (const frame of frames) {
			if (isAdmissionReply(frame) && connection.handshaken) {
				connection.admission.receive(frame);
				continue;
			}
			/*
			 * A reply must not queue behind the turn that is waiting for it.
			 *
			 * Commands are otherwise handled one at a time, in arrival order, which is
			 * what keeps `open` before `prompt` before `close`. But `session.prompt` is
			 * awaited for the whole turn, and a turn that has asked for an approval or
			 * called a server-owned tool cannot finish until the answer arrives. Put
			 * that answer in the same queue and the two wait for each other forever:
			 * the symptom is a tool that reports `tool.start` and never another word.
			 *
			 * These two carry no ordering of their own. Each names the call it settles,
			 * and settling an unknown id is already a no-op, so running them straight
			 * away is safe as well as necessary.
			 *
			 * `session.prompt` leaves the queue for a different reason — see
			 * `runsWhileOthersWait`. It keeps its ordering from the caller, which does
			 * not send one until `open` has answered.
			 */
			if (isReply(frame) || runsWhileOthersWait(frame)) {
				void this.dispatch(connection, frame).catch((error: unknown) => {
					this.onError(error);
					this.closeConnection(connection);
				});
				continue;
			}
			const lane = laneOf(frame);
			const previous = lane === undefined ? connection.commands : connection.lanes.get(lane);
			const run = (previous ?? Promise.resolve())
				.then(() => this.dispatch(connection, frame))
				.catch((error: unknown) => {
					this.onError(error);
					this.closeConnection(connection);
				});
			if (lane === undefined) {
				connection.commands = run;
				continue;
			}
			connection.lanes.set(lane, run);
			// A lane that has drained is forgotten, so closed sessions leave nothing behind.
			void run.finally(() => {
				if (connection.lanes.get(lane) === run) connection.lanes.delete(lane);
			});
		}
	}

	private connectionClosed(socket: object): void {
		const connection = this.socketConnections.get(socket);
		if (connection) this.closeConnection(connection);
	}

	/**
	 * The socket has room again, so finish anything half-written.
	 *
	 * A response larger than the socket buffer is accepted in parts. Without
	 * this the tail never goes out and the server reads a truncated frame.
	 */
	private drained(socket: object): void {
		const connection = this.socketConnections.get(socket);
		connection?.writer.flush();
	}

	private async dispatch(connection: Connection, frame: unknown): Promise<void> {
		if (connection.closed || this.connection !== connection) return;
		const id = commandId(frame);
		if (!isCommand(frame)) {
			if (id !== undefined)
				this.write(connection, errorResponse(id, "Invalid command", "bad_request"));
			this.closeConnection(connection);
			return;
		}
		const command: Command = frame;
		if (!connection.handshaken) {
			if (command.type !== "host.hello") {
				this.write(
					connection,
					errorResponse(command.id, "host.hello must be the first command", "bad_request"),
				);
				this.closeConnection(connection);
				return;
			}
			if (command.protocolVersion !== HOST_PROTOCOL_VERSION) {
				this.write(
					connection,
					errorResponse(
						command.id,
						`Unsupported host protocol ${command.protocolVersion}; expected ${HOST_PROTOCOL_VERSION}`,
						"bad_request",
					),
				);
				this.closeConnection(connection);
				return;
			}
			connection.handshaken = true;
			this.write(connection, {
				type: "response",
				id: command.id,
				success: true,
				data: {
					kind: "hello",
					...this.runtime.hello(),
					...(this.startup && { startup: this.startup }),
				},
			});
			connection.writer.write({
				type: "admission.reconcile",
				requestIds: activeAdmissionRequestIds(),
				requests: activeAdmissionRequests(),
			});
			this.flushPushes(connection);
			return;
		}
		if (command.type === "host.hello") {
			this.write(
				connection,
				errorResponse(command.id, "host.hello was already completed", "bad_request"),
			);
			return;
		}
		try {
			const data = await this.handleCommand(command);
			if (!connection.closed && this.connection === connection) {
				this.write(connection, { type: "response", id: command.id, success: true, data });
				if (command.type === "host.shutdown") queueMicrotask(() => void this.shutdown());
			}
		} catch (error) {
			this.onError(error);
			if (!connection.closed && this.connection === connection)
				this.write(connection, commandErrorResponse(command.id, error));
		}
	}

	private async handleCommand(
		command: Exclude<Command, { type: "host.hello" }>,
	): Promise<ResponseData> {
		switch (command.type) {
			case "host.sessions":
				return { kind: "sessions", sessions: this.runtime.sessions() };
			case "host.shutdown":
				return { kind: "ok" };
			case "tool.update":
				this.runtime.updateToolCall?.(command.sessionKey, command.callId, command.output);
				return { kind: "ok" };
			case "tool.result":
				this.runtime.resolveToolCall(
					command.sessionKey,
					command.callId,
					command.output,
					command.isError,
					command.details,
					command.images,
					command.terminate,
					command.handoff,
				);
				return { kind: "ok" };
			case "approval.decision":
				this.runtime.resolveApproval(
					command.sessionKey,
					command.requestId,
					command.allow,
					command.reason,
				);
				return { kind: "ok" };
			default: {
				const sessionCommand: SessionCommand = command;
				return await this.runtime.handle(sessionCommand);
			}
		}
	}

	/**
	 * Send a frame. True when it has been dealt with: sent, or deliberately dropped.
	 *
	 * A frame over the size cap used to close the connection, which ended every
	 * session on the host at once and, since the request that produced it was
	 * deterministic, did so again on the next attempt. Now a reply that is too
	 * large becomes an error for the same request and nothing else changes; a push
	 * that is too large is dropped and reported, and the conversation goes on from
	 * the transcript on disk. Any other failure to write is still the socket's, and
	 * still ends the connection.
	 */
	private write(connection: Connection, frame: Response | ErrorResponse | Push): boolean {
		if (connection.closed || this.connection !== connection) return false;
		try {
			connection.writer.write(frame);
			return true;
		} catch (error) {
			this.onError(error);
			if (error instanceof FrameCodecError && error.code === "frame_too_large") {
				if (frame.type === "response" && frame.success) {
					return this.write(
						connection,
						errorResponse(
							frame.id,
							`${error.message}. Ask for less at a time: the reply was dropped, the session was not.`,
							"internal",
						),
					);
				}
				return true;
			}
			this.closeConnection(connection);
			return false;
		}
	}

	private queuePush(push: Push): void {
		const connection = this.connection;
		if (connection?.handshaken && !connection.closed && !connection.flushing) {
			if (this.write(connection, push)) return;
		}
		if (push.type === "worktree.handoff") {
			this.runtime.cancelHandoffs?.();
			return;
		}
		this.pushes.push(push);
		this.trimPushes();
	}

	private flushPushes(connection: Connection): void {
		if (connection.closed || this.connection !== connection || connection.flushing) return;
		connection.flushing = true;
		while (!connection.closed && this.connection === connection && this.pushes.length > 0) {
			const push = this.pushes.shift();
			if (push === undefined) break;
			if (!this.write(connection, push)) {
				this.pushes.unshift(push);
				break;
			}
		}
		connection.flushing = false;
	}

	private trimPushes(): void {
		let dropped = 0;
		while (this.pushes.length > this.maxBufferedPushes) {
			this.pushes.shift();
			dropped += 1;
			this._droppedPushes += 1;
		}
		if (dropped > 0) this.onPushesDropped?.(dropped);
	}

	private closeConnection(connection: Connection): void {
		if (connection.closed) return;
		connection.closed = true;
		connection.admission.disconnect();
		this.socketConnections.delete(connection.socket);
		if (this.connection === connection) {
			this.connection = undefined;
			this.runtime.cancelHandoffs?.();
		}
		try {
			connection.socket.end();
		} catch {
			// The peer is already gone.
		}
	}
}

/** Start the host's Unix socket listener. */
export async function serveHost(options: SocketServerOptions): Promise<HostSocketServer> {
	return HostSocketServerImpl.start(options);
}

/** Compatibility name for callers that prefer an explicit factory. */
export const createHostSocketServer = serveHost;
