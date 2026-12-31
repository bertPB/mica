import { createConnection, type Socket } from "node:net";
import { ClientAuthenticateFrameSchema } from "@mica/protocol";
import type { ServerWebSocket } from "bun";
import { z } from "zod";
import type { DeviceAuthStore } from "./auth/device-store.ts";
import { checkOrigin } from "./origin-guard.ts";

const BUFFER_LIMIT = 1024 * 1024;
const CONNECTION_LIMIT = 32;
const AUTH_TIMEOUT_MS = 10_000;
const TARGET_TIMEOUT_MS = 5_000;
/** What anyone may send before authenticating. A larger frame is refused unread. */
export const AUTH_FRAME_LIMIT = 8 * 1024;
const OUTGOING_FRAME_LIMIT = 64 * 1024;
type Peer = Pick<
	ServerWebSocket,
	"send" | "sendBinary" | "getBufferedAmount" | "close" | "terminate"
>;
type TunnelState = "awaiting-auth" | "connecting" | "ready";
const TunnelAuthenticateSchema = ClientAuthenticateFrameSchema.extend({
	serviceId: z.string().min(1).max(200).optional(),
	port: z.number().int().min(1).max(65535).optional(),
});

type Connection = {
	state: TunnelState;
	credential?: string;
	serviceId?: string;
	port?: number;
	host?: "127.0.0.1" | "::1";
	closed: boolean;
	peer?: Peer;
	tcp?: Socket;
	timer?: ReturnType<typeof setTimeout>;
	closeTimer?: ReturnType<typeof setTimeout>;
};
export type TunnelSocketData = { tunnel: Connection };

/** Authenticated forwarding only to listening ports owned by registered services. */
export class PreviewTunnel {
	private readonly connections = new Set<Connection>();
	private stopped = false;
	private readonly enabled = process.env.MICA_TUNNEL_SPIKE === "1";

	constructor(
		private readonly auth: DeviceAuthStore,
		private readonly allowedOrigins: ReadonlySet<string>,
		/** Internal isolated-test seam only, never sourced from HTTP or environment. */
		private readonly testOptions?: {
			targetPort: number;
			authTimeoutMs?: number;
			targetTimeoutMs?: number;
		},
		private readonly serviceHost?: (
			serviceId: string,
			port: number,
			refresh?: boolean,
		) => "127.0.0.1" | "::1" | undefined,
	) {}

	async upgrade(
		request: Request,
		upgrade: (data: TunnelSocketData) => boolean,
	): Promise<Response | undefined> {
		if (!this.enabled || this.stopped) return new Response("not found", { status: 404 });
		if (!checkOrigin(request.headers, { allowed: this.allowedOrigins }).ok) {
			console.warn("[preview-tunnel] rejected: origin not allowed");
			return new Response("forbidden", { status: 403 });
		}
		// Credentials, targets and subprotocols are not part of this protocol.
		if (new URL(request.url).search || request.headers.has("sec-websocket-protocol"))
			return new Response("unexpected tunnel parameters", { status: 400 });
		if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket")
			return new Response("expected a websocket upgrade", { status: 400 });
		if (this.isFull()) return new Response("tunnel capacity reached", { status: 429 });
		const connection: Connection = { state: "awaiting-auth", closed: false };
		this.connections.add(connection);
		if (upgrade({ tunnel: connection })) return undefined;
		this.finish(connection);
		return new Response("expected a websocket upgrade", { status: 400 });
	}

	/** Only paired devices take up capacity, so nobody else can keep them out. */
	private isFull(): boolean {
		let count = 0;
		for (const { state } of this.connections) if (state !== "awaiting-auth") count++;
		return count >= CONNECTION_LIMIT;
	}

	open(peer: Peer, connection: Connection): void {
		connection.peer = peer;
		if (connection.closed || this.stopped) {
			peer.terminate();
			this.finish(connection);
			return;
		}
		connection.timer = setTimeout(() => {
			if (connection.state === "awaiting-auth") this.finish(connection, 1008);
		}, this.testOptions?.authTimeoutMs ?? AUTH_TIMEOUT_MS);
	}

	message(connection: Connection, bytes: string | Buffer): void {
		if (connection.closed) return;
		if (connection.state === "awaiting-auth") {
			if (typeof bytes !== "string" || Buffer.byteLength(bytes, "utf8") > AUTH_FRAME_LIMIT) {
				this.finish(connection, 1008);
				return;
			}
			let frame: unknown;
			try {
				frame = JSON.parse(bytes);
			} catch {
				this.finish(connection, 1008);
				return;
			}
			const parsed = TunnelAuthenticateSchema.safeParse(frame);
			if (!parsed.success || !this.auth.authenticate(parsed.data.credential, true)) {
				this.finish(connection, 1008);
				return;
			}
			if (this.isFull()) {
				this.finish(connection, 1013);
				return;
			}
			connection.credential = parsed.data.credential;
			connection.serviceId = parsed.data.serviceId;
			connection.port = parsed.data.port ?? this.testOptions?.targetPort;
			connection.host = this.targetHost(connection, true);
			if (!this.targetAllowed(connection)) {
				this.finish(connection, 1008);
				return;
			}
			connection.state = "connecting";
			clearTimeout(connection.timer);
			connection.timer = undefined;
			void this.connect(connection);
			return;
		}
		if (connection.state !== "ready") {
			this.finish(connection, 1008);
			return;
		}
		if (
			!connection.credential ||
			!this.auth.authenticate(connection.credential) ||
			!this.targetAllowed(connection)
		) {
			this.finish(connection, 1008);
			return;
		}
		if (typeof bytes === "string") {
			this.finish(connection, 1003);
			return;
		}
		const tcp = connection.tcp;
		// ponytail: close on 1 MiB overflow instead of scheduling queues; add flow control for sustained bulk transfers.
		if (!tcp || tcp.writableLength + bytes.length > BUFFER_LIMIT) {
			this.finish(connection, 1013);
			return;
		}
		tcp.write(bytes);
	}

	private targetAllowed(connection: Connection, refresh = false): boolean {
		return (
			connection.host !== undefined && connection.host === this.targetHost(connection, refresh)
		);
	}

	private targetHost(connection: Connection, refresh = false): "127.0.0.1" | "::1" | undefined {
		if (this.serviceHost) {
			return connection.serviceId && connection.port
				? this.serviceHost(connection.serviceId, connection.port, refresh)
				: undefined;
		}
		// Tests may supply a disposable target; production has no arbitrary-port fallback.
		return this.testOptions && connection.port === this.testOptions.targetPort
			? "127.0.0.1"
			: undefined;
	}

	private async connect(connection: Connection): Promise<void> {
		if (!connection.port || !this.targetAllowed(connection, true)) {
			this.finish(connection, 1008);
			return;
		}
		let tcp: Socket;
		try {
			tcp = createConnection({
				host: connection.host,
				port: connection.port,
			});
		} catch {
			this.finish(connection, 1011);
			return;
		}
		connection.tcp = tcp;
		// Hold unsolicited target bytes until the outer WebSocket is ready.
		tcp.pause();
		try {
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					cleanup();
					tcp.destroy();
					reject();
				}, this.testOptions?.targetTimeoutMs ?? TARGET_TIMEOUT_MS);
				connection.timer = timer;
				const cleanup = () => {
					clearTimeout(timer);
					if (connection.timer === timer) connection.timer = undefined;
					tcp.off("connect", onConnect);
					tcp.off("error", onError);
					tcp.off("close", onClose);
				};
				const onConnect = () => {
					cleanup();
					resolve();
				};
				const onError = () => {
					cleanup();
					reject();
				};
				const onClose = () => {
					cleanup();
					reject();
				};
				tcp.once("connect", onConnect);
				tcp.once("error", onError);
				tcp.once("close", onClose);
			});
		} catch {
			if (!connection.closed) this.finish(connection, 1011);
			return;
		}
		if (connection.closed || this.stopped) {
			this.finish(connection);
			return;
		}
		if (
			!connection.credential ||
			!this.auth.authenticate(connection.credential) ||
			!this.targetAllowed(connection, true)
		) {
			this.finish(connection, 1008);
			return;
		}
		const peer = connection.peer;
		if (!peer) {
			this.finish(connection, 1011);
			return;
		}
		tcp.on("error", () => this.finish(connection, 1011));
		tcp.once("close", () => this.finish(connection, connection.state === "ready" ? 1000 : 1011));
		tcp.once("end", () => this.finish(connection, 1000));
		tcp.on("data", (outgoing: Buffer) => {
			if (connection.closed || connection.state !== "ready") return;
			if (peer.getBufferedAmount() + outgoing.length > BUFFER_LIMIT) {
				this.finish(connection, 1013);
				return;
			}
			for (let offset = 0; offset < outgoing.length; offset += OUTGOING_FRAME_LIMIT) {
				if (peer.sendBinary(outgoing.subarray(offset, offset + OUTGOING_FRAME_LIMIT)) === 0) {
					this.finish(connection, 1013);
					return;
				}
			}
		});
		connection.state = "ready";
		if (peer.send(JSON.stringify({ kind: "ready" })) === 0) {
			this.finish(connection, 1013);
			return;
		}
		tcp.resume();
	}

	finish(connection: Connection, code?: number): void {
		if (code === undefined || !connection.peer) {
			clearTimeout(connection.closeTimer);
			this.connections.delete(connection);
		}
		if (connection.closed) return;
		connection.closed = true;
		clearTimeout(connection.timer);
		connection.tcp?.destroy();
		if (code !== undefined && connection.peer) {
			// Bound even a peer that never completes its closing handshake.
			connection.closeTimer = setTimeout(() => {
				connection.peer?.terminate();
				this.connections.delete(connection);
			}, 1_000);
			connection.closeTimer.unref();
			connection.peer.close(code);
		}
	}

	sweepRevoked(): void {
		for (const connection of this.connections) {
			if (connection.state === "awaiting-auth") continue;
			if (
				!connection.credential ||
				!this.auth.authenticate(connection.credential) ||
				!this.targetAllowed(connection)
			)
				this.finish(connection, 1008);
		}
	}

	stop(): void {
		this.stopped = true;
		for (const connection of this.connections) {
			connection.peer?.terminate();
			this.finish(connection);
		}
	}
}
