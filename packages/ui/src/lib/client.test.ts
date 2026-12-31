import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type PcOperation, PROTOCOL_VERSION } from "@mica/protocol";
import {
	type ClientHandlers,
	explainSocketFailure,
	MicaClient,
	pairDevice,
	SocketFailure,
} from "./client.ts";

class FakeSocket extends EventTarget {
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	static instances: FakeSocket[] = [];
	readonly url: string;
	readonly sent: string[] = [];
	readyState = 0;
	wasClosed = false;

	constructor(url: string) {
		super();
		this.url = url;
		FakeSocket.instances.push(this);
	}

	open(): void {
		this.readyState = FakeSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}

	message(frame: unknown): void {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}

	fail(): void {
		this.dispatchEvent(new Event("error"));
	}

	close(): void {
		if (this.wasClosed) return;
		this.wasClosed = true;
		this.readyState = FakeSocket.CLOSED;
		this.dispatchEvent(new Event("close"));
	}

	send(data: string): void {
		this.sent.push(data);
	}
}
/**
 * Only the reconnect backoff, out of every timer the client arms. The others — the
 * handshake bound, the connect bound, a request's stall timer, a probe — are not what
 * these tests count, and at 0.5 from the injected `random` the backoff is exact.
 */
function isReconnectDelay(delay: number | undefined): boolean {
	return delay !== undefined && [1_000, 2_000, 4_000, 8_000, 16_000, 30_000].includes(delay);
}

function socketAt(index: number): FakeSocket {
	const socket = FakeSocket.instances[index];
	if (!socket) throw new Error(`no fake socket at index ${index}`);
	return socket;
}

const device = { id: "device-1", name: "Browser", createdAt: 1 };
const hello = { kind: "hello", protocolVersion: PROTOCOL_VERSION };
const authenticated = { kind: "authenticated", device };

function handlers(overrides: Partial<ClientHandlers> = {}): ClientHandlers {
	return {
		onSessionEvent: () => undefined,
		onGlobalEvent: () => undefined,
		onTerminalEvent: () => undefined,
		onStatusChange: () => undefined,
		onConnectionFailure: () => undefined,
		...overrides,
	};
}

let originalWebSocket: typeof WebSocket;

beforeEach(() => {
	originalWebSocket = globalThis.WebSocket;
	FakeSocket.instances = [];
	(globalThis as { WebSocket: typeof WebSocket }).WebSocket =
		FakeSocket as unknown as typeof WebSocket;
});

afterEach(() => {
	(globalThis as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
});

function acknowledge(socket: FakeSocket, data: unknown = {}): void {
	socket.message({ kind: "result", id: JSON.parse(socket.sent.at(-1) ?? "{}").id, data });
}

test("stops what still runs on the PC when the connection it reports to is gone", async () => {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
	const settings = { allowed: true, home: "C:\\Home", roots: [] };
	const cancelled: string[] = [];
	const runs = new Map<string, (result: unknown) => void>();
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			__micaPc: {
				state: async () => ({ account: "pc\\owner", settings, grants: [] }),
				run: ({ requestId }: { requestId: string }) =>
					new Promise((resolve) => runs.set(requestId, resolve)),
				cancel: async (requestId: string) => void cancelled.push(requestId),
			},
		},
	});
	const client = new MicaClient(handlers(), {
		url: "wss://example.test/ws",
		credential: "pch_secret",
	});
	try {
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		const run = (operation: PcOperation) => {
			const requestId = crypto.randomUUID();
			socket.message({
				kind: "pc-run-request",
				sessionId: "s1",
				grantId: crypto.randomUUID(),
				requestId,
				operation,
			});
			return requestId;
		};
		const shell = { op: "shell", command: "npm test", cwd: "C:\\app", timeoutMs: 60_000 } as const;
		const copyId = crypto.randomUUID();
		const [done, running] = [run(shell), run(shell)];
		const opened = run({ op: "copy-open", copyId, path: "C:\\app\\a.exe", size: 1 });
		runs.get(done)?.({ status: "timeout" });
		runs.get(opened)?.({ status: "ok", op: "copy-open" });
		await Bun.sleep(0);
		socket.close();
		expect(cancelled).toEqual([running, copyId]);
	} finally {
		client.close();
		if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
		else Reflect.deleteProperty(globalThis, "window");
	}
});

test("registers the PC and streams numbered output before rejecting a malformed native result", async () => {
	const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
	const local = {
		account: "pc\\owner",
		settings: { allowed: true, home: "C:\\Home", roots: [] },
		grants: [],
	};
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			__micaPc: {
				state: async () => local,
				run: async (_: unknown, output: (text: string) => void) => {
					output("one");
					output("");
					output("two");
					return { status: "ok" };
				},
			},
		},
	});
	const client = new MicaClient(handlers(), {
		url: "wss://example.test/ws",
		credential: "pch_secret",
	});
	try {
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		await Bun.sleep(0);
		const commands = () => socket.sent.slice(1).map((text) => JSON.parse(text).payload);
		expect(commands()).toEqual([{ command: "registerPcHost", ...local }]);
		acknowledge(socket);
		const requestId = crypto.randomUUID();
		socket.message({
			kind: "pc-run-request",
			sessionId: "s1",
			grantId: crypto.randomUUID(),
			requestId,
			operation: {
				op: "shell",
				command: "Get-Location",
				cwd: local.settings.home,
				timeoutMs: 1000,
			},
		});
		await Bun.sleep(0);
		expect(commands().slice(1)).toEqual([
			{ command: "pcRunOutput", requestId, seq: 0, chunk: "one" },
			{ command: "pcRunOutput", requestId, seq: 1, chunk: "two" },
			{ command: "registerPcCopy" },
			{ command: "resolvePcRun", requestId, result: { status: "failed" } },
		]);
	} finally {
		client.close();
		if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
		else Reflect.deleteProperty(globalThis, "window");
	}
});

describe("MicaClient authentication transport", () => {
	test("requires hello, checks its version, and only opens after authentication", () => {
		const statuses: string[] = [];
		const client = new MicaClient(handlers({ onStatusChange: (status) => statuses.push(status) }), {
			url: "wss://example.test/ws",
			credential: "pch_secret",
		});
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		expect(socket.sent).toEqual([
			JSON.stringify({ kind: "authenticate", credential: "pch_secret" }),
		]);
		expect(statuses).not.toContain("open");
		socket.message(authenticated);
		expect(statuses).toContain("open");
		client.close();
	});

	test("uploads raw bytes to the authenticated server", async () => {
		let request: Request | undefined;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (input, init) => {
			request = new Request(input, init);
			return new Response(
				JSON.stringify({
					name: "hello.txt",
					path: "/work/hello.txt",
					kind: "file",
					size: 5,
					modifiedAt: 12,
				}),
				{ status: 201, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;

		const client = new MicaClient(handlers(), {
			url: "wss://example.test/ws",
			credential: "pch_secret",
		});
		try {
			client.connect();
			const socket = socketAt(0);
			socket.open();
			socket.message(hello);
			socket.message(authenticated);

			await expect(
				client.uploadFile("session-1", "hello.txt", new Blob(["hello"], { type: "text/plain" })),
			).resolves.toMatchObject({ path: "/work/hello.txt", size: 5 });
			if (!request) throw new Error("upload request was not captured");
			expect(request.url).toBe("https://example.test/api/sessions/session-1/files?name=hello.txt");
			expect(request.headers.get("authorization")).toBe("Bearer pch_secret");
			expect(request.headers.get("content-type")).toBe("text/plain;charset=utf-8");
			expect(await request.text()).toBe("hello");
		} finally {
			client.close();
			globalThis.fetch = originalFetch;
		}
	});

	test("maps an upload conflict to a confirmation error", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input, _init) =>
			new Response(
				JSON.stringify({
					error: {
						code: "confirmation_required",
						message: "file already exists: hello.txt",
						retryable: true,
					},
				}),
				{ status: 409, headers: { "content-type": "application/json" } },
			)) as typeof fetch;

		const client = new MicaClient(handlers(), {
			url: "wss://example.test/ws",
			credential: "pch_secret",
		});
		try {
			client.connect();
			const socket = socketAt(0);
			socket.open();
			socket.message(hello);
			socket.message(authenticated);
			await expect(
				client.uploadFile("session-1", "hello.txt", new Blob(["hello"])),
			).rejects.toMatchObject({
				protocolError: { code: "confirmation_required" },
			});
		} finally {
			client.close();
			globalThis.fetch = originalFetch;
		}
	});

	test("reports a non-hello frame and a version mismatch as protocol failures", () => {
		const failures: string[] = [];
		const first = new MicaClient(
			handlers({ onConnectionFailure: (failure) => failures.push(failure.message) }),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		first.connect();
		const firstSocket = socketAt(0);
		firstSocket.open();
		firstSocket.message(authenticated);
		expect(failures[0]).toContain("first server frame");

		const second = new MicaClient(
			handlers({ onConnectionFailure: (failure) => failures.push(failure.message) }),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		second.connect();
		const secondSocket = socketAt(1);
		secondSocket.open();
		secondSocket.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION + 1 });
		expect(failures[1]).toContain("protocol version mismatch");
	});

	test("reports authentication errors and handshake timeout", () => {
		const failures: Array<{ kind: string; message: string }> = [];
		const client = new MicaClient(
			handlers({ onConnectionFailure: (failure) => failures.push(failure) }),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message({ kind: "auth-error", code: "invalid_credential", message: "no such device" });
		expect(failures).toEqual([{ kind: "authentication", message: "no such device" }]);

		let timeoutCallback: (() => void) | undefined;
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (delay === 10_000) timeoutCallback = callback as () => void;
			return 1 as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const timedOut = new MicaClient(
				handlers({ onConnectionFailure: (failure) => failures.push(failure) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			timedOut.connect();
			socketAt(1).open();
			timeoutCallback?.();
			expect(failures.at(-1)).toEqual({
				kind: "authentication",
				message: "authentication timed out",
			});
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("reconnects one second after a previously authenticated socket closes", () => {
		const scheduled: Array<() => void> = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (delay === 1_000) scheduled.push(callback as () => void);
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(handlers(), {
				url: "wss://example.test/ws",
				credential: "secret",
				random: () => 0.5,
			});
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);
			first.close();
			expect(scheduled).toHaveLength(1);
			const reconnect = scheduled[0];
			if (!reconnect) throw new Error("no reconnect callback was scheduled");
			reconnect();
			expect(FakeSocket.instances).toHaveLength(2);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});
	test("keeps retrying after a transient reconnect failure", () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const failures: unknown[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (delay === 1_000 || delay === 2_000) {
				scheduled.push({ callback: callback as () => void, delay });
			}
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onConnectionFailure: (failure) => failures.push(failure) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);
			first.close();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000]);

			scheduled[0]?.callback();
			socketAt(1).fail();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000, 2_000]);
			expect(failures).toEqual([]);

			scheduled[1]?.callback();
			expect(FakeSocket.instances).toHaveLength(3);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("reports a persistent endpoint failure while continuing retries", () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const failures: unknown[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (isReconnectDelay(delay)) {
				scheduled.push({ callback: callback as () => void, delay: delay ?? 0 });
			}
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onConnectionFailure: (failure) => failures.push(failure) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);
			first.close();

			for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
				const reconnect = scheduled.at(-1);
				if (!reconnect) throw new Error("no reconnect callback was scheduled");
				expect(reconnect.delay).toBe(delay);
				reconnect.callback();
				socketAt(FakeSocket.instances.length - 1).fail();
			}
			expect(scheduled.map(({ delay }) => delay)).toEqual([
				1_000, 2_000, 4_000, 8_000, 16_000, 30_000,
			]);
			expect(failures).toHaveLength(1);
			expect(failures[0]).toMatchObject({ kind: "network" });

			const finalReconnect = scheduled.at(-1);
			if (!finalReconnect) throw new Error("no final reconnect callback was scheduled");
			finalReconnect.callback();
			socketAt(FakeSocket.instances.length - 1).fail();
			expect(scheduled.at(-1)?.delay).toBe(30_000);
			expect(failures).toHaveLength(1);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("restarts a quiet authenticated socket and rejects its requests", async () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const statuses: string[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (isReconnectDelay(delay)) {
				scheduled.push({ callback: callback as () => void, delay: delay ?? 0 });
			}
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onStatusChange: (status) => statuses.push(status) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const socket = socketAt(0);
			socket.open();
			socket.message(hello);
			socket.message(authenticated);

			const inFlight = client.send({ command: "listSessions" });
			client.restart();

			expect(socket.wasClosed).toBe(true);
			await expect(inFlight).rejects.toMatchObject({
				protocolError: { code: "internal", retryable: true },
			});
			expect(statuses.at(-1)).toBe("closed");
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000]);

			scheduled[0]?.callback();
			expect(FakeSocket.instances).toHaveLength(2);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("keeps retrying after a transient reconnect failure", () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const failures: unknown[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (delay === 1_000 || delay === 2_000) {
				scheduled.push({ callback: callback as () => void, delay });
			}
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onConnectionFailure: (failure) => failures.push(failure) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);
			first.close();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000]);
			scheduled[0]?.callback();

			const failedReconnect = socketAt(1);
			failedReconnect.fail();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000, 2_000]);
			expect(failures).toEqual([]);
			scheduled[1]?.callback();
			expect(FakeSocket.instances).toHaveLength(3);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("reports a persistent endpoint failure while continuing retries", () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const failures: unknown[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (isReconnectDelay(delay)) {
				scheduled.push({ callback: callback as () => void, delay });
			}
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onConnectionFailure: (failure) => failures.push(failure) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);
			first.close();

			for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000]) {
				const reconnect = scheduled.at(-1);
				if (!reconnect) throw new Error("no reconnect callback was scheduled");
				expect(reconnect.delay).toBe(delay);
				reconnect.callback();
				socketAt(FakeSocket.instances.length - 1).fail();
			}
			expect(scheduled.map(({ delay }) => delay)).toEqual([
				1_000, 2_000, 4_000, 8_000, 16_000, 30_000,
			]);
			expect(failures).toHaveLength(1);
			expect(failures[0]).toMatchObject({ kind: "network" });

			const finalReconnect = scheduled.at(-1);
			if (!finalReconnect) throw new Error("no final reconnect callback was scheduled");
			finalReconnect.callback();
			socketAt(FakeSocket.instances.length - 1).fail();
			expect(scheduled.at(-1)?.delay).toBe(30_000);
			expect(failures).toHaveLength(1);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("replaces a socket that stopped answering and retries one second later", async () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const statuses: string[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (isReconnectDelay(delay))
				scheduled.push({ callback: callback as () => void, delay: delay ?? 0 });
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onStatusChange: (status) => statuses.push(status) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);

			const inFlight = client.send({ command: "listSessions" });
			client.restart();

			expect(first.wasClosed).toBe(true);
			await expect(inFlight).rejects.toMatchObject({
				protocolError: { code: "internal", retryable: true },
			});
			expect(statuses.at(-1)).toBe("closed");
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000]);

			scheduled[0]?.callback();
			expect(FakeSocket.instances).toHaveLength(2);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});

	test("starts the retry clock again only for a socket that lasted", () => {
		const scheduled: Array<{ callback: () => void; delay: number }> = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		const originalNow = Date.now;
		let clock = 1_000_000;
		Date.now = () => clock;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (isReconnectDelay(delay))
				scheduled.push({ callback: callback as () => void, delay: delay ?? 0 });
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		const authenticate = (index: number): FakeSocket => {
			const socket = socketAt(index);
			socket.open();
			socket.message(hello);
			socket.message(authenticated);
			return socket;
		};
		try {
			const client = new MicaClient(handlers(), {
				url: "wss://example.test/ws",
				credential: "secret",
				random: () => 0.5,
			});
			client.connect();
			authenticate(0).close();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000]);

			// A server that authenticates and drops at once keeps backing off, so it
			// cannot be retried once a second for as long as the tab is open.
			scheduled[0]?.callback();
			authenticate(1).close();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000, 2_000]);

			// This socket carried traffic for a minute before it dropped, so the next
			// attempt starts at one second again.
			scheduled[1]?.callback();
			const working = authenticate(2);
			clock += 60_000;
			working.close();
			expect(scheduled.map(({ delay }) => delay)).toEqual([1_000, 2_000, 1_000]);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
			Date.now = originalNow;
		}
	});

	test("drops a bootstrap snapshot that is older than a live event", () => {
		const events: string[] = [];
		const client = new MicaClient(
			handlers({ onSessionEvent: (_sessionId, event) => events.push(event.type) }),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		socket.message({
			kind: "session-sync",
			sessionId: "s1",
			revision: "r1",
			sequence: 1,
			replayFromSequence: 2,
			resetRequired: false,
		});
		socket.message({
			kind: "session-event",
			sessionId: "s1",
			revision: "r1",
			sequence: 2,
			event: { type: "files.status", changes: [], cleared: [] },
		});
		socket.message({
			kind: "session-event",
			sessionId: "s1",
			revision: "r1",
			sequence: 1,
			snapshot: true,
			event: { type: "approval.gate", enabled: false },
		});

		expect(events).toEqual(["files.status"]);
		client.close();
	});

	test("a committed page moves the cursor, so a resubscribe does not replay the turn it holds", () => {
		const client = new MicaClient(handlers(), {
			url: "wss://example.test/ws",
			credential: "secret",
			random: () => 0.5,
		});
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		// Watched up to sequence 19, then looked away.
		socket.message({
			kind: "session-sync",
			sessionId: "s1",
			revision: "r1",
			sequence: 19,
			replayFromSequence: 20,
			resetRequired: false,
		});
		// The page read on coming back carries everything through 972.
		client.advanceSessionCursor("s1", "r1", 972);
		client.send({ command: "subscribe", sessionId: "s1" }).catch(() => undefined);

		const subscribe = socket.sent
			.map((frame) => JSON.parse(frame))
			.find((frame) => frame.payload?.command === "subscribe");
		expect(subscribe.payload).toMatchObject({ revision: "r1", afterSequence: 972 });
		// A cursor never moves backwards.
		client.advanceSessionCursor("s1", "r1", 500);
		client.send({ command: "subscribe", sessionId: "s1" }).catch(() => undefined);
		const again = socket.sent
			.map((frame) => JSON.parse(frame))
			.filter((frame) => frame.payload?.command === "subscribe")
			.at(-1);
		expect(again.payload.afterSequence).toBe(972);
		client.close();
	});

	test("uses session-sync to replace a cursor revision and rejects unrelated cross-revision events", () => {
		const events: string[] = [];
		const resyncs: string[] = [];
		const syncs: string[] = [];
		const client = new MicaClient(
			handlers({
				onSessionEvent: (_sessionId, event) => events.push(event.type),
				onSessionSync: (sessionId, sync) =>
					syncs.push(`${sessionId}:${sync.revision}:${sync.resetRequired}`),
				onSessionResync: (sessionId) => resyncs.push(sessionId),
			}),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		socket.message({
			kind: "session-sync",
			sessionId: "s1",
			revision: "r1",
			sequence: 3,
			replayFromSequence: 4,
			resetRequired: false,
		});
		socket.message({
			kind: "session-sync",
			sessionId: "s1",
			revision: "r3",
			sequence: 0,
			replayFromSequence: 1,
			resetRequired: true,
		});
		socket.message({
			kind: "session-event",
			sessionId: "s1",
			revision: "r2",
			sequence: 4,
			event: { type: "files.status", changes: [], cleared: [] },
		});
		socket.message({
			kind: "session-event",
			sessionId: "s1",
			revision: "r2",
			sequence: 1,
			event: { type: "transcript.reset", reason: "compact" },
		});

		expect(events).toEqual(["transcript.reset"]);
		expect(resyncs).toEqual(["s1"]);
		expect(syncs).toEqual(["s1:r1:false", "s1:r3:true"]);
		client.close();
	});

	test("applies a retained replay from its announced base through the sync target", () => {
		const events: string[] = [];
		const resyncs: string[] = [];
		const client = new MicaClient(
			handlers({
				onSessionEvent: (_sessionId, event) => events.push(event.type),
				onSessionResync: (sessionId) => resyncs.push(sessionId),
			}),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		socket.message({
			kind: "session-sync",
			sessionId: "s1",
			revision: "r1",
			sequence: 3,
			replayFromSequence: 2,
			resetRequired: false,
		});
		socket.message({
			kind: "session-event",
			sessionId: "s1",
			revision: "r1",
			sequence: 2,
			event: { type: "turn.start" },
		});
		socket.message({
			kind: "session-event",
			sessionId: "s1",
			revision: "r1",
			sequence: 3,
			event: { type: "turn.end" },
		});

		expect(events).toEqual(["turn.start", "turn.end"]);
		expect(resyncs).toEqual([]);
		client.close();
	});
	test("clears per-socket cursors when reconnecting", () => {
		const resyncs: string[] = [];
		const scheduled: Array<() => void> = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			if (delay === 1_000) scheduled.push(callback as () => void);
			return scheduled.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = (() =>
			undefined) as typeof clearTimeout;
		try {
			const client = new MicaClient(
				handlers({ onSessionResync: (sessionId) => resyncs.push(sessionId) }),
				{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
			);
			client.connect();
			const first = socketAt(0);
			first.open();
			first.message(hello);
			first.message(authenticated);
			first.message({
				kind: "session-sync",
				sessionId: "s1",
				revision: "r1",
				sequence: 2,
				replayFromSequence: 3,
				resetRequired: false,
			});
			first.close();
			scheduled[0]?.();
			const second = socketAt(1);
			second.open();
			second.message(hello);
			second.message(authenticated);
			second.message({
				kind: "session-event",
				sessionId: "s1",
				revision: "r1",
				sequence: 3,
				event: { type: "files.status", changes: [], cleared: [] },
			});
			expect(resyncs).toEqual(["s1"]);
			client.close();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			globalThis.clearTimeout = originalClearTimeout;
		}
	});
});

describe("MicaClient liveness", () => {
	type Timer = { callback: () => void; delay: number };
	function captureTimers(): { timers: Timer[]; restore: () => void } {
		const timers: Timer[] = [];
		const originalSetTimeout = globalThis.setTimeout;
		const originalClearTimeout = globalThis.clearTimeout;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback,
			delay,
		) => {
			timers.push({ callback: callback as () => void, delay: delay ?? 0 });
			return timers.length as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;
		(globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = ((handle) => {
			const timer = timers[(handle as unknown as number) - 1];
			if (timer) timer.callback = () => undefined;
		}) as typeof clearTimeout;
		return {
			timers,
			restore: () => {
				globalThis.setTimeout = originalSetTimeout;
				globalThis.clearTimeout = originalClearTimeout;
			},
		};
	}
	const lastWithDelay = (timers: Timer[], delay: number): Timer => {
		const timer = [...timers].reverse().find((entry) => entry.delay === delay);
		if (!timer) throw new Error(`no timer with delay ${delay}`);
		return timer;
	};
	function authenticate(): MicaClient {
		const client = new MicaClient(handlers(), {
			url: "wss://example.test/ws",
			credential: "secret",
			random: () => 0.5,
		});
		client.connect();
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		socket.message(authenticated);
		return client;
	}

	test("a request that waits with nothing arriving sends a ping, and an unanswered ping replaces the socket", async () => {
		const { timers, restore } = captureTimers();
		try {
			const client = authenticate();
			const socket = socketAt(0);
			const inFlight = client.send({ command: "listSessions" });
			expect(socket.sent.filter((frame) => frame.includes('"ping"'))).toHaveLength(0);

			lastWithDelay(timers, 12_000).callback();
			expect(socket.sent.filter((frame) => frame.includes('"ping"'))).toHaveLength(1);

			lastWithDelay(timers, 9_000).callback();
			expect(socket.wasClosed).toBe(true);
			await expect(inFlight).rejects.toMatchObject({
				protocolError: { code: "internal", retryable: true },
			});
			expect(timers.some((timer) => timer.delay === 1_000)).toBe(true);
			client.close();
		} finally {
			restore();
		}
	});

	test("a frame of any kind arriving keeps the socket, however late the reply is", () => {
		const { timers, restore } = captureTimers();
		try {
			const client = authenticate();
			const socket = socketAt(0);
			void client.send({ command: "listSessions" }).catch(() => undefined);
			socket.message({ kind: "global-event", event: { type: "models.updated" } });
			lastWithDelay(timers, 12_000).callback();
			// Something arrived after the request went out: no ping was needed.
			expect(socket.sent.filter((frame) => frame.includes('"ping"'))).toHaveLength(0);

			// And a ping that goes unanswered while other frames arrive is not a death.
			void client.send({ command: "listSessions" }).catch(() => undefined);
			lastWithDelay(timers, 12_000).callback();
			expect(socket.sent.filter((frame) => frame.includes('"ping"'))).toHaveLength(1);
			socket.message({ kind: "global-event", event: { type: "models.updated" } });
			lastWithDelay(timers, 9_000).callback();
			expect(socket.wasClosed).toBe(false);
			client.close();
		} finally {
			restore();
		}
	});

	test("an answered ping is the end of it", async () => {
		const { timers, restore } = captureTimers();
		try {
			const client = authenticate();
			const socket = socketAt(0);
			void client.send({ command: "listSessions" }).catch(() => undefined);
			lastWithDelay(timers, 12_000).callback();
			const ping = socket.sent.find((frame) => frame.includes('"ping"'));
			if (!ping) throw new Error("no ping was sent");
			const { id } = JSON.parse(ping) as { id: string };
			socket.message({ kind: "result", id, data: { ok: true } });
			// The answer settles the ping's promise, which is a tick behind the frame.
			await Bun.sleep(0);
			lastWithDelay(timers, 9_000).callback();
			expect(socket.wasClosed).toBe(false);
			client.close();
		} finally {
			restore();
		}
	});

	test("a socket that never finishes connecting is given up on", () => {
		const { timers, restore } = captureTimers();
		try {
			const client = authenticate();
			socketAt(0).close();
			lastWithDelay(timers, 1_000).callback();
			const second = socketAt(1);
			expect(second.readyState).not.toBe(FakeSocket.OPEN);

			lastWithDelay(timers, 20_000).callback();
			expect(second.wasClosed).toBe(true);
			expect(timers.filter((timer) => timer.delay === 2_000)).toHaveLength(1);
			client.close();
		} finally {
			restore();
		}
	});

	test("a page that opens to a server mid-restart keeps trying before it gives up", () => {
		const { timers, restore } = captureTimers();
		const failures: string[] = [];
		const statuses: string[] = [];
		try {
			const client = new MicaClient(
				handlers({
					onConnectionFailure: (failure) => failures.push(failure.kind),
					onStatusChange: (status) => statuses.push(status),
				}),
				{
					url: "wss://example.test/ws",
					credential: "secret",
					random: () => 0.5,
					initialRetries: 2,
				},
			);
			client.connect();
			socketAt(0).fail();
			expect(failures).toEqual([]);
			lastWithDelay(timers, 1_000).callback();
			socketAt(1).fail();
			expect(failures).toEqual([]);
			lastWithDelay(timers, 2_000).callback();
			socketAt(2).fail();
			expect(failures).toEqual(["network"]);
			expect(statuses.filter((status) => status === "closed")).toHaveLength(1);
			client.close();
		} finally {
			restore();
		}
	});

	test("without retries to spend, a socket that will not open fails at once", () => {
		const failures: string[] = [];
		const client = new MicaClient(
			handlers({ onConnectionFailure: (failure) => failures.push(failure.kind) }),
			{ url: "wss://example.test/ws", credential: "secret", random: () => 0.5 },
		);
		client.connect();
		socketAt(0).fail();
		expect(failures).toEqual(["network"]);
		client.close();
	});

	test("reconnects are spread so every tab does not return together", () => {
		const { timers, restore } = captureTimers();
		try {
			const client = new MicaClient(handlers(), {
				url: "wss://example.test/ws",
				credential: "secret",
				random: () => 1,
			});
			client.connect();
			const socket = socketAt(0);
			socket.open();
			socket.message(hello);
			socket.message(authenticated);
			socket.close();
			expect(timers.at(-1)?.delay).toBe(1_250);
			client.close();
		} finally {
			restore();
		}
	});

	test("a tab that comes back tries a waiting reconnect at once, and probes an open socket", () => {
		const { timers, restore } = captureTimers();
		const globals = globalThis as unknown as { document?: unknown; window?: unknown };
		const originalDocument = globals.document;
		const originalWindow = globals.window;
		const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
		globals.document = fakeDocument;
		globals.window = new EventTarget();
		try {
			const client = authenticate();
			const socket = socketAt(0);
			fakeDocument.dispatchEvent(new Event("visibilitychange"));
			expect(socket.sent.filter((frame) => frame.includes('"ping"'))).toHaveLength(1);

			socket.close();
			expect(FakeSocket.instances).toHaveLength(1);
			fakeDocument.dispatchEvent(new Event("visibilitychange"));
			expect(FakeSocket.instances).toHaveLength(2);
			client.close();
			expect(timers.length).toBeGreaterThan(0);
		} finally {
			globals.document = originalDocument;
			globals.window = originalWindow;
			restore();
		}
	});

	test("a socket this PC runs something over is given up late, and as usual once the result is in", async () => {
		const { timers, restore } = captureTimers();
		const globals = globalThis as unknown as { document?: unknown; window?: unknown };
		const originalDocument = globals.document;
		const originalWindow = globals.window;
		const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
		const cancelled: string[] = [];
		let finish = (_: unknown): void => undefined;
		globals.document = fakeDocument;
		globals.window = Object.assign(new EventTarget(), {
			__micaPc: {
				state: async () => ({
					account: "pc\\owner",
					settings: { allowed: true, home: "C:\\Home", roots: [] },
					grants: [],
				}),
				run: () => new Promise((resolve) => (finish = resolve)),
				cancel: async (requestId: string) => void cancelled.push(requestId),
			},
		});
		const wake = () => fakeDocument.dispatchEvent(new Event("visibilitychange"));
		const armed = (delay: number) => timers.filter((timer) => timer.delay === delay).length;
		const shell = { op: "shell", command: "npm test", cwd: "C:\\app", timeoutMs: 60_000 };
		const run = (socket: FakeSocket, operation: object = shell) => {
			const requestId = crypto.randomUUID();
			socket.message({
				kind: "pc-run-request",
				sessionId: "s1",
				grantId: crypto.randomUUID(),
				requestId,
				operation,
			});
			return requestId;
		};
		try {
			const client = authenticate();
			const socket = socketAt(0);
			await Bun.sleep(0);
			run(socket);

			/* The window comes back twice during a freeze: one long ping, which the answer ends. */
			wake();
			wake();
			expect([armed(2_500), armed(45_000)]).toEqual([0, 1]);
			acknowledge(socket);
			await Bun.sleep(0);
			lastWithDelay(timers, 45_000).callback();
			expect(socket.wasClosed).toBe(false);

			/* A request nobody answers gets the same patience. */
			void client.send({ command: "listSessions" }).catch(() => undefined);
			lastWithDelay(timers, 12_000).callback();
			expect([armed(9_000), armed(45_000)]).toEqual([0, 2]);
			acknowledge(socket);
			await Bun.sleep(0);
			expect(cancelled).toEqual([]);

			/* The run counts until the server has its result. */
			finish({ status: "timeout" });
			await Bun.sleep(0);
			expect(socket.sent.at(-1)).toContain("resolvePcRun");
			acknowledge(socket);
			await Bun.sleep(0);
			wake();
			expect(armed(2_500)).toBe(1);
			acknowledge(socket);
			await Bun.sleep(0);

			/* A dead connection is still replaced, and the new one starts without that run. */
			const lost = run(socket);
			const finishLost = finish;
			wake();
			socket.message({ kind: "global-event", event: { type: "models.updated" } });
			wake();
			expect(armed(45_000)).toBe(4);
			lastWithDelay(timers, 45_000).callback();
			expect(cancelled).toEqual([lost]);
			const replacement = socketAt(1);
			replacement.open();
			replacement.message(hello);
			replacement.message(authenticated);
			wake();
			expect(armed(2_500)).toBe(2);
			acknowledge(replacement);
			await Bun.sleep(0);
			run(replacement);
			finishLost({ status: "cancelled" });
			await Bun.sleep(0);
			wake();
			expect(armed(45_000)).toBe(5);

			/* A PC that is done with its part of a copy can wait long for the next one. */
			finish({ status: "cancelled" });
			await Bun.sleep(0);
			acknowledge(replacement);
			await Bun.sleep(0);
			run(replacement, { op: "copy-read", path: "C:\\a.exe", offset: 0, length: 9 });
			finish({ status: "cancelled" });
			await Bun.sleep(0);
			acknowledge(replacement);
			await Bun.sleep(0);
			wake();
			expect([armed(2_500), armed(45_000)]).toEqual([2, 6]);
			client.close();
		} finally {
			globals.document = originalDocument;
			globals.window = originalWindow;
			restore();
		}
	});

	test("a tab that comes back replaces a stale socket at once instead of waiting it out", () => {
		const { timers, restore } = captureTimers();
		const globals = globalThis as unknown as { document?: unknown; window?: unknown };
		const originalDocument = globals.document;
		const originalWindow = globals.window;
		const fakeDocument = Object.assign(new EventTarget(), { visibilityState: "visible" });
		globals.document = fakeDocument;
		globals.window = new EventTarget();
		const wake = () => fakeDocument.dispatchEvent(new Event("visibilitychange"));
		try {
			const client = authenticate();
			/* An open socket the server no longer answers: a short ping, then a new socket. */
			wake();
			lastWithDelay(timers, 2_500).callback();
			expect(FakeSocket.instances).toHaveLength(2);

			/* A socket opened while the tab was frozen and still connecting: replaced at once. */
			wake();
			expect(socketAt(1).wasClosed).toBe(true);
			expect(FakeSocket.instances).toHaveLength(3);
			client.close();
		} finally {
			globals.document = originalDocument;
			globals.window = originalWindow;
			restore();
		}
	});
});

describe("pairDevice", () => {
	test("pairs after hello and cleans up the temporary socket", async () => {
		const pending = pairDevice("https://example.test", "ABCD1234", "Browser");
		const socket = socketAt(0);
		socket.open();
		socket.message(hello);
		expect(socket.sent).toEqual([
			JSON.stringify({ kind: "pair", code: "ABCD1234", deviceName: "Browser" }),
		]);
		socket.message({ kind: "paired", credential: "pch_secret", device });
		expect(await pending).toEqual({ credential: "pch_secret", device });
		expect(socket.wasClosed).toBe(true);
	});

	test("aborts and closes before pairing completes", async () => {
		const controller = new AbortController();
		const pending = pairDevice("https://example.test", "ABCD1234", "Browser", controller.signal);
		const socket = socketAt(0);
		controller.abort();
		expect(socket.wasClosed).toBe(true);
		const result = await pending.catch((error: Error) => error);
		expect(result).toBeInstanceOf(Error);
		expect((result as Error).message).toBe("pairing aborted");
	});
});

describe("explainSocketFailure", () => {
	const shell = globalThis as { __micaDiagnose?: unknown };

	afterEach(() => {
		delete shell.__micaDiagnose;
	});

	test("a page with no shell around it keeps its own message", async () => {
		expect(await explainSocketFailure("https://example.test", "no socket")).toBe("no socket");
	});

	test("what the shell knows is added to what the page knows", async () => {
		shell.__micaDiagnose = (serverUrl: string) =>
			Promise.resolve(`A sign-in page answered for ${serverUrl}.`);
		expect(await explainSocketFailure("https://example.test", "no socket")).toBe(
			"no socket A sign-in page answered for https://example.test.",
		);
	});

	test("a shell with nothing to add changes nothing", async () => {
		shell.__micaDiagnose = () => Promise.resolve(null);
		expect(await explainSocketFailure("https://example.test", "no socket")).toBe("no socket");
	});

	test("a shell that fails does not replace the failure with its own", async () => {
		shell.__micaDiagnose = () => Promise.reject(new Error("the probe broke"));
		expect(await explainSocketFailure("https://example.test", "no socket")).toBe("no socket");
	});

	test("a socket failure is told apart from a rejected address", async () => {
		const pending = pairDevice("https://example.test", "ABCD1234", "Browser");
		socketAt(0).fail();
		const result = await pending.catch((error: Error) => error);
		expect(result).toBeInstanceOf(SocketFailure);
		expect((result as Error).message).toContain("could not open the socket to");
	});
});
