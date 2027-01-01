import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceAuthStore } from "./auth/device-store.ts";
import { ServiceManager } from "./services/manager.ts";
import { PreviewTunnel, type TunnelSocketData } from "./tunnel.ts";

const READY = '{"kind":"ready"}';
type FixtureOptions = {
	authTimeoutMs?: number;
	targetTimeoutMs?: number;
	greeting?: Buffer;
	managed?: boolean;
	host?: "127.0.0.1" | "::1";
	serviceHost?: ConstructorParameters<typeof PreviewTunnel>[3];
};
type ConnectOptions = { authenticate?: boolean; credential?: string };

async function fixture(options: FixtureOptions = {}) {
	const dir = mkdtempSync(join(tmpdir(), "mica-tunnel-"));
	const auth = new DeviceAuthStore(join(dir, "auth.sqlite"));
	const paired = auth.pair({ code: auth.createPairingCode().code, deviceName: "test" });
	if (!paired.ok) throw new Error("pair failed");
	let connections = 0;
	const sockets = new Set<Socket>();
	let received = Buffer.alloc(0);
	const target = createServer((socket) => {
		connections++;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => {});
		socket.on("data", (data) => {
			received = Buffer.concat([received, Buffer.from(data)]);
		});
		if (options.greeting) socket.write(options.greeting);
	});
	await new Promise<void>((resolve) => target.listen(0, options.host ?? "127.0.0.1", resolve));
	const address = target.address();
	if (!address || typeof address === "string") throw new Error("missing target port");
	const tunnel = new PreviewTunnel(
		auth,
		new Set(["http://allowed.test"]),
		{
			targetPort: address.port,
			authTimeoutMs: options.authTimeoutMs,
			targetTimeoutMs: options.targetTimeoutMs,
		},
		options.serviceHost ??
			(options.managed
				? (id, port) =>
						options.managed && id === "managed-service" && port === address.port
							? (options.host ?? "127.0.0.1")
							: undefined
				: undefined),
	);
	const server = Bun.serve<TunnelSocketData>({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request, server) =>
			tunnel.upgrade(request, (data) => server.upgrade(request, { data })),
		websocket: {
			open: (ws) => tunnel.open(ws, ws.data.tunnel),
			message: (ws, bytes) => tunnel.message(ws.data.tunnel, bytes),
			close: (ws) => tunnel.finish(ws.data.tunnel),
		},
	});
	const clients: WebSocket[] = [];
	return {
		auth,
		paired,
		tunnel,
		target,
		sockets,
		get connections() {
			return connections;
		},
		get received() {
			return received;
		},
		url: `http://127.0.0.1:${server.port}/ws/tunnel`,
		async connect(options: ConnectOptions = {}) {
			const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/tunnel`);
			clients.push(ws);
			ws.binaryType = "arraybuffer";
			let bytes = Buffer.alloc(0);
			let maxFrame = 0;
			const text: string[] = [];
			let closeCode: number | undefined;
			let resolveClosed!: (code: number) => void;
			const closed = new Promise<number>((resolve) => {
				resolveClosed = resolve;
			});
			let resolveReady!: () => void;
			let rejectReady!: (error: Error) => void;
			const ready = new Promise<void>((resolve, reject) => {
				resolveReady = resolve;
				rejectReady = reject;
			});
			// A caller that intentionally tests a rejected handshake still needs a handler.
			void ready.catch(() => undefined);
			ws.onmessage = (event) => {
				if (typeof event.data === "string") {
					text.push(event.data);
					if (event.data === READY) resolveReady();
					return;
				}
				const chunk = Buffer.from(event.data);
				maxFrame = Math.max(maxFrame, chunk.length);
				bytes = Buffer.concat([bytes, chunk]);
			};
			ws.onclose = (event) => {
				closeCode = event.code;
				resolveClosed(event.code);
				rejectReady(new Error(`closed ${event.code}`));
			};
			await new Promise<void>((resolve, reject) => {
				ws.onopen = () => resolve();
				ws.onerror = () => reject(new Error("upgrade failed"));
			});
			const client = {
				ws,
				ready,
				closed,
				get closeCode() {
					return closeCode;
				},
				text,
				get maxFrame() {
					return maxFrame;
				},
				get bytes() {
					return bytes;
				},
				async authenticate(credential = paired.credential) {
					ws.send(JSON.stringify({ kind: "authenticate", credential }));
					await ready;
				},
			};
			if (options.authenticate !== false) await client.authenticate(options.credential);
			return client;
		},
		async close() {
			tunnel.stop();
			for (const ws of clients) ws.close();
			void server.stop(true);
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => target.close(() => resolve()));
			auth.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

async function until(check: () => boolean) {
	const deadline = Date.now() + 2000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await Bun.sleep(5);
	}
}

const upgradeHeaders = {
	Upgrade: "websocket",
	Connection: "Upgrade",
	"Sec-WebSocket-Version": "13",
	"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
};

test("tunnel forwards exact HTTP bytes, EOF and client disconnect", async () => {
	const f = await fixture();
	try {
		const client = await f.connect();
		const request = Buffer.from(
			"GET /hello HTTP/1.1\r\nHost: localhost:3000\r\nConnection: close\r\n\r\n",
		);
		client.ws.send(request);
		await until(() => f.received.length === request.length);
		expect(f.received).toEqual(request);
		const response = Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello");
		for (const socket of f.sockets) socket.end(response);
		await until(() => client.ws.readyState === WebSocket.CLOSED);
		expect(client.bytes).toEqual(response);
		const second = await f.connect();
		await until(() => f.sockets.size === 1);
		second.ws.close();
		await until(() => f.sockets.size === 0);
	} finally {
		await f.close();
	}
});

test("inner WebSocket upgrade and binary frames remain raw bytes", async () => {
	const f = await fixture();
	try {
		const client = await f.connect();
		const request = Buffer.from(
			"GET /hmr HTTP/1.1\r\nHost: localhost:3000\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
		);
		client.ws.send(request.subarray(0, 25));
		client.ws.send(request.subarray(25));
		await until(() => f.received.length === request.length);
		expect(f.received).toEqual(request);
		const response = Buffer.from(
			"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n",
		);
		for (const socket of f.sockets) socket.write(response);
		await until(() => client.bytes.length === response.length);
		// Valid masked inner binary frame, payload 00 ff 80. Outer WS is binary too.
		const frame = Buffer.from([0x82, 0x83, 1, 2, 3, 4, 1, 0xfd, 0x83]);
		client.ws.send(frame);
		await until(() => f.received.length === request.length + frame.length);
		expect(f.received.subarray(request.length)).toEqual(frame);
		const reply = Buffer.from([0x82, 3, 0, 0xff, 0x80]);
		for (const socket of f.sockets) socket.write(reply);
		await until(() => client.bytes.length === response.length + reply.length);
		expect(client.bytes).toEqual(Buffer.concat([response, reply]));
	} finally {
		await f.close();
	}
});

test("upgrade needs no header but keeps origin, query, subprotocol and method guards", async () => {
	const f = await fixture();
	const warnings = spyOn(console, "warn").mockImplementation(() => {});
	try {
		const client = await f.connect({ authenticate: false });
		expect(f.connections).toBe(0);
		client.ws.close(1000);
		expect(await client.closed).toBe(1000);
		for (const [path, headers, status] of [
			["?target=example.com:80", {}, 400],
			["", { Origin: "http://evil.test" }, 403],
			["", { "Sec-WebSocket-Protocol": "ignored" }, 400],
		] as const) {
			const response = await fetch(f.url + path, { headers: { ...upgradeHeaders, ...headers } });
			expect(response.status).toBe(status);
		}
		const method = await fetch(f.url, { method: "POST", headers: upgradeHeaders });
		expect(method.status).toBe(400);
		expect(f.connections).toBe(0);
		expect(warnings.mock.calls).toEqual([["[preview-tunnel] rejected: origin not allowed"]]);
	} finally {
		warnings.mockRestore();
		await f.close();
	}
});

test("first message must be bounded authenticate JSON and idle peers time out", async () => {
	const f = await fixture({ authTimeoutMs: 20 });
	try {
		for (const payload of [
			"not json",
			JSON.stringify({ kind: "authenticate", credential: "invalid" }),
			JSON.stringify({ kind: "other", credential: f.paired.credential }),
			"x".repeat(8 * 1024 + 1),
			Buffer.from(JSON.stringify({ kind: "authenticate", credential: f.paired.credential })),
		] as const) {
			const client = await f.connect({ authenticate: false });
			client.ws.send(payload);
			expect(await client.closed).toBe(1008);
		}
		const idle = await f.connect({ authenticate: false });
		expect(await idle.closed).toBe(1008);
		expect(f.connections).toBe(0);
	} finally {
		await f.close();
	}
});

test("data during target connection is a policy violation", async () => {
	const f = await fixture();
	try {
		const client = await f.connect({ authenticate: false });
		client.ws.send(JSON.stringify({ kind: "authenticate", credential: f.paired.credential }));
		client.ws.send(Buffer.from([1, 2, 3]));
		expect(await client.closed).toBe(1008);
		expect(f.received).toEqual(Buffer.alloc(0));
	} finally {
		await f.close();
	}
});

test("ready is sent before target bytes", async () => {
	const greeting = Buffer.from("target-first");
	const f = await fixture({ greeting });
	try {
		const client = await f.connect();
		await until(() => client.bytes.length === greeting.length);
		expect(client.text).toEqual([READY]);
		expect(client.bytes).toEqual(greeting);
	} finally {
		await f.close();
	}
});

test.each(["revoked", "limited to its machine"])(
	"a device that is %s loses its tunnel and gets no new one",
	async (change) => {
		const f = await fixture();
		try {
			const open = await f.connect();
			if (change === "revoked") f.auth.revokeDevice(f.paired.device.id);
			else f.auth.limitToPc(f.paired.device.id);
			open.ws.send(Buffer.from("late"));
			expect(await open.closed).toBe(1008);
			const again = await f.connect({ authenticate: false });
			again.ws.send(JSON.stringify({ kind: "authenticate", credential: f.paired.credential }));
			expect(await again.closed).toBe(1008);
			expect(f.connections).toBe(1);
			expect(f.received).toEqual(Buffer.alloc(0));
		} finally {
			await f.close();
		}
	},
);

test("revocation, stop, text and oversized binary close both ends", async () => {
	const f = await fixture();
	try {
		for (const bytes of ["not binary", Buffer.alloc(1024 * 1024 + 1)]) {
			const client = await f.connect();
			client.ws.send(bytes);
			await until(() => client.ws.readyState === WebSocket.CLOSED && f.sockets.size === 0);
		}
		const revoked = await f.connect();
		await until(() => f.sockets.size === 1);
		f.auth.revokeDevice(f.paired.device.id);
		f.tunnel.sweepRevoked();
		await until(() => revoked.ws.readyState === WebSocket.CLOSED && f.sockets.size === 0);
	} finally {
		await f.close();
	}
	const g = await fixture();
	try {
		const client = await g.connect();
		await until(() => g.sockets.size === 1);
		g.tunnel.stop();
		await until(() => client.ws.readyState === WebSocket.CLOSED && g.sockets.size === 0);
		// Not 404, which the desktop app reads as a server from before this route.
		expect((await fetch(g.url, { headers: upgradeHeaders })).status).toBe(503);
	} finally {
		await g.close();
	}
});

test("connection cap rejects before connecting and stop closes all targets", async () => {
	const f = await fixture();
	try {
		const clients: Awaited<ReturnType<typeof f.connect>>[] = [];
		for (let i = 0; i < 32; i++) clients.push(await f.connect());
		await until(() => f.sockets.size === 32);
		const response = await fetch(f.url, { headers: upgradeHeaders });
		expect(response.status).toBe(429);
		expect(f.connections).toBe(32);
		f.tunnel.stop();
		await until(
			() => f.sockets.size === 0 && clients.every(({ ws }) => ws.readyState === WebSocket.CLOSED),
		);
	} finally {
		await f.close();
	}
});

test("connections that have not authenticated take no capacity", async () => {
	const f = await fixture();
	try {
		for (let i = 0; i < 33; i++) await f.connect({ authenticate: false });
		await (await f.connect()).ready;
	} finally {
		await f.close();
	}
});

test("outbound backpressure closes rather than dropping stream bytes", async () => {
	const f = await fixture();
	try {
		let data: TunnelSocketData | undefined;
		await f.tunnel.upgrade(new Request(f.url, { headers: upgradeHeaders }), (value) => {
			data = value;
			return true;
		});
		if (!data) throw new Error("upgrade rejected");
		let code: number | undefined;
		let sends = 0;
		let ready = false;
		f.tunnel.open(
			{
				getBufferedAmount: () => 1024 * 1024,
				send: () => {
					ready = true;
					return 1;
				},
				sendBinary: () => {
					sends++;
					return 0;
				},
				close: (value) => {
					code = value;
				},
				terminate: () => {},
			},
			data.tunnel,
		);
		f.tunnel.message(
			data.tunnel,
			JSON.stringify({ kind: "authenticate", credential: f.paired.credential }),
		);
		await until(() => ready && f.sockets.size === 1);
		for (const socket of f.sockets) socket.write(Buffer.from([1, 2, 3]));
		await until(() => code !== undefined && f.sockets.size === 0);
		expect(code).toBe(1013);
		expect(sends).toBe(0);
	} finally {
		await f.close();
	}
});

test("probe opens target without bytes; responses use at most 64 KiB messages", async () => {
	const f = await fixture();
	try {
		const probe = await f.connect();
		expect(f.connections).toBe(1);
		probe.ws.close();
		await until(() => f.sockets.size === 0);
		expect(f.received.length).toBe(0);
		const client = await f.connect();
		const payload = Buffer.alloc(256 * 1024, 0xff);
		for (const socket of f.sockets) socket.write(payload);
		await until(() => client.bytes.length === payload.length);
		expect(client.bytes).toEqual(payload);
		expect(client.maxFrame).toBeLessThanOrEqual(64 * 1024);
	} finally {
		await f.close();
	}
});

test("target refusal closes the established tunnel with 1011", async () => {
	const f = await fixture();
	try {
		await new Promise<void>((resolve) => f.target.close(() => resolve()));
		const client = await f.connect({ authenticate: false });
		client.ws.send(JSON.stringify({ kind: "authenticate", credential: f.paired.credential }));
		expect(await client.closed).toBe(1011);
	} finally {
		await f.close();
	}
});

test.each(["127.0.0.1", "::1"] as const)(
	"managed forwarding on %s rejects unregistered destinations and closes when ownership ends",
	async (host) => {
		const options: FixtureOptions = { managed: true, host };
		const f = await fixture(options);
		try {
			const address = f.target.address();
			if (!address || typeof address === "string") throw new Error("missing target");
			for (const selection of [
				{},
				{ serviceId: "other", port: address.port },
				{ serviceId: "managed-service", port: 1 },
			]) {
				const rejected = await f.connect({ authenticate: false });
				rejected.ws.send(
					JSON.stringify({ kind: "authenticate", credential: f.paired.credential, ...selection }),
				);
				expect(await rejected.closed).toBe(1008);
			}
			expect(f.connections).toBe(0);
			const client = await f.connect({ authenticate: false });
			client.ws.send(
				JSON.stringify({
					kind: "authenticate",
					credential: f.paired.credential,
					serviceId: "managed-service",
					port: address.port,
				}),
			);
			await client.ready;
			expect(f.connections).toBe(1);
			options.managed = false;
			f.tunnel.sweepRevoked();
			expect(await client.closed).toBe(1008);
		} finally {
			await f.close();
		}
	},
);

test("a real managed service is discovered, forwarded, and revoked on stop", async () => {
	const services = new ServiceManager({ portSweepMs: 25, stopGraceMs: 100 });
	const f = await fixture({
		serviceHost: (id, port, refresh) => services.serviceHost(id, port, refresh),
	});
	try {
		const code = "require('node:net').createServer(s=>s.on('data',b=>s.write(b))).listen(0,'::1')";
		const service = await services.start({
			sessionId: "session",
			boundCwd: tmpdir(),
			cwd: tmpdir(),
			name: "echo",
			command: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(code)}`,
		});
		await until(() => (services.get(service.id)?.ports.length ?? 0) > 0);
		const port = services.get(service.id)?.ports[0];
		const client = await f.connect({ authenticate: false });
		client.ws.send(
			JSON.stringify({
				kind: "authenticate",
				credential: f.paired.credential,
				serviceId: service.id,
				port,
			}),
		);
		await client.ready;
		client.ws.send(Buffer.from("managed echo"));
		await until(() => client.bytes.toString() === "managed echo");
		expect(f.connections).toBe(0);
		await services.stop(service.id);
		f.tunnel.sweepRevoked();
		await client.closed;
		expect(services.serviceHost(service.id, port ?? 0, true)).toBeUndefined();
		const rejected = await f.connect({ authenticate: false });
		rejected.ws.send(
			JSON.stringify({
				kind: "authenticate",
				credential: f.paired.credential,
				serviceId: service.id,
				port,
			}),
		);
		expect(await rejected.closed).toBe(1008);
	} finally {
		await f.close();
		await services.stopAll();
	}
});
