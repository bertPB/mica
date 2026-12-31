/**
 * Protocol client.
 *
 * One WebSocket carrying both request/reply and the live event stream. Replies are
 * paired with requests by the echoed `id` — necessary because a command can also
 * trigger broadcasts that arrive *before* its own reply (a failed attach announces
 * itself to every client first), so “next frame” is never a safe assumption.
 */
import {
	type BrowserEvent,
	type ClientCommand,
	type DeviceIdentity,
	type FileEntry,
	FileEntrySchema,
	type GlobalEvent,
	type PcGrantRef,
	type PcHostSettings,
	type PcOperation,
	PcRunOutputSchema,
	PcRunResultSchema,
	PROTOCOL_VERSION,
	type ProtocolError,
	ProtocolErrorSchema,
	RegisterPcHostSchema,
	type ServerFrame,
	ServerFrameSchema,
	type SessionEvent,
	type TerminalEvent,
	WindowsPathSchema,
	type WorkflowRecoveryPreview,
} from "@mica/protocol";
import { socketUrlForServer } from "./connections.ts";

export type ConnectionStatus = "connecting" | "open" | "closed";

export type ConnectionFailure = {
	kind: "authentication" | "protocol" | "network";
	message: string;
};

export type SessionSync = {
	revision: string;
	sequence: number;
	replayFromSequence: number;
	resetRequired: boolean;
};

export type SessionEventMeta = {
	revision: string;
	sequence: number;
	snapshot: boolean;
};

export type ClientHandlers = {
	onSessionEvent: (sessionId: string, event: SessionEvent, meta: SessionEventMeta) => void;
	/** Sent before a subscription's replay and live stream are enabled. */
	onSessionSync?: (sessionId: string, sync: SessionSync) => void;
	/** A sequenced frame could not be applied safely; fetch authoritative history. */
	onSessionResync?: (sessionId: string) => void;
	onGlobalEvent: (event: GlobalEvent) => void;
	onTerminalEvent: (terminalId: string, event: TerminalEvent) => void;
	onBrowserEvent?: (tabId: string, event: BrowserEvent) => void;
	onStatusChange: (status: ConnectionStatus) => void;
	onConnectionFailure: (failure: ConnectionFailure) => void;
	/** The desktop's own PC state, read again whenever it may have changed. */
	onPcLocalState?: (state: LocalPcState) => void;
};

export class CommandError extends Error {
	readonly protocolError: ProtocolError;
	constructor(protocolError: ProtocolError) {
		super(protocolError.message);
		this.name = "CommandError";
		this.protocolError = protocolError;
	}
}

type Pending = {
	resolve: (data: unknown) => void;
	reject: (error: unknown) => void;
	/** Fires when the reply has been a long time coming; see `#onRequestStalled`. */
	stallTimer: ReturnType<typeof setTimeout> | null;
	/** How many frames the socket had delivered when this went out. */
	framesAtSend: number;
};

const RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const AUTHENTICATION_TIMEOUT_MS = 10_000;
/**
 * How long a socket may sit in CONNECTING before it is given up on.
 *
 * A server whose event loop is saturated accepts the TCP connection into the
 * kernel's backlog and never completes the upgrade. The browser does not time that
 * out on its own, so without this the tab sat on "Reconnecting…" with no retry
 * scheduled, until the server's watchdog reset the connection minutes later.
 */
const CONNECT_TIMEOUT_MS = 20_000;
/**
 * How long a request may wait with no frame of any kind arriving before the socket
 * is asked whether anyone is there. A frame of any kind, because a slow reply on a
 * socket that is still delivering other frames is slow, not dead.
 */
const REQUEST_STALL_MS = 12_000;
/** How long a ping may go unanswered, with nothing else arriving, before the socket is replaced. */
const PROBE_TIMEOUT_MS = 9_000;
/** The same ping when the tab has just come back, where a dead socket is the likely case. */
const WAKE_PROBE_TIMEOUT_MS = 2_500;
/**
 * Either ping while this PC runs something for the server, which a new socket would end.
 * The server has been frozen for 31 s by a stalled disk and then carried on.
 */
const PC_RUN_PROBE_TIMEOUT_MS = 45_000;
/**
 * How long an authenticated socket has to last to count as a working one.
 *
 * A socket that carried traffic for this long and then dropped says the server is
 * there, so the next attempt starts at one second again. A socket that authenticates
 * and dies at once says nothing of the kind, and its retries keep backing off.
 */
const STABLE_CONNECTION_MS = 10_000;

/**
 * What to say when a socket will not open.
 *
 * A page cannot see why an upgrade failed. The browser hides the HTTP response, so a
 * server that is not running, an origin the server does not allow, and a sign-in page
 * standing in front of the server all look the same from here. Name what is worth
 * checking rather than asserting one cause.
 */
export function socketFailureMessage(url: string): string {
	return (
		`could not open the socket to ${url}. Check that the server is running, that it ` +
		"allows this origin, and that no sign-in page stands in front of it."
	);
}

/**
 * A socket that would not open, as opposed to a rejected address or a refused credential.
 *
 * Only this failure is worth asking a shell to explain. A URL the connection screen
 * refuses never reached the network, so there is nothing to diagnose.
 */
export class SocketFailure extends Error {
	constructor(url: string) {
		super(socketFailureMessage(url));
		this.name = "SocketFailure";
	}
}

/**
 * A shell around the page may install this, to explain what the page cannot see.
 *
 * The desktop app does. It can read a reply from another origin, and it can see the HTTP
 * response the browser hides, so it can tell a sign-in page from a server that is down.
 */
type ServerDiagnosis = (serverUrl: string) => Promise<string | null>;

/** Add whatever the shell can tell us about a failure to the page's own message. */
export async function explainSocketFailure(serverUrl: string, message: string): Promise<string> {
	const diagnose = (globalThis as { __micaDiagnose?: ServerDiagnosis }).__micaDiagnose;
	if (!diagnose) return message;
	try {
		const extra = await diagnose(serverUrl);
		return extra ? `${message} ${extra}` : message;
	} catch {
		// A shell that cannot answer must not replace the failure with its own.
		return message;
	}
}

const LocalPcStateSchema = RegisterPcHostSchema.omit({ command: true });
export type LocalPcState = ReturnType<typeof LocalPcStateSchema.parse>;
type PcFrame = Extract<ServerFrame, { kind: `pc-${string}` }>;
type PcBridge = {
	state(): Promise<LocalPcState>;
	setSettings(settings: PcHostSettings): Promise<LocalPcState>;
	requestGrant(
		request: Omit<Extract<PcFrame, { kind: "pc-grant-request" }>, "kind"> & { server: string },
	): Promise<boolean>;
	endGrant(ref: PcGrantRef): Promise<void>;
	run(
		request: PcGrantRef & { requestId: string; operation: PcOperation; server: string },
		onOutput: (chunk: string) => void,
	): Promise<unknown>;
	cancel(requestId: string): Promise<void>;
	pickFolder(): Promise<string | null>;
};
declare global {
	interface Window {
		__micaPc?: PcBridge;
	}
}

export class MicaClient {
	#socket: WebSocket | null = null;
	#pending = new Map<string, Pending>();
	/** What this PC runs for the server over this socket, until the server has the result. */
	#pcRuns = 0;
	/** When a part of a copy was last asked for. The PC can be done with those while the copy goes on. */
	#copiedAt = 0;
	#nextId = 0;
	#handlers: ClientHandlers;
	#url: string;
	#credential: string;
	#closedByUs = false;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#authenticationTimer: ReturnType<typeof setTimeout> | null = null;
	#reconnectAttempt = 0;
	#reconnectFailureReported = false;
	#authenticatedEver = false;
	#authenticatedThisSocket = false;
	#helloReceived = false;
	#failureReported = false;
	/** When the current socket authenticated, or 0 when no socket has. */
	#authenticatedAt = 0;
	/** When the current socket last delivered a frame, or 0 when it has delivered none. */
	#lastFrameAt = 0;
	/**
	 * How many frames the current socket has delivered. A count rather than a time
	 * for the liveness checks below: a frame and a request in the same millisecond
	 * are common, and a clock cannot order them.
	 */
	#framesReceived = 0;
	#sessionCursors = new Map<string, { revision: string; sequence: number }>();
	#connectTimer: ReturnType<typeof setTimeout> | null = null;
	#probeInFlight: { timer: ReturnType<typeof setTimeout>; framesAtSend: number } | null = null;
	/** How many times a socket that has never authenticated may be retried before failing. */
	#initialRetries: number;
	#initialAttempt = 0;
	#random: () => number;
	#removeWakeListeners: (() => void) | null = null;

	constructor(
		handlers: ClientHandlers,
		options: {
			url: string;
			credential: string;
			/**
			 * Retries before the first authentication, with the same backoff as later
			 * ones. Zero, the default, reports a socket that will not open at once,
			 * which is right when a person just typed the address. A remembered profile
			 * that opens with the page is better served by trying for a while: the
			 * server may be a few seconds into a restart.
			 */
			initialRetries?: number;
			/** For tests. Spreads reconnects so every tab does not return at once. */
			random?: () => number;
		},
	) {
		this.#handlers = handlers;
		this.#url = options.url;
		this.#credential = options.credential;
		this.#initialRetries = options.initialRetries ?? 0;
		this.#random = options.random ?? Math.random;
		this.#installWakeListeners();
	}

	connect(): void {
		this.#closedByUs = false;
		this.#reconnectAttempt = 0;
		this.#initialAttempt = 0;
		this.#reconnectFailureReported = false;
		if (this.#reconnectTimer !== null) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		if (!this.#socket) this.#open();
	}

	#open(): void {
		if (this.#closedByUs || this.#socket) return;
		this.#handlers.onStatusChange("connecting");
		this.#helloReceived = false;
		this.#authenticatedThisSocket = false;
		this.#failureReported = false;
		this.#authenticatedAt = 0;
		this.#lastFrameAt = 0;
		this.#framesReceived = 0;
		this.#pcRuns = 0;
		this.#copiedAt = 0;

		let socket: WebSocket;
		try {
			socket = new WebSocket(this.#url);
		} catch {
			if (this.#authenticatedEver) this.#retryNetworkFailure();
			else this.#networkFailureBeforeAuthentication();
			return;
		}
		this.#socket = socket;
		this.#startConnectTimer(socket);

		socket.addEventListener("open", () => {
			if (this.#socket !== socket) return;
			this.#clearConnectTimer();
			this.#startAuthenticationTimer(socket);
		});

		socket.addEventListener("message", (event) => {
			if (this.#socket !== socket || this.#failureReported) return;
			this.#lastFrameAt = Date.now();
			this.#framesReceived += 1;
			let parsed: unknown;
			try {
				parsed = JSON.parse(String(event.data));
			} catch {
				this.#fail("protocol", "invalid server frame");
				return;
			}

			const frame = ServerFrameSchema.safeParse(parsed);
			if (!frame.success) {
				if (!this.#helloReceived || !this.#authenticatedThisSocket) {
					this.#fail("protocol", "invalid server frame");
				}
				return;
			}

			if (!this.#helloReceived) {
				if (frame.data.kind !== "hello") {
					this.#fail("protocol", "expected hello as the first server frame");
					return;
				}
				this.#helloReceived = true;
				if (frame.data.protocolVersion !== PROTOCOL_VERSION) {
					this.#fail(
						"protocol",
						`protocol version mismatch: server=${frame.data.protocolVersion}, client=${PROTOCOL_VERSION}`,
					);
					return;
				}
				this.#sendHandshake(socket, { kind: "authenticate", credential: this.#credential });
				return;
			}

			if (!this.#authenticatedThisSocket) {
				if (frame.data.kind === "auth-error") {
					this.#fail("authentication", frame.data.message);
				} else if (frame.data.kind === "authenticated") {
					this.#authenticatedThisSocket = true;
					this.#authenticatedEver = true;
					this.#authenticatedAt = Date.now();
					this.#reconnectFailureReported = false;
					this.#clearAuthenticationTimer();
					this.#handlers.onStatusChange("open");
					void this.#registerPc(socket).catch(() => undefined);
				} else {
					this.#fail("protocol", "expected authenticated server frame");
				}
				return;
			}

			switch (frame.data.kind) {
				case "pc-grant-request":
				case "pc-grant-revoke":
				case "pc-run-request":
				case "pc-run-cancel":
					void this.#handlePcFrame(socket, frame.data).catch(() => undefined);
					return;
				case "session-sync": {
					const sync: SessionSync = {
						revision: frame.data.revision,
						sequence: frame.data.sequence,
						replayFromSequence: frame.data.replayFromSequence,
						resetRequired: frame.data.resetRequired,
					};
					if (sync.replayFromSequence > sync.sequence + 1) {
						this.#handlers.onSessionResync?.(frame.data.sessionId);
						return;
					}
					/*
					 * A matching retained cursor can require replay. Start immediately
					 * before that range. The ordered replay then advances to `sequence`.
					 */
					this.#sessionCursors.set(frame.data.sessionId, {
						revision: sync.revision,
						sequence: sync.replayFromSequence - 1,
					});
					this.#handlers.onSessionSync?.(frame.data.sessionId, sync);
					return;
				}
				case "session-event": {
					const cursor = this.#sessionCursors.get(frame.data.sessionId);
					if (frame.data.snapshot) {
						if (!cursor || cursor.revision !== frame.data.revision) {
							this.#handlers.onSessionResync?.(frame.data.sessionId);
							return;
						}
						// A delayed snapshot cannot overwrite events already accepted.
						if (frame.data.sequence < cursor.sequence) return;
						if (frame.data.sequence > cursor.sequence) {
							this.#handlers.onSessionResync?.(frame.data.sessionId);
							return;
						}
						this.#handlers.onSessionEvent(frame.data.sessionId, frame.data.event, {
							revision: frame.data.revision,
							sequence: frame.data.sequence,
							snapshot: true,
						});
						return;
					}

					const announcesReset =
						cursor?.revision !== frame.data.revision &&
						frame.data.event.type === "transcript.reset" &&
						frame.data.sequence === 1;
					if (!cursor || (cursor.revision !== frame.data.revision && !announcesReset)) {
						this.#handlers.onSessionResync?.(frame.data.sessionId);
						return;
					}
					if (!announcesReset) {
						if (frame.data.sequence <= cursor.sequence) return;
						if (frame.data.sequence !== cursor.sequence + 1) {
							this.#handlers.onSessionResync?.(frame.data.sessionId);
							return;
						}
					}
					this.#sessionCursors.set(frame.data.sessionId, {
						revision: frame.data.revision,
						sequence: frame.data.sequence,
					});
					this.#handlers.onSessionEvent(frame.data.sessionId, frame.data.event, {
						revision: frame.data.revision,
						sequence: frame.data.sequence,
						snapshot: false,
					});
					return;
				}
				case "global-event":
					this.#handlers.onGlobalEvent(frame.data.event);
					return;
				case "terminal-event":
					this.#handlers.onTerminalEvent(frame.data.terminalId, frame.data.event);
					return;
				case "browser-event":
					this.#handlers.onBrowserEvent?.(frame.data.tabId, frame.data.event);
					return;
				case "result": {
					const pending = this.#take(frame.data.id);
					pending?.resolve(frame.data.data);
					return;
				}
				case "error": {
					const pending = this.#take(frame.data.id);
					pending?.reject(new CommandError(frame.data.error));
					return;
				}
				case "auth-error":
					this.#fail("authentication", frame.data.message);
					return;
				default:
					// Handshake-only frames are not application frames. Ignore them
					// after authentication, preserving the old client's tolerant
					// handling of frames from a newer server.
					return;
			}
		});

		socket.addEventListener("close", () => {
			if (this.#socket !== socket) return;
			this.#clearConnectTimer();
			this.#clearAuthenticationTimer();
			this.#clearProbe();
			this.#clearConnectionState();
			if (this.#failureReported || this.#closedByUs) {
				this.#socket = null;
				this.#rejectPending("connection closed");
				this.#handlers.onStatusChange("closed");
				return;
			}
			if (!this.#authenticatedThisSocket) {
				if (this.#authenticatedEver) {
					this.#socket = null;
					this.#rejectPending("connection closed");
					this.#retryNetworkFailure();
					return;
				}
				this.#networkFailureBeforeAuthentication(socket);
				return;
			}
			this.#socket = null;
			this.#rejectPending("connection closed");
			this.#handlers.onStatusChange("closed");
			this.#scheduleReconnect();
		});

		socket.addEventListener("error", () => {
			if (this.#socket !== socket || this.#failureReported) return;
			if (this.#authenticatedEver) {
				this.#retryNetworkFailure(socket);
				return;
			}
			this.#networkFailureBeforeAuthentication(socket);
		});
	}

	/**
	 * A socket that would not open before anyone had ever authenticated.
	 *
	 * With retries to spend, the socket is dropped and another is tried after the
	 * usual backoff, and the status stays "connecting" throughout: the page opened
	 * while the server was restarting, and a spinner for a while is the right answer
	 * to that. Out of retries, it is the failure it always was.
	 */
	#networkFailureBeforeAuthentication(socket?: WebSocket): void {
		if (socket !== undefined && this.#socket !== socket) return;
		if (this.#closedByUs || this.#failureReported || this.#initialAttempt >= this.#initialRetries) {
			this.#fail("network", socketFailureMessage(this.#url));
			return;
		}
		const attempt = this.#initialAttempt;
		this.#initialAttempt += 1;
		this.#clearConnectTimer();
		this.#clearAuthenticationTimer();
		this.#clearConnectionState();
		const current = this.#socket;
		this.#socket = null;
		this.#rejectPending("connection closed");
		try {
			current?.close();
		} catch {
			// A failed or already-closed WebSocket has no further cleanup.
		}
		if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			this.#open();
		}, this.#backoffDelay(attempt).delay);
	}

	#startConnectTimer(socket: WebSocket): void {
		this.#clearConnectTimer();
		this.#connectTimer = setTimeout(() => {
			this.#connectTimer = null;
			if (this.#socket !== socket || socket.readyState === WebSocket.OPEN) return;
			if (this.#authenticatedEver) this.#retryNetworkFailure(socket);
			else this.#networkFailureBeforeAuthentication(socket);
		}, CONNECT_TIMEOUT_MS);
	}

	#clearConnectTimer(): void {
		if (this.#connectTimer !== null) clearTimeout(this.#connectTimer);
		this.#connectTimer = null;
	}

	/**
	 * Ask the server whether anyone is there, and replace the socket if not.
	 *
	 * The one thing a page cannot see is a socket the server accepted and then
	 * stopped reading: nothing closes, nothing errors, every request simply never
	 * returns. A phone that slept long enough to lose its address translation holds
	 * exactly such a socket. A ping that goes unanswered while nothing else arrives
	 * either is the evidence; a frame of any kind arriving in the meantime is proof
	 * of life, and the socket is kept.
	 */
	#probe(timeoutMs = PROBE_TIMEOUT_MS, onDead: () => void = () => this.restart()): void {
		if (this.#probeInFlight !== null) return;
		const socket = this.#socket;
		if (!socket || socket.readyState !== WebSocket.OPEN || !this.#authenticatedThisSocket) return;
		const framesAtSend = this.#framesReceived;
		const timer = setTimeout(
			() => {
				if (this.#probeInFlight?.timer !== timer) return;
				this.#probeInFlight = null;
				if (this.#socket === socket && this.#framesReceived === framesAtSend) onDead();
			},
			this.#servesPc() ? PC_RUN_PROBE_TIMEOUT_MS : timeoutMs,
		);
		this.#probeInFlight = { timer, framesAtSend };
		const settle = (): void => this.#clearProbe(timer);
		this.send({ command: "ping" }).then(settle, settle);
	}

	#servesPc(): boolean {
		return this.#pcRuns > 0 || Date.now() - this.#copiedAt < PC_RUN_PROBE_TIMEOUT_MS;
	}

	#clearProbe(timer?: ReturnType<typeof setTimeout>): void {
		const probe = this.#probeInFlight;
		if (probe === null) return;
		if (timer !== undefined && probe.timer !== timer) return;
		clearTimeout(probe.timer);
		this.#probeInFlight = null;
	}

	#onRequestStalled(id: string): void {
		const pending = this.#pending.get(id);
		if (!pending) return;
		pending.stallTimer = null;
		// Other frames have arrived since: the server is there and this reply is slow.
		if (this.#framesReceived > pending.framesAtSend) return;
		this.#probe();
	}

	/**
	 * The tab came back, or the network did.
	 *
	 * A person is looking, so nothing waits on a backoff or on a socket from before:
	 * reconnecting costs a few hundred milliseconds, and every second of waiting is
	 * a second of a stale transcript and a banner. A retry waiting out its delay
	 * goes at once. A socket still connecting was opened while the phone held the
	 * tab frozen, and is replaced rather than given its twenty seconds. An open one
	 * gets a short ping, since a background tab is where half-open sockets are made
	 * and a live server answers in milliseconds.
	 */
	#wake(): void {
		if (this.#closedByUs) return;
		this.#reconnectAttempt = 0;
		if (this.#socket !== null && this.#authenticatedThisSocket) {
			// A long ping keeps its clock, or every return to the window would start it again. One
			// sent before the last frame can no longer show that the socket is dead.
			if (!this.#servesPc() || this.#probeInFlight?.framesAtSend !== this.#framesReceived)
				this.#clearProbe();
			this.#probe(WAKE_PROBE_TIMEOUT_MS, () => this.#reconnectNow());
			return;
		}
		if (this.#socket !== null && !this.#authenticatedEver) return;
		this.#reconnectNow();
	}

	/** Drop whatever socket there is and open a new one without waiting out a backoff. */
	#reconnectNow(): void {
		if (this.#socket !== null) this.restart();
		if (this.#socket !== null || this.#reconnectTimer === null) return;
		clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = null;
		this.#open();
	}

	#installWakeListeners(): void {
		if (typeof document === "undefined" || typeof window === "undefined") return;
		if (typeof document.addEventListener !== "function") return;
		const onVisibilityChange = (): void => {
			if (document.visibilityState === "visible") this.#wake();
		};
		const onOnline = (): void => this.#wake();
		document.addEventListener("visibilitychange", onVisibilityChange);
		window.addEventListener("online", onOnline);
		this.#removeWakeListeners = () => {
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("online", onOnline);
		};
	}

	#backoffDelay(attempt: number): { base: number; delay: number } {
		const base = Math.min(RECONNECT_DELAY_MS * 2 ** Math.min(attempt, 5), MAX_RECONNECT_DELAY_MS);
		// Spread by a quarter either way, so every tab and device that lost the same
		// server does not come back in the same second and read history together.
		return { base, delay: Math.round(base * (0.75 + this.#random() * 0.5)) };
	}

	#retryNetworkFailure(socket?: WebSocket): void {
		if (this.#closedByUs || !this.#authenticatedEver) {
			this.#fail("network", socketFailureMessage(this.#url));
			return;
		}
		if (socket !== undefined && this.#socket !== socket) return;
		this.#failureReported = true;
		this.#clearConnectTimer();
		this.#clearAuthenticationTimer();
		this.#clearProbe();
		this.#clearConnectionState();
		const current = this.#socket;
		this.#socket = null;
		this.#rejectPending("connection closed");
		try {
			current?.close();
		} catch {
			// A failed or already-closed WebSocket has no further cleanup.
		}
		this.#handlers.onStatusChange("closed");
		this.#scheduleReconnect();
	}

	#startAuthenticationTimer(socket: WebSocket): void {
		this.#clearAuthenticationTimer();
		this.#authenticationTimer = setTimeout(() => {
			if (this.#socket !== socket || this.#authenticatedThisSocket || this.#failureReported) return;
			if (this.#authenticatedEver) this.#retryNetworkFailure(socket);
			else this.#fail("authentication", "authentication timed out");
		}, AUTHENTICATION_TIMEOUT_MS);
	}

	#clearAuthenticationTimer(): void {
		if (this.#authenticationTimer !== null) clearTimeout(this.#authenticationTimer);
		this.#authenticationTimer = null;
	}

	#clearConnectionState(): void {
		this.#sessionCursors.clear();
	}

	/**
	 * A history page was committed at this journal position.
	 *
	 * The cursor moved only with live frames, so a page read while unsubscribed left it
	 * where the last subscription ended. The next subscribe then asked for everything
	 * since, and the server replayed a whole finished turn over a transcript that
	 * already held its end: every tool went back to running and forward again, and the
	 * last turn visibly redrew itself. The page is stamped with the position the
	 * server held when it answered, so nothing below it needs replaying.
	 */
	advanceSessionCursor(sessionId: string, revision: string, sequence: number): void {
		const held = this.#sessionCursors.get(sessionId);
		if (held && held.revision === revision && held.sequence >= sequence) return;
		this.#sessionCursors.set(sessionId, { revision, sequence });
	}

	#sendHandshake(socket: WebSocket, frame: { kind: "authenticate"; credential: string }): void {
		try {
			socket.send(JSON.stringify(frame));
		} catch {
			if (this.#authenticatedEver) this.#retryNetworkFailure(socket);
			else this.#fail("network", socketFailureMessage(this.#url));
		}
	}

	#fail(kind: ConnectionFailure["kind"], message: string): void {
		if (this.#failureReported || this.#closedByUs) return;
		this.#failureReported = true;
		this.#closedByUs = true;
		this.#clearConnectTimer();
		this.#clearAuthenticationTimer();
		this.#clearProbe();
		this.#clearConnectionState();
		this.#handlers.onConnectionFailure({ kind, message });
		this.#rejectPending(message);
		const socket = this.#socket;
		this.#socket = null;
		try {
			socket?.close();
		} catch {
			// A failed or already-closed WebSocket has no further cleanup.
		}
		this.#handlers.onStatusChange("closed");
	}

	#rejectPending(message: string): void {
		const inFlight = [...this.#pending.values()];
		this.#pending.clear();
		for (const pending of inFlight) {
			if (pending.stallTimer !== null) clearTimeout(pending.stallTimer);
			pending.reject(new CommandError({ code: "internal", message, retryable: true }));
		}
	}

	#scheduleReconnect(): void {
		if (this.#reconnectTimer !== null || this.#closedByUs || !this.#authenticatedEver) return;
		/*
		 * A socket that worked for a while and then dropped starts the clock again, so a
		 * tab that loses its link now and then keeps reconnecting in a second rather than
		 * creeping towards half a minute. A socket that authenticated and died at once
		 * keeps backing off, so a server that accepts and drops in a loop is still slowed
		 * down and still reported.
		 */
		if (this.#authenticatedAt !== 0 && Date.now() - this.#authenticatedAt >= STABLE_CONNECTION_MS)
			this.#reconnectAttempt = 0;
		const { base, delay } = this.#backoffDelay(this.#reconnectAttempt);
		this.#reconnectAttempt += 1;
		if (base === MAX_RECONNECT_DELAY_MS && !this.#reconnectFailureReported) {
			this.#reconnectFailureReported = true;
			this.#handlers.onConnectionFailure({
				kind: "network",
				message: socketFailureMessage(this.#url),
			});
		}
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			this.#open();
		}, delay);
	}

	/**
	 * Whether this socket has delivered a frame after the given time.
	 *
	 * A caller that has waited too long for one reply uses this to tell a dead socket
	 * from a slow one. A socket still delivering other frames is alive, so it is worth
	 * keeping even when the reply the caller wanted has not come yet. The comparison is
	 * strict, because the frame that started the caller off carries the same time.
	 */
	receivedSince(timestamp: number): boolean {
		return this.#lastFrameAt > timestamp;
	}

	/**
	 * Drop this socket and open another one.
	 *
	 * A server can accept the upgrade, authenticate, and then stop answering. The socket
	 * stays open, so nothing here can tell that it is useless. This is the caller's way
	 * of saying it has waited long enough: the old socket goes, requests waiting on it
	 * are rejected, and the ordinary retry builds a replacement.
	 */
	restart(): void {
		if (this.#closedByUs || !this.#authenticatedEver) return;
		// The socket is already gone and a retry is on its way. Saying "closed" a second
		// time would only make the store throw away what the retry is about to rebuild.
		if (this.#socket === null && this.#reconnectTimer !== null) return;
		this.#authenticatedAt = 0;
		this.#clearConnectTimer();
		this.#clearAuthenticationTimer();
		this.#clearProbe();
		this.#clearConnectionState();
		const socket = this.#socket;
		this.#socket = null;
		this.#rejectPending("connection closed");
		try {
			socket?.close();
		} catch {
			// A socket that cannot be closed has no further cleanup.
		}
		this.#handlers.onStatusChange("closed");
		this.#scheduleReconnect();
	}

	close(): void {
		this.#closedByUs = true;
		this.#removeWakeListeners?.();
		this.#removeWakeListeners = null;
		this.#clearConnectTimer();
		this.#clearAuthenticationTimer();
		this.#clearProbe();
		this.#clearConnectionState();
		if (this.#reconnectTimer !== null) clearTimeout(this.#reconnectTimer);
		this.#reconnectTimer = null;
		this.#rejectPending("connection closed");
		const socket = this.#socket;
		this.#socket = null;
		try {
			socket?.close();
		} catch {
			// Nothing to do for an already-closed socket.
		}
		this.#handlers.onStatusChange("closed");
	}

	uploadFile(sessionId: string, name: string, file: Blob, overwrite = false): Promise<FileEntry> {
		return this.#upload(`sessions/${encodeURIComponent(sessionId)}`, name, file, overwrite);
	}

	uploadProjectFile(
		projectId: string,
		name: string,
		file: Blob,
		overwrite = false,
	): Promise<FileEntry> {
		return this.#upload(`projects/${encodeURIComponent(projectId)}`, name, file, overwrite);
	}

	async #upload(owner: string, name: string, file: Blob, overwrite: boolean): Promise<FileEntry> {
		const socket = this.#socket;
		if (!socket || socket.readyState !== WebSocket.OPEN || !this.#authenticatedThisSocket) {
			throw new CommandError({ code: "internal", message: "not connected", retryable: true });
		}

		const url = new URL(this.#url);
		url.protocol = url.protocol === "wss:" ? "https:" : "http:";
		url.pathname = `/api/${owner}/files`;
		url.search = "";
		url.searchParams.set("name", name);
		if (overwrite) url.searchParams.set("overwrite", "1");

		const response = await fetch(url, {
			method: "POST",
			headers: {
				authorization: `Bearer ${this.#credential}`,
				"content-type": file.type || "application/octet-stream",
			},
			body: file,
		});
		let payload: unknown;
		try {
			payload = await response.json();
		} catch {
			payload = undefined;
		}

		if (!response.ok) {
			const errorPayload =
				typeof payload === "object" && payload !== null && "error" in payload
					? ProtocolErrorSchema.safeParse(payload.error)
					: undefined;
			if (errorPayload?.success) throw new CommandError(errorPayload.data);
			throw new CommandError({
				code: "internal",
				message: `upload failed with HTTP ${response.status}`,
				retryable: false,
			});
		}

		const result = FileEntrySchema.safeParse(payload);
		if (!result.success) {
			throw new CommandError({
				code: "internal",
				message: "upload response was invalid",
				retryable: false,
			});
		}
		return result.data;
	}

	previewWorkflowRecovery(sessionId: string, runId: string): Promise<WorkflowRecoveryPreview> {
		return this.send({ command: "previewWorkflowRecovery", sessionId, runId });
	}

	resumeWorkflow(sessionId: string, runId: string, mode: "continue" | "discard"): Promise<unknown> {
		return this.send({ command: "resumeWorkflow", sessionId, runId, mode });
	}

	get pcBridge(): PcBridge | undefined {
		return typeof window === "undefined" ? undefined : window.__micaPc;
	}

	async localPcState(): Promise<LocalPcState | null> {
		const bridge = this.pcBridge;
		return bridge ? LocalPcStateSchema.parse(await bridge.state()) : null;
	}

	async #registerPc(socket: WebSocket | null, state?: LocalPcState): Promise<void> {
		const local = state ?? (await this.localPcState());
		if (!local) return;
		this.#handlers.onPcLocalState?.(local);
		if (socket && socket === this.#socket) {
			await this.send({ command: "registerPcHost", ...local });
			// A server from before it refuses this, and never asks for a copy.
			await this.send({ command: "registerPcCopy" }).catch(() => undefined);
		}
	}

	async setPcSettings(settings: PcHostSettings): Promise<LocalPcState | null> {
		const bridge = this.pcBridge;
		if (!bridge) return null;
		const socket = this.#socket;
		const state = await bridge.setSettings(settings).then(
			(value) => LocalPcStateSchema.parse(value),
			async (error: unknown) => {
				// Turning access off applies on the PC even when saving it fails; show what holds now.
				await this.#registerPc(socket).catch(() => undefined);
				throw error;
			},
		);
		await this.#registerPc(socket, state);
		return state;
	}

	async pickPcFolder(): Promise<string | null> {
		return WindowsPathSchema.safeParse(await this.pcBridge?.pickFolder()).data ?? null;
	}

	async endPcGrant(ref: PcGrantRef): Promise<void> {
		const bridge = this.pcBridge;
		if (!bridge) return;
		const socket = this.#socket;
		await bridge.endGrant(ref);
		try {
			if (socket && socket === this.#socket) await this.send({ command: "endPcGrant", ...ref });
		} finally {
			await this.#registerPc(socket);
		}
	}

	async #handlePcFrame(socket: WebSocket, frame: PcFrame): Promise<void> {
		const bridge = this.pcBridge;
		if (!bridge) return;
		const reply = (command: ClientCommand) =>
			this.#socket === socket ? this.send(command) : Promise.resolve();
		switch (frame.kind) {
			case "pc-grant-request": {
				const { kind: _, ...request } = frame;
				const ref = { sessionId: frame.sessionId, grantId: frame.grantId };
				const allowed =
					(await bridge
						.requestGrant({ ...request, server: new URL(this.#url).host })
						.catch(() => false)) === true;
				if (this.#socket === socket) await reply({ command: "resolvePcGrant", ...ref, allowed });
				else if (allowed) await bridge.endGrant(ref);
				await this.#registerPc(socket);
				return;
			}
			case "pc-grant-revoke":
				await bridge.endGrant({ sessionId: frame.sessionId, grantId: frame.grantId });
				await this.#registerPc(socket);
				return;
			case "pc-run-cancel":
				await bridge.cancel(frame.requestId);
				return;
			case "pc-run-request": {
				const { sessionId, grantId, requestId, operation } = frame;
				let seq = 0;
				let running = true;
				// Its result cannot reach the server any more, so nobody there could see or stop it.
				const abandon = () => void bridge.cancel(requestId).catch(() => undefined);
				socket.addEventListener("close", abandon);
				if (operation.op === "copy-open") {
					const { copyId } = operation;
					// Between its chunks nothing runs that the lines above would stop.
					const drop = () => void bridge.cancel(copyId).catch(() => undefined);
					socket.addEventListener("close", drop, { once: true });
				}
				if (operation.op.startsWith("copy-")) this.#copiedAt = Date.now();
				this.#pcRuns++;
				const result = PcRunResultSchema.safeParse(
					await bridge
						.run(
							{ sessionId, grantId, requestId, operation, server: new URL(this.#url).host },
							(chunk) => {
								if (!running) return;
								const output = PcRunOutputSchema.safeParse({
									command: "pcRunOutput",
									requestId,
									seq,
									chunk,
								});
								if (!output.success) return;
								seq++;
								void reply(output.data).catch(() => undefined);
							},
						)
						.catch(() => undefined),
				).data;
				running = false;
				socket.removeEventListener("close", abandon);
				await reply({
					command: "resolvePcRun",
					requestId,
					result:
						result && (result.status !== "ok" || result.op === operation.op)
							? result
							: { status: "failed" },
				}).finally(() => {
					if (this.#socket === socket) this.#pcRuns--;
				});
			}
		}
	}

	send<T = unknown>(payload: ClientCommand): Promise<T> {
		const socket = this.#socket;
		if (!socket || socket.readyState !== WebSocket.OPEN || !this.#authenticatedThisSocket) {
			return Promise.reject(
				new CommandError({ code: "internal", message: "not connected", retryable: true }),
			);
		}

		const command =
			payload.command === "subscribe"
				? {
						...payload,
						...(this.#sessionCursors.get(payload.sessionId)
							? {
									revision: this.#sessionCursors.get(payload.sessionId)?.revision,
									afterSequence: this.#sessionCursors.get(payload.sessionId)?.sequence,
								}
							: {}),
					}
				: payload;
		const id = `req-${++this.#nextId}`;
		return new Promise<T>((resolve, reject) => {
			const pending: Pending = {
				resolve: (data) => resolve(data as T),
				reject,
				stallTimer: setTimeout(() => this.#onRequestStalled(id), REQUEST_STALL_MS),
				framesAtSend: this.#framesReceived,
			};
			this.#pending.set(id, pending);
			try {
				socket.send(JSON.stringify({ id, payload: command }));
			} catch {
				this.#take(id);
				pending.reject(
					new CommandError({ code: "internal", message: "connection failed", retryable: true }),
				);
			}
		});
	}

	/** Remove a request from the pending set, and stop its stall timer. */
	#take(id: string): Pending | undefined {
		const pending = this.#pending.get(id);
		if (!pending) return undefined;
		this.#pending.delete(id);
		if (pending.stallTimer !== null) clearTimeout(pending.stallTimer);
		return pending;
	}
}

/**
 * Pair a new device using a one-use server code. This socket is intentionally
 * separate from MicaClient: successful pairing returns a credential and the
 * server closes the temporary socket immediately.
 */
export function pairDevice(
	serverUrl: string,
	code: string,
	deviceName: string,
	signal?: AbortSignal,
): Promise<{ device: DeviceIdentity; credential: string }> {
	return new Promise((resolve, reject) => {
		const socketUrl = (() => {
			try {
				return socketUrlForServer(serverUrl);
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
				return null;
			}
		})();
		if (!socketUrl) return;

		let socket: WebSocket | null = null;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let settled = false;
		let helloReceived = false;

		const networkError = (): Error => new SocketFailure(socketUrl);
		const clearTimer = (): void => {
			if (timer !== null) clearTimeout(timer);
			timer = null;
		};
		const cleanup = (): void => {
			clearTimer();
			signal?.removeEventListener("abort", onAbort);
			const current = socket;
			socket = null;
			try {
				current?.close();
			} catch {
				// No further cleanup is possible.
			}
		};
		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const succeed = (result: { device: DeviceIdentity; credential: string }): void => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const onAbort = (): void => fail(new Error("pairing aborted"));

		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		try {
			socket = new WebSocket(socketUrl);
		} catch {
			fail(networkError());
			return;
		}

		socket.addEventListener("open", () => {
			if (settled || !socket) return;
			timer = setTimeout(
				() => fail(new Error("pairing timed out after 10 seconds")),
				AUTHENTICATION_TIMEOUT_MS,
			);
		});
		socket.addEventListener("error", () => fail(networkError()));
		socket.addEventListener("close", () => {
			if (!settled) fail(networkError());
		});
		socket.addEventListener("message", (event) => {
			if (settled) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(String(event.data));
			} catch {
				fail(new Error("invalid server frame during pairing"));
				return;
			}
			const frame = ServerFrameSchema.safeParse(parsed);
			if (!frame.success) {
				fail(new Error("invalid server frame during pairing"));
				return;
			}
			if (!helloReceived) {
				if (frame.data.kind !== "hello") {
					fail(new Error("expected hello as the first server frame during pairing"));
					return;
				}
				helloReceived = true;
				if (frame.data.protocolVersion !== PROTOCOL_VERSION) {
					fail(
						new Error(
							`protocol version mismatch during pairing: server=${frame.data.protocolVersion}, client=${PROTOCOL_VERSION}`,
						),
					);
					return;
				}
				try {
					socket?.send(JSON.stringify({ kind: "pair", code, deviceName }));
				} catch {
					fail(networkError());
				}
				return;
			}
			if (frame.data.kind === "auth-error") {
				fail(new Error(`pairing failed (${frame.data.code}): ${frame.data.message}`));
				return;
			}
			if (frame.data.kind === "paired") {
				succeed({ device: frame.data.device, credential: frame.data.credential });
				return;
			}
			fail(new Error("unexpected server frame during pairing"));
		});
	});
}

export function defaultSocketUrl(): string {
	if (typeof window === "undefined") return "ws://127.0.0.1:30141/ws";
	const scheme = window.location.protocol === "https:" ? "wss:" : "ws:";
	return `${scheme}//${window.location.host}/ws`;
}
