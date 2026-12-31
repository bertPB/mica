import type { ImagePart, SessionEvent, SessionState } from "@mica/protocol";
import { FrameDecoder, FrameWriter } from "./codec.ts";
import {
	type AdmissionPush,
	type AdmissionReply,
	type Command,
	type ErrorResponse,
	HOST_PROTOCOL_VERSION,
	type HostCommand,
	type HostHello,
	isAdmissionPush,
	type OpenSessionCommand,
	type OpenStages,
	type Push,
	RESPONSE_KIND_BY_COMMAND,
	type Response,
	type ResponseData,
	type SessionCommand,
	type SessionKey,
} from "./wire.ts";

type WithoutSessionKey<T> = T extends { sessionKey: string } ? Omit<T, "sessionKey"> : never;
export type SessionCommandInput = WithoutSessionKey<SessionCommand>;

export class HostDisconnectedError extends Error {
	readonly code = "host_disconnected";

	constructor(reason: string) {
		super(`Host connection disconnected: ${reason}`);
		this.name = "HostDisconnectedError";
	}
}

export class HostCommandError extends Error {
	readonly code: string | undefined;

	constructor(error: string, code?: string) {
		super(error);
		this.name = "HostCommandError";
		this.code = code;
	}
}

export type SequenceGap = {
	sessionKey: SessionKey;
	expected: number;
	received: number;
};

export interface HostClient {
	connect(): Promise<HostHello>;
	session(sessionKey: string): HostSessionClient;
	close(): Promise<void>;
	onClosed(listener: (reason: string) => void): () => void;
}

export interface HostSessionClient {
	open(options: Omit<OpenSessionCommand, "type" | "sessionKey">): Promise<{
		state: SessionState;
		sessionPath?: string;
		leafId?: string | null;
		stages?: OpenStages;
	}>;
	send<T extends ResponseData["kind"]>(
		command: SessionCommandInput,
	): Promise<Extract<ResponseData, { kind: T }>>;
	onEvent(listener: (event: SessionEvent, seq: number) => void): () => void;
	onToolCall(
		listener: (call: {
			callId: string;
			name: string;
			arguments: unknown;
			rootSessionId?: string;
			agentId?: string;
			cwd?: string;
		}) => void,
	): () => void;
	onApproval(
		listener: (request: { requestId: string; toolName: string; input: unknown }) => void,
	): () => void;
	onGone(listener: (reason: string) => void): () => void;
	onHandoff?(listener: (boundary: { callId: string; leafId: string }) => void): () => void;
	resolveToolCall(
		callId: string,
		output: string,
		isError?: boolean,
		details?: unknown,
		images?: ImagePart[],
		terminate?: boolean,
		handoff?: boolean,
	): Promise<void>;
	/** Report progress for a host tool call that is still running. */
	updateToolCall?(callId: string, output: string): Promise<void>;
	resolveApproval(requestId: string, allow: boolean, reason?: string): Promise<void>;
	/** Observe sequence discontinuities instead of silently dropping them. */
	onGap(listener: (gap: SequenceGap) => void): () => void;
	close(): Promise<void>;
}

type SocketLike = {
	write(data: Uint8Array): number;
	end(): void;
};

type Pending = {
	resolve: (response: ResponseData) => void;
	reject: (error: Error) => void;
	/** Cleared when the answer arrives, so a settled request arms nothing. */
	timer?: ReturnType<typeof setTimeout>;
	/** Fires once while the command is still waiting, to report that it is. */
	slowTimer?: ReturnType<typeof setTimeout>;
};

/**
 * How long a command may wait for its answer.
 *
 * A host that has stopped answering usually stays connected, and a request with
 * no timer only ever settles on a reply or a disconnect. So one wedged host held
 * an `open` open forever, and because attach, create and delete all queue behind
 * one another in the supervisor, every later one waited with it: the browser sat
 * on "Connecting to agent", a new chat sat on "Starting session", and deleting
 * the stuck conversation queued up too. Failing here turns that into one refused
 * session instead of a server nobody can use.
 */
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * When a command has waited long enough to be worth saying so.
 *
 * Bookkeeping answers in milliseconds; opening the largest conversation on this
 * machine takes under a second. A command still waiting after this is not slow,
 * it is in trouble, and the minute before it gives up is a minute of a person
 * watching a spinner with nothing written down anywhere.
 */
const SLOW_COMMAND_MS = 5_000;

/**
 * The commands that are allowed to take as long as they like.
 *
 * A prompt is answered when the turn ends, and a turn runs for as long as the
 * work takes. Compaction is a model call of its own. Everything else is
 * bookkeeping that answers immediately or is broken.
 */
const UNBOUNDED_COMMANDS = new Set(["session.prompt", "session.continue", "session.compact"]);

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResponse(value: unknown): value is Response | ErrorResponse {
	if (
		!isRecord(value) ||
		value.type !== "response" ||
		typeof value.id !== "string" ||
		typeof value.success !== "boolean"
	)
		return false;
	if (value.success) return "data" in value;
	return (
		typeof value.error === "string" && (value.code === undefined || typeof value.code === "string")
	);
}

function isPush(value: unknown): value is Push {
	if (!isRecord(value) || typeof value.type !== "string" || typeof value.sessionKey !== "string")
		return false;
	switch (value.type) {
		case "event":
			return typeof value.seq === "number" && Number.isInteger(value.seq) && "event" in value;
		case "worktree.handoff":
			return typeof value.callId === "string" && typeof value.leafId === "string";
		case "tool.call":
			return (
				typeof value.callId === "string" &&
				typeof value.name === "string" &&
				"arguments" in value &&
				(value.rootSessionId === undefined || typeof value.rootSessionId === "string") &&
				(value.agentId === undefined || typeof value.agentId === "string") &&
				(value.cwd === undefined || typeof value.cwd === "string")
			);
		case "approval.request":
			return (
				typeof value.requestId === "string" &&
				typeof value.toolName === "string" &&
				"input" in value
			);
		case "session.gone":
			return typeof value.reason === "string";
		default:
			return false;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

class HostSessionClientImpl implements HostSessionClient {
	readonly sessionKey: SessionKey;
	private readonly parent: HostClientImpl;
	private readonly eventListeners = new Set<(event: SessionEvent, seq: number) => void>();
	private readonly toolCallListeners = new Set<
		(call: {
			callId: string;
			name: string;
			arguments: unknown;
			rootSessionId?: string;
			agentId?: string;
			cwd?: string;
		}) => void
	>();
	private readonly approvalListeners = new Set<
		(request: { requestId: string; toolName: string; input: unknown }) => void
	>();
	private readonly goneListeners = new Set<(reason: string) => void>();
	private readonly gapListeners = new Set<(gap: SequenceGap) => void>();
	private readonly handoffListeners = new Set<
		(boundary: { callId: string; leafId: string }) => void
	>();
	private lastSeq: number | undefined;

	constructor(parent: HostClientImpl, sessionKey: SessionKey) {
		this.parent = parent;
		this.sessionKey = sessionKey;
	}

	async open(options: Omit<OpenSessionCommand, "type" | "sessionKey">): Promise<{
		state: SessionState;
		sessionPath?: string;
		leafId?: string | null;
		stages?: OpenStages;
	}> {
		const opened = await this.parent.openSession(this.sessionKey, options);
		this.lastSeq = undefined;
		return opened;
	}

	send<T extends ResponseData["kind"]>(
		command: SessionCommandInput,
	): Promise<Extract<ResponseData, { kind: T }>> {
		return this.parent.sendSession<T>(this.sessionKey, command);
	}

	onEvent(listener: (event: SessionEvent, seq: number) => void): () => void {
		this.eventListeners.add(listener);
		return () => this.eventListeners.delete(listener);
	}

	onToolCall(
		listener: (call: {
			callId: string;
			name: string;
			arguments: unknown;
			rootSessionId?: string;
			agentId?: string;
			cwd?: string;
		}) => void,
	): () => void {
		this.toolCallListeners.add(listener);
		return () => this.toolCallListeners.delete(listener);
	}

	onApproval(
		listener: (request: { requestId: string; toolName: string; input: unknown }) => void,
	): () => void {
		this.approvalListeners.add(listener);
		return () => this.approvalListeners.delete(listener);
	}

	onGone(listener: (reason: string) => void): () => void {
		this.goneListeners.add(listener);
		return () => this.goneListeners.delete(listener);
	}

	onGap(listener: (gap: SequenceGap) => void): () => void {
		this.gapListeners.add(listener);
		return () => this.gapListeners.delete(listener);
	}

	onHandoff(listener: (boundary: { callId: string; leafId: string }) => void): () => void {
		this.handoffListeners.add(listener);
		return () => this.handoffListeners.delete(listener);
	}

	resolveToolCall(
		callId: string,
		output: string,
		isError?: boolean,
		details?: unknown,
		images?: ImagePart[],
		terminate?: boolean,
		handoff?: boolean,
	): Promise<void> {
		return this.parent.resolveToolCall(
			this.sessionKey,
			callId,
			output,
			isError,
			details,
			images,
			terminate,
			handoff,
		);
	}

	updateToolCall(callId: string, output: string): Promise<void> {
		return this.parent.updateToolCall(this.sessionKey, callId, output);
	}

	resolveApproval(requestId: string, allow: boolean, reason?: string): Promise<void> {
		return this.parent.resolveApproval(this.sessionKey, requestId, allow, reason);
	}

	async close(): Promise<void> {
		await this.send<"ok">({ type: "session.close" });
		this.lastSeq = undefined;
	}

	dispatch(push: Push): void {
		switch (push.type) {
			case "event": {
				const expected = this.lastSeq === undefined ? undefined : this.lastSeq + 1;
				if (expected !== undefined && push.seq !== expected) {
					const gap = { sessionKey: this.sessionKey, expected, received: push.seq };
					for (const listener of this.gapListeners) listener(gap);
				}
				this.lastSeq = push.seq;
				for (const listener of this.eventListeners) listener(push.event, push.seq);
				break;
			}
			case "worktree.handoff":
				for (const listener of this.handoffListeners)
					listener({ callId: push.callId, leafId: push.leafId });
				break;
			case "tool.call":
				for (const listener of this.toolCallListeners)
					listener({
						callId: push.callId,
						name: push.name,
						arguments: push.arguments,
						...(push.rootSessionId === undefined ? {} : { rootSessionId: push.rootSessionId }),
						...(push.agentId === undefined ? {} : { agentId: push.agentId }),
						...(push.cwd === undefined ? {} : { cwd: push.cwd }),
					});
				break;
			case "approval.request":
				for (const listener of this.approvalListeners)
					listener({ requestId: push.requestId, toolName: push.toolName, input: push.input });
				break;
			case "session.gone":
				for (const listener of this.goneListeners) listener(push.reason);
				break;
		}
	}

	/**
	 * The socket carrying this session died, so the session died with it.
	 *
	 * A host that stops on purpose says so with a `session.gone` push, and the
	 * runner listening for that tears the session down and offers a fresh agent.
	 * A host whose socket drops cannot send anything — the one notice went to the
	 * pool, which marks its record dead and would reconnect on the next acquire,
	 * while the runner holding this client heard nothing and stayed `started`.
	 * Every later command then rejected on the spot with "not connected", and
	 * neither `supervisor.get` nor `attach` nor `withRunner`'s retry looks past
	 * `started`, so the session was wedged until the container restarted.
	 *
	 * Reported through the same listeners as the push, because to everything
	 * above this line the two are the same event.
	 */
	hostGone(reason: string): void {
		for (const listener of this.goneListeners) listener(reason);
	}
}

export type HostClientOptions = {
	socketPath: string;
	/** How long a bounded command waits. Present so a test need not wait a minute. */
	requestTimeoutMs?: number;
	/** How long before a command still waiting is reported. Present for tests. */
	slowCommandMs?: number;
	/** Told when a command is taking too long, and again if it gives up. */
	onSlowCommand?: (info: { command: string; waitedMs: number; gaveUp: boolean }) => void;
	onAdmission?: (frame: AdmissionPush, reply: (frame: AdmissionReply) => void) => void;
	onAdmissionDisconnect?: () => void;
};

export class HostClientImpl implements HostClient {
	private readonly socketPath: string;
	private readonly sessions = new Map<SessionKey, HostSessionClientImpl>();
	private readonly pending = new Map<string, Pending>();
	private readonly closedListeners = new Set<(reason: string) => void>();
	private decoder = new FrameDecoder<unknown>();
	private socket: SocketLike | undefined;
	private connectionAttempt: Promise<HostHello> | undefined;
	private writer: FrameWriter | undefined;
	private hello: HostHello | undefined;
	private nextId = 0;
	private disconnected = false;

	private readonly requestTimeoutMs: number;
	private readonly slowCommandMs: number;
	private readonly onSlowCommand: HostClientOptions["onSlowCommand"];
	private readonly admissionOptions: HostClientOptions | undefined;

	constructor(socketPath: string | HostClientOptions) {
		this.socketPath = typeof socketPath === "string" ? socketPath : socketPath.socketPath;
		const options = typeof socketPath === "string" ? undefined : socketPath;
		this.admissionOptions = options;
		this.requestTimeoutMs = options?.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
		this.slowCommandMs = options?.slowCommandMs ?? SLOW_COMMAND_MS;
		this.onSlowCommand = options?.onSlowCommand;
	}

	async connect(): Promise<HostHello> {
		if (this.hello && this.socket !== undefined && !this.disconnected) return this.hello;
		if (this.connectionAttempt) return this.connectionAttempt;
		this.connectionAttempt = this.openConnection();
		try {
			return await this.connectionAttempt;
		} finally {
			this.connectionAttempt = undefined;
		}
	}

	session(sessionKey: SessionKey): HostSessionClient {
		let session = this.sessions.get(sessionKey);
		if (!session) {
			session = new HostSessionClientImpl(this, sessionKey);
			this.sessions.set(sessionKey, session);
		}
		return session;
	}

	async close(): Promise<void> {
		this.disconnect("client closed", false);
	}

	/** Ask the host to stop, then close this client's socket. */
	async shutdown(): Promise<void> {
		if (this.socket !== undefined && !this.disconnected) {
			try {
				await this.request({ type: "host.shutdown" });
			} finally {
				await this.close();
			}
			return;
		}
		await this.close();
	}

	onClosed(listener: (reason: string) => void): () => void {
		this.closedListeners.add(listener);
		return () => this.closedListeners.delete(listener);
	}

	openSession(
		sessionKey: SessionKey,
		options: Omit<OpenSessionCommand, "type" | "sessionKey">,
	): Promise<{
		state: SessionState;
		sessionPath?: string;
		leafId?: string | null;
		stages?: OpenStages;
	}> {
		return this.request({ type: "session.open", sessionKey, ...options }).then((data) => {
			if (data.kind !== "opened")
				throw new HostCommandError(`Expected opened response, got ${data.kind}`);
			return data;
		});
	}

	async sendSession<T extends ResponseData["kind"]>(
		sessionKey: SessionKey,
		command: SessionCommandInput,
	): Promise<Extract<ResponseData, { kind: T }>> {
		if (
			command.type === "session.previewWorkflowRecovery" ||
			command.type === "session.resumeWorkflow"
		) {
			const hello = await this.connect();
			if (!hello.capabilities?.includes("workflow-recovery"))
				throw new HostCommandError("Restart host to enable recovery", "bad_request");
		}
		// The session client supplies the key that Omit removed from the shared union.
		const fullCommand = { ...command, sessionKey } as SessionCommand;
		const data = await this.request(fullCommand);
		const expected = commandResponseKind(command.type);
		if (data.kind !== expected)
			throw new HostCommandError(`Expected ${expected} response, got ${data.kind}`);
		// The command-to-response map above validates the generic response shape at runtime.
		return data as Extract<ResponseData, { kind: T }>;
	}

	resolveToolCall(
		sessionKey: SessionKey,
		callId: string,
		output: string,
		isError?: boolean,
		details?: unknown,
		images?: ImagePart[],
		terminate?: boolean,
		handoff?: boolean,
	): Promise<void> {
		return this.request({
			type: "tool.result",
			sessionKey,
			callId,
			output,
			isError,
			details,
			...(images ? { images } : {}),
			...(terminate ? { terminate } : {}),
			...(handoff ? { handoff } : {}),
		}).then((data) => {
			if (data.kind !== "ok") {
				throw new HostCommandError(`Expected ok response, got ${data.kind}`);
			}
		});
	}

	updateToolCall(sessionKey: SessionKey, callId: string, output: string): Promise<void> {
		return this.request({ type: "tool.update", sessionKey, callId, output }).then((data) => {
			if (data.kind !== "ok") throw new HostCommandError(`Expected ok response, got ${data.kind}`);
		});
	}

	resolveApproval(
		sessionKey: SessionKey,
		requestId: string,
		allow: boolean,
		reason?: string,
	): Promise<void> {
		return this.request({ type: "approval.decision", sessionKey, requestId, allow, reason }).then(
			(data) => {
				if (data.kind !== "ok")
					throw new HostCommandError(`Expected ok response, got ${data.kind}`);
			},
		);
	}

	dispatch(push: Push): void {
		const session = this.sessions.get(push.sessionKey) ?? this.createSession(push.sessionKey);
		session.dispatch(push);
	}

	private createSession(sessionKey: SessionKey): HostSessionClientImpl {
		const session = new HostSessionClientImpl(this, sessionKey);
		this.sessions.set(sessionKey, session);
		return session;
	}

	private async openConnection(): Promise<HostHello> {
		this.disconnected = false;
		this.decoder = new FrameDecoder();
		let connection: SocketLike | undefined;
		try {
			connection = await Bun.connect({
				unix: this.socketPath,
				socket: {
					open: (socket) => {
						this.socket = socket;
						this.writer = new FrameWriter(socket);
					},
					// Without this a frame the socket would not take in one go
					// stays half-written and the host reads a broken line.
					drain: () => this.writer?.flush(),
					data: (socket, data) => this.receive(socket, data),
					close: (socket) => {
						if (this.socket === socket) this.disconnect("socket closed", true);
					},
					error: (socket, error) => {
						if (this.socket === socket) this.disconnect(error.message, true);
					},
				},
			});
			this.socket = connection;
			this.writer ??= new FrameWriter(connection);
			const data = await this.request({
				type: "host.hello",
				protocolVersion: HOST_PROTOCOL_VERSION,
			});
			if (data.kind !== "hello")
				throw new HostCommandError(`Expected hello response, got ${data.kind}`);
			this.hello = data;
			return data;
		} catch (error) {
			if (this.socket === connection || this.socket !== undefined)
				this.disconnect(errorMessage(error), true);
			throw error;
		}
	}

	private receive(socket: object, data: Uint8Array): void {
		if (this.socket !== socket) return;
		let frames: unknown[];
		try {
			frames = this.decoder.push(data);
		} catch (error) {
			this.disconnect(errorMessage(error), true);
			return;
		}
		for (const frame of frames) {
			if (isAdmissionPush(frame)) {
				this.admissionOptions?.onAdmission?.(frame, (reply) => this.writer?.write(reply));
			} else if (isResponse(frame)) {
				this.resolveResponse(frame);
			} else if (isPush(frame)) {
				this.dispatch(frame);
			} else {
				this.disconnect("Invalid host frame", true);
				return;
			}
		}
	}

	private resolveResponse(response: Response | ErrorResponse): void {
		const request = this.pending.get(response.id);
		if (!request) return;
		this.pending.delete(response.id);
		if (request.timer !== undefined) clearTimeout(request.timer);
		if (request.slowTimer !== undefined) clearTimeout(request.slowTimer);
		if (response.success) request.resolve(response.data);
		else request.reject(new HostCommandError(response.error, response.code));
	}

	private request(command: SessionCommand | HostCommand): Promise<ResponseData> {
		if (this.socket === undefined || this.disconnected)
			return Promise.reject(new HostDisconnectedError("not connected"));
		const id = `${process.pid}-${++this.nextId}`;
		const deferred = Promise.withResolvers<ResponseData>();
		const pending: Pending = { resolve: deferred.resolve, reject: deferred.reject };
		if (!UNBOUNDED_COMMANDS.has(command.type)) {
			const allowance = this.requestTimeoutMs;
			const startedAt = Date.now();
			// Says so while it is still happening, rather than a minute later.
			pending.slowTimer = setTimeout(() => {
				if (!this.pending.has(id)) return;
				this.onSlowCommand?.({
					command: command.type,
					waitedMs: Date.now() - startedAt,
					gaveUp: false,
				});
			}, this.slowCommandMs);
			pending.slowTimer.unref?.();
			pending.timer = setTimeout(() => {
				if (!this.pending.delete(id)) return;
				if (pending.slowTimer !== undefined) clearTimeout(pending.slowTimer);
				this.onSlowCommand?.({
					command: command.type,
					waitedMs: Date.now() - startedAt,
					gaveUp: true,
				});
				deferred.reject(
					new HostCommandError(
						`the agent host did not answer ${command.type} within ${allowance / 1_000}s`,
						"agent_unavailable",
					),
				);
				/*
				 * And let the host go.
				 *
				 * A host that has not answered one bounded command in a minute is not
				 * going to answer the next one either, and it used to be left in the
				 * pool: every later attach queued behind the same wedged process and
				 * waited its own minute, until somebody restarted the container.
				 * Dropping it here costs one refused command and the next attach gets
				 * a host that works.
				 */
				this.disconnect(
					`the agent host stopped answering (${command.type} waited ${Math.round(allowance / 1_000)}s)`,
					true,
				);
			}, allowance);
			// Never hold the process open for a host that has stopped talking.
			pending.timer.unref?.();
		}
		this.pending.set(id, pending);
		// The command has already been assembled from a typed command union.
		const frame = { ...command, id } as Command;
		try {
			this.writer?.write(frame);
		} catch (error) {
			this.disconnect(errorMessage(error), true);
		}
		return deferred.promise;
	}

	private disconnect(reason: string, notify: boolean): void {
		if (this.disconnected && this.socket === undefined) return;
		this.disconnected = true;
		this.admissionOptions?.onAdmissionDisconnect?.();
		const socket = this.socket;
		this.socket = undefined;
		this.hello = undefined;
		for (const [id, request] of this.pending) {
			this.pending.delete(id);
			if (request.timer !== undefined) clearTimeout(request.timer);
			if (request.slowTimer !== undefined) clearTimeout(request.slowTimer);
			request.reject(new HostDisconnectedError(reason));
		}
		try {
			socket?.end();
		} catch {
			// The peer is already gone.
		}
		if (notify) {
			/*
			 * The pool first, so the record is already marked dead when the runners
			 * react: `releaseSession` then skips a close round-trip down a socket
			 * that is gone, rather than waiting out its timeout.
			 */
			for (const listener of this.closedListeners) listener(reason);
			for (const session of this.sessions.values()) session.hostGone(reason);
		}
	}
}

function commandResponseKind(type: SessionCommand["type"]): ResponseData["kind"] {
	return RESPONSE_KIND_BY_COMMAND[type] ?? "ok";
}

/** Connect to a host and complete its protocol handshake before resolving. */
export async function connectHost(socketPath: string | HostClientOptions): Promise<HostClient> {
	const client = new HostClientImpl(socketPath);
	await client.connect();
	return client;
}

export const createHostClient = connectHost;
