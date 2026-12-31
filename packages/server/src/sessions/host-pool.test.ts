import { afterEach, describe, expect, test } from "bun:test";
import type { HostClient, HostSessionClient } from "@mica/agent-host/client";
import type { SessionEvent } from "@mica/protocol";
import {
	type AcquireReport,
	type HostConnector,
	type HostDeath,
	type HostInfo,
	HostPool,
	type HostSpawner,
	socketPathFor,
} from "./host-pool.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

type FakeSession = {
	backgroundAgentIds: string[];
	backgroundMcpTaskCount: number;
	send: () => Promise<unknown>;
	onEvent: (listener: (event: SessionEvent) => void) => () => void;
	onGone: (listener: (reason: string) => void) => () => void;
	/** The listeners still registered, so a test can fire a stale one directly. */
	goneListeners: () => Array<(reason: string) => void>;
	emit: (event: SessionEvent) => void;
	closeCalls: number;
	close: () => Promise<void>;
};

type FakeClient = {
	client: HostClient;
	sessions: Map<string, FakeSession>;
	closed: boolean;
	closeCalls: number;
	triggerClosed: (reason?: string) => void;
};

function fakeClient(cwd: string, sessionKeys: string[] = [], pid = 123): FakeClient {
	const eventListeners = new Map<string, Set<(event: SessionEvent) => void>>();
	const goneListeners = new Map<string, Set<(reason: string) => void>>();
	const sessions = new Map<string, FakeSession>();
	const closedListeners = new Set<(reason: string) => void>();
	for (const key of sessionKeys) ensureSession(key);

	function ensureSession(key: string): FakeSession {
		const existing = sessions.get(key);
		if (existing) return existing;
		const eventSet = new Set<(event: SessionEvent) => void>();
		const goneSet = new Set<(reason: string) => void>();
		const value: FakeSession = {
			backgroundAgentIds: [],
			backgroundMcpTaskCount: 0,
			send: async () => ({
				kind: "state",
				state: {
					isStreaming: false,
					backgroundAgentIds: value.backgroundAgentIds,
					backgroundMcpTaskCount: value.backgroundMcpTaskCount,
				},
			}),
			onEvent: (listener) => {
				eventSet.add(listener);
				return () => eventSet.delete(listener);
			},
			onGone: (listener) => {
				goneSet.add(listener);
				return () => goneSet.delete(listener);
			},
			emit: (event) => {
				for (const listener of eventSet) listener(event);
			},
			goneListeners: () => [...goneSet],
			closeCalls: 0,
			close: async () => {
				value.closeCalls += 1;
				for (const listener of goneSet) listener("closed");
			},
		};
		eventListeners.set(key, eventSet);
		goneListeners.set(key, goneSet);
		sessions.set(key, value);
		return value;
	}

	let closed = false;
	let closeCalls = 0;
	const client = {
		connect: async () => ({
			protocolVersion: 1,
			pid,
			cwd,
			sessions: [...sessions.keys()],
		}),
		session: (key: string) => ensureSession(key) as unknown as HostSessionClient,
		close: async () => {
			closeCalls += 1;
			closed = true;
		},
		onClosed: (listener: (reason: string) => void) => {
			closedListeners.add(listener);
			return () => closedListeners.delete(listener);
		},
	} as unknown as HostClient;
	return {
		client,
		sessions,
		get closed() {
			return closed;
		},
		get closeCalls() {
			return closeCalls;
		},
		triggerClosed: (reason = "socket closed") => {
			for (const listener of closedListeners) listener(reason);
		},
	};
}

function harness(options: {
	maxHosts?: number;
	clock?: () => number;
	connect: HostConnector;
	spawn?: HostSpawner;
	directoryExists?: (path: string) => Promise<boolean>;
	onHostDied?: (host: HostInfo, death: HostDeath) => void;
	onHostAcquired?: (report: AcquireReport) => void;
	connectTimeoutMs?: number;
	connectAttemptMs?: number;
	admissionConnection?: () => { onAdmissionExit?: () => void };
}) {
	const processes: Array<{ command: string[]; killed: boolean }> = [];
	const spawn: HostSpawner =
		options.spawn ??
		((command) => {
			const process = { command, killed: false };
			processes.push(process);
			return {
				kill: () => {
					process.killed = true;
				},
				exited: new Promise<number>(() => undefined),
			};
		});
	const pool = new HostPool({
		agentDir: "/tmp/mica-agent",
		runDir: "/tmp/mica-run/hosts",
		hostCommand: ["fake-host"],
		...(options.maxHosts !== undefined ? { maxHosts: options.maxHosts } : {}),
		...(options.clock !== undefined ? { clock: options.clock } : {}),
		connect: options.connect,
		spawn,
		// The spawner here is a fake, so no directory has to exist on disk.
		directoryExists: options.directoryExists ?? (async () => true),
		...(options.onHostDied !== undefined ? { onHostDied: options.onHostDied } : {}),
		...(options.onHostAcquired !== undefined ? { onHostAcquired: options.onHostAcquired } : {}),
		connectTimeoutMs: options.connectTimeoutMs ?? 100,
		...(options.connectAttemptMs !== undefined
			? { connectAttemptMs: options.connectAttemptMs }
			: {}),
		...(options.admissionConnection !== undefined
			? { admissionConnection: options.admissionConnection }
			: {}),
	});
	return { pool, processes };
}

function missingHost(): HostConnector {
	return async () => {
		throw new Error("ENOENT");
	};
}

describe("socket path", () => {
	test("uses the caller run directory and falls back for long paths", () => {
		expect(socketPathFor("/work/a", "/agent", "/run/hosts")).toMatch(
			/^\/run\/hosts\/host-[0-9a-f]{8}\.sock$/,
		);
		const long = socketPathFor("/work/a", "/agent", `/run/${"x".repeat(140)}`);
		expect(long).toMatch(/^\/tmp\/mica-hosts-\d+\/host-[0-9a-f]{8}\.sock$/);
	});
});

describe("HostPool", () => {
	test("will not hand off until a surviving create key can be identified", async () => {
		const host = fakeClient("/work/a", ["create_original"], process.pid);
		const session = host.sessions.get("create_original");
		if (!session) throw new Error("missing host session");
		const { pool } = harness({ connect: async () => host.client });
		cleanups.push(() => pool.shutdown());
		session.send = async () => {
			throw new Error("lost state reply");
		};
		await expect(pool.closeIdleSessionForHandoff("/work/a", "saved")).rejects.toThrow(
			"Could not confirm ownership of the source checkout",
		);
		expect(session.closeCalls).toBe(0);
		session.send = async () => ({
			state: { sessionId: "saved", sessionPath: "/sessions/saved.jsonl", isStreaming: false },
		});
		await pool.closeIdleSessionForHandoff("/work/a", "saved");
		expect(session.closeCalls).toBe(1);
	});

	test("distinguishes an unreachable source host from a missing socket", async () => {
		const missing = Object.assign(new Error("missing socket"), { code: "ENOENT" });
		let failure = new Error("host handshake failed");
		const { pool } = harness({
			connect: async () => {
				throw failure;
			},
		});
		await expect(pool.closeIdleSessionForHandoff("/work/a", "saved")).rejects.toThrow(
			"Could not confirm ownership of the source checkout",
		);
		failure = missing;
		await pool.closeIdleSessionForHandoff("/work/a", "saved");
	});

	test("reports a child that exits before accepting connections", async () => {
		const reports: AcquireReport[] = [];
		const { pool } = harness({
			connect: missingHost(),
			spawn: () =>
				Bun.spawn(["sh", "-c", "printf 'startup failed' >&2; exit 17"], { stderr: "pipe" }),
			connectTimeoutMs: 2000,
			onHostAcquired: (report) => reports.push(report),
		});
		await expect(pool.acquire("/work/a")).rejects.toThrow(
			"host exited with code 17: startup failed",
		);
		expect(reports[0]?.retryMs).toBeLessThan(1000);
		expect(reports[0]?.error).toContain("startup failed");
	});

	test("an exit wins readiness even when stderr drains past the connect deadline", async () => {
		const { pool } = harness({
			connect: missingHost(),
			spawn: () => ({
				exited: Promise.resolve(17),
				kill: () => {},
				stderr: new ReadableStream<Uint8Array>({
					async start(controller) {
						await Bun.sleep(25);
						controller.enqueue(new TextEncoder().encode("late diagnostic"));
						controller.close();
					},
				}),
			}),
			connectTimeoutMs: 5,
		});
		await expect(pool.acquire("/work/a")).rejects.toThrow(
			"host exited with code 17: late diagnostic",
		);
	});

	test("backs off while preserving the elapsed retry budget", async () => {
		const attempts: number[] = [];
		const { pool } = harness({
			connect: async () => {
				attempts.push(performance.now());
				throw new Error("ENOENT");
			},
			connectTimeoutMs: 650,
		});
		await expect(pool.acquire("/work/a")).rejects.toThrow("did not become ready");
		const retries = attempts.slice(1);
		expect(retries.length).toBeGreaterThanOrEqual(5);
		expect(retries.length).toBeLessThanOrEqual(7);
		expect((retries[3] ?? 0) - (retries[2] ?? 0)).toBeGreaterThanOrEqual(70);
		expect(performance.now() - (retries[0] ?? 0)).toBeLessThan(850);
	});
	for (const boundary of ["connect", "retry", "hello", "activity"] as const) {
		test(`close during ${boundary} rejects acquisition and closes the late client`, async () => {
			const entered = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const existing = fakeClient("/work/a", boundary === "activity" ? ["s1"] : []);
			const connect = existing.client.connect.bind(existing.client);
			if (boundary === "hello") {
				existing.client.connect = async () => {
					entered.resolve();
					await resume.promise;
					return connect();
				};
			}
			if (boundary === "activity") {
				const session = existing.sessions.get("s1");
				if (!session) throw new Error("host session was not created");
				const send = session.send;
				session.send = async () => {
					entered.resolve();
					await resume.promise;
					return send();
				};
			}
			let attempts = 0;
			const { pool } = harness({
				connect: async () => {
					if (boundary === "retry" && attempts++ === 0) throw new Error("ENOENT");
					if (boundary === "connect" || boundary === "retry") {
						entered.resolve();
						await resume.promise;
					}
					return existing.client;
				},
			});
			const acquiring = pool.acquire("/work/a", "s1");
			const result = acquiring.catch((error: unknown) => error);
			await entered.promise;
			const closing = pool.close();
			resume.resolve();
			expect(await result).toMatchObject({ code: "invalid_state" });
			await closing;
			expect(pool.hostCount).toBe(0);
			expect(pool.isHeld("s1")).toBe(false);
			expect(existing.closeCalls).toBe(1);
		});
	}
	test("a stopped startup cannot remove a replacement record", async () => {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const late = fakeClient("/work/a");
		const replacement = fakeClient("/work/a");
		let connects = 0;
		const { pool } = harness({
			connect: async () => {
				if (connects++ > 0) return replacement.client;
				entered.resolve();
				await resume.promise;
				return late.client;
			},
		});
		const result = pool.acquire("/work/a", "s1").catch((error: unknown) => error);
		await entered.promise;
		const closing = pool.close();
		const lease = await pool.acquire("/work/a", "s2");
		resume.resolve();
		expect(await result).toMatchObject({ code: "invalid_state" });
		await closing;
		expect(lease.client).toBe(replacement.client);
		expect(pool.hostCount).toBe(1);
		expect(pool.isHeld("s2")).toBe(true);
		expect(late.closeCalls).toBe(1);
		expect(replacement.closeCalls).toBe(0);
		await pool.close();
	});

	test("close during spawn reaps the late process without reconnecting", async () => {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let kills = 0;
		let connects = 0;
		const { pool } = harness({
			connect: async () => {
				connects += 1;
				throw new Error("ENOENT");
			},
			spawn: async () => {
				entered.resolve();
				await resume.promise;
				return {
					kill: () => {
						kills += 1;
					},
					exited: Promise.resolve(0),
				};
			},
		});
		const acquiring = pool.acquire("/work/a", "s1");
		const result = acquiring.catch((error: unknown) => error);
		await entered.promise;
		const closing = pool.close();
		resume.resolve();
		await closing;
		expect(kills).toBe(1);
		expect(connects).toBe(1);
		expect(await result).toMatchObject({ code: "invalid_state" });
		expect(pool.hostCount).toBe(0);
		expect(pool.isHeld("s1")).toBe(false);
	});

	test("a late spawn's reap leaves the replacement host's admission alone", async () => {
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const replacement = fakeClient("/work/a");
		const exits: number[] = [];
		let connects = 0;
		let generation = 0;
		const { pool } = harness({
			connect: async () => {
				if (connects++ > 0) return replacement.client;
				throw new Error("ENOENT");
			},
			spawn: async () => {
				entered.resolve();
				await resume.promise;
				return { kill: () => undefined, exited: Promise.resolve(0) };
			},
			admissionConnection: () => {
				const index = generation++;
				exits[index] = 0;
				return { onAdmissionExit: () => (exits[index] = (exits[index] ?? 0) + 1) };
			},
		});
		const result = pool.acquire("/work/a", "s1").catch((error: unknown) => error);
		await entered.promise;
		const closing = pool.close();
		await pool.acquire("/work/a", "s2");
		resume.resolve();
		expect(await result).toMatchObject({ code: "invalid_state" });
		await closing;
		await Bun.sleep(0);
		expect(exits).toEqual([0, 0]);
		expect(pool.isHeld("s2")).toBe(true);
		await pool.close();
	});

	test("reattaches to an existing host instead of spawning", async () => {
		const existing = fakeClient("/work/a", ["s1"]);
		let connects = 0;
		const { pool, processes } = harness({
			connect: async () => {
				connects += 1;
				return existing.client;
			},
		});

		const host = await pool.acquire("/work/a", "s1");
		expect(host.client).toBe(existing.client);
		expect(connects).toBe(1);
		expect(processes).toHaveLength(0);
		expect(pool.isHeld("s1")).toBe(true);
	});

	/*
	 * A host runs with the session's own directory as its working directory. When
	 * that directory is gone, and a deleted git worktree is the usual way, the
	 * spawn fails with ENOENT naming the interpreter it was asked to run. The
	 * reader then goes looking for a missing bun that is present and fine. It was
	 * reported as retryable too, and retrying does not bring a directory back.
	 */
	test("a session whose directory is gone says so, and does not spawn", async () => {
		const { pool, processes } = harness({
			connect: missingHost(),
			directoryExists: async () => false,
		});

		await expect(pool.acquire("/work/deleted-worktree", "s1")).rejects.toMatchObject({
			code: "invalid_state",
			retryable: false,
		});
		await expect(pool.acquire("/work/deleted-worktree", "s1")).rejects.toThrow(
			/directory this conversation ran in no longer exists: \/work\/deleted-worktree/,
		);
		expect(processes).toHaveLength(0);
	});

	test("spawns when nothing answers", async () => {
		const spawned = fakeClient("/work/a");
		let attempts = 0;
		const { pool, processes } = harness({
			connect: async () => {
				attempts += 1;
				if (attempts === 1) throw new Error("ENOENT");
				return spawned.client;
			},
		});

		await pool.acquire("/work/a", "s1");
		expect(processes).toHaveLength(1);
		expect(processes[0]?.command).toEqual([
			"fake-host",
			"--cwd",
			"/work/a",
			"--agent-dir",
			"/tmp/mica-agent",
			"--socket",
			socketPathFor("/work/a", "/tmp/mica-agent", "/tmp/mica-run/hosts"),
		]);
		expect(spawned.client).toBe((await pool.acquire("/work/a", "s2")).client);
	});

	test("two sessions in one directory share one host", async () => {
		const client = fakeClient("/work/a");
		let connectCalls = 0;
		const { pool } = harness({
			connect: async () => {
				connectCalls += 1;
				return client.client;
			},
		});

		const first = await pool.acquire("/work/a", "s1");
		const second = await pool.acquire("/work/a", "s2");
		expect(first.client).toBe(second.client);
		expect(connectCalls).toBe(1);
		expect(pool.hostCount).toBe(1);
		expect(pool.hosts()[0]?.sessionKeys.sort()).toEqual(["s1", "s2"]);
	});

	test("two directories get two hosts", async () => {
		const clients = new Map<string, FakeClient>();
		let connectCalls = 0;
		const { pool } = harness({
			connect: async (socketPath) => {
				connectCalls += 1;
				const cwd = connectCalls === 1 ? "/work/a" : "/work/b";
				const client = fakeClient(cwd);
				clients.set(socketPath, client);
				return client.client;
			},
		});
		const first = await pool.acquire("/work/a", "s1");
		const second = await pool.acquire("/work/b", "s2");
		expect(first.client).not.toBe(second.client);
		expect(pool.hostCount).toBe(2);
		expect(clients.size).toBe(2);
	});

	test("host eviction skips a host containing a busy session", async () => {
		const clients = new Map<string, FakeClient>();
		let connectCalls = 0;
		const { pool } = harness({
			maxHosts: 2,
			connect: async (socketPath) => {
				connectCalls += 1;
				const cwd = connectCalls === 1 ? "/work/a" : connectCalls === 2 ? "/work/b" : "/work/c";
				const client = fakeClient(cwd);
				clients.set(socketPath, client);
				return client.client;
			},
		});
		const first = await pool.acquire("/work/a", "s1");
		const second = await pool.acquire("/work/b", "s2");
		pool.markOpened("/work/a", "s1");
		pool.markOpened("/work/b", "s2");
		const firstSession = clients.get(first.socketPath)?.sessions.get("s1");
		firstSession?.emit({ type: "agent.start" } as SessionEvent);

		await pool.acquire("/work/c", "s3");
		expect(pool.isHeld("s1")).toBe(true);
		expect(pool.isHeld("s3")).toBe(true);
		expect(pool.hostCount).toBe(2);
		expect(clients.get(second.socketPath)?.closed).toBe(true);
	});

	test("sessions starting together do not evict each other's host", async () => {
		const clients = new Map(
			["/work/a", "/work/b", "/work/c"].map((cwd) => [
				socketPathFor(cwd, "/tmp/mica-agent", "/tmp/mica-run/hosts"),
				fakeClient(cwd),
			]),
		);
		const { pool } = harness({
			maxHosts: 2,
			connect: async (socketPath) => {
				const client = clients.get(socketPath);
				if (!client) throw new Error("ENOENT");
				return client.client;
			},
		});
		const results = await Promise.allSettled(
			["a", "b", "c"].map((name) => pool.acquire(`/work/${name}`, name)),
		);
		expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
		expect((results[2] as PromiseRejectedResult).reason.code).toBe("capacity_exhausted");
		// Both are acquired, but neither session is open yet.
		await expect(pool.acquire("/work/c", "c")).rejects.toMatchObject({
			code: "capacity_exhausted",
		});
		expect([...clients.values()].some(({ closed }) => closed)).toBe(false);

		pool.markOpened("/work/a", "a");
		await pool.acquire("/work/c", "c");
		expect(pool.isHeld("a")).toBe(false);
		expect(pool.isHeld("b")).toBe(true);
	});

	test("allows one restart inside 60 seconds and refuses a second", async () => {
		let now = 0;
		const clients: FakeClient[] = [];
		let connectCalls = 0;
		const { pool, processes } = harness({
			clock: () => now,
			connect: async () => {
				connectCalls += 1;
				if (connectCalls === 1 || connectCalls === 3) throw new Error("missing");
				const client = fakeClient("/work/a");
				clients.push(client);
				return client.client;
			},
		});
		await pool.acquire("/work/a", "s1");
		pool.noteHostDeath("/work/a", "first crash", "s1");
		now = 1;
		await pool.acquire("/work/a", "s2");
		pool.noteHostDeath("/work/a", "second crash", "s2");
		now = 2;
		await expect(pool.acquire("/work/a", "s3")).rejects.toMatchObject({
			code: "agent_unavailable",
		});
		expect(processes).toHaveLength(2);
	});

	test("quarantines a session after causing two host deaths", async () => {
		let now = 0;
		let connectCalls = 0;
		const { pool } = harness({
			clock: () => now,
			connect: async () => {
				connectCalls += 1;
				if (connectCalls === 1 || connectCalls === 3) throw new Error("missing");
				const client = fakeClient("/work/a");
				return client.client;
			},
		});
		await pool.acquire("/work/a", "bad");
		pool.noteHostDeath("/work/a", "first crash", "bad");
		now = 61_000;
		await pool.acquire("/work/a", "sibling");
		const host = await pool.acquire("/work/a", "bad");
		host.session("bad").onEvent(() => undefined);
		pool.noteHostDeath("/work/a", "second crash", "bad");

		expect(pool.isQuarantined("/work/a", "bad")).toBe(true);
		await expect(pool.acquire("/work/a", "bad")).rejects.toMatchObject({
			code: "agent_unavailable",
		});
		expect(connectCalls).toBe(4);
	});

	test("ownership check says a held session cannot be cold-written", async () => {
		const client = fakeClient("/work/a");
		const { pool } = harness({ connect: async () => client.client });
		await pool.acquire("/work/a", "held");
		expect(pool.isHeld("held")).toBe(true);
		await pool.releaseSession("/work/a", "held");
		expect(pool.isHeld("held")).toBe(false);
	});

	/*
	 * The close is what protects the ownership handoff, so nothing may take a
	 * lease on the session being closed. Without this the caller gets a live
	 * handle to a session the host is tearing down, which is a second writer
	 * behind one key.
	 */
	test("a session whose close is in flight is refused, then available again", async () => {
		const client = fakeClient("/work/a");
		const { pool } = harness({ connect: async () => client.client });
		await pool.acquire("/work/a", "s1");

		const held = Promise.withResolvers<void>();
		const session = client.sessions.get("s1");
		if (!session) throw new Error("session was never observed");
		session.close = async () => {
			session.closeCalls += 1;
			await held.promise;
		};

		const releasing = pool.releaseSession("/work/a", "s1");
		await expect(pool.acquire("/work/a", "s1")).rejects.toMatchObject({
			code: "invalid_state",
			retryable: true,
		});

		held.resolve();
		await releasing;
		await pool.acquire("/work/a", "s1");
		expect(pool.isHeld("s1")).toBe(true);
	});

	/*
	 * `client.session` caches one object per key, so a re-acquire registers a
	 * second listener on the same object while the first stays live. A death
	 * reported by the old one must not erase the new one's ownership.
	 */
	test("a stale gone listener does not erase the session that replaced it", async () => {
		const client = fakeClient("/work/a");
		const { pool } = harness({ connect: async () => client.client });
		await pool.acquire("/work/a", "s1");

		const session = client.sessions.get("s1");
		if (!session) throw new Error("session was never observed");
		const stale = session.goneListeners()[0];
		if (!stale) throw new Error("no gone listener was registered");

		// Closing drops the first generation, and re-acquiring installs a second.
		await pool.releaseSession("/work/a", "s1");
		await pool.acquire("/work/a", "s1");
		expect(pool.isHeld("s1")).toBe(true);

		stale("host exited");
		expect(pool.isHeld("s1")).toBe(true);
	});

	/*
	 * The invariant is that a lease always comes with recorded ownership. A host
	 * death makes `acquire` reconnect, which is a real wait rather than a
	 * microtask, so a release for the same key can start behind it. If the
	 * release then erases ownership after the acquire re-added it, the caller
	 * holds a lease the pool does not know about: `markBusy` no-ops, so the
	 * session can be evicted mid-turn, and the idle sweep drops it as unowned.
	 */
	test("a lease handed out during a concurrent release still owns its session", async () => {
		const client = fakeClient("/work/a");
		const reconnected = Promise.withResolvers<void>();
		let connects = 0;
		const { pool } = harness({
			connect: async () => {
				connects += 1;
				// The first acquire installs the session; the reconnect is the one that waits.
				if (connects > 1) await reconnected.promise;
				return client.client;
			},
		});

		await pool.acquire("/work/a", "s1");
		pool.noteHostDeath("/work/a", "socket closed");

		const acquiring = pool.acquire("/work/a", "s1").then(
			() => "acquired" as const,
			() => "refused" as const,
		);
		const releasing = pool.releaseSession("/work/a", "s1");
		reconnected.resolve();
		const [outcome] = await Promise.all([acquiring, releasing]);

		/*
		 * Refusing is a correct answer, and so is winning the key. Holding a lease
		 * with the ownership erased behind it is not.
		 */
		if (outcome === "acquired") expect(pool.isHeld("s1")).toBe(true);
		expect(connects).toBe(2);
	});

	/*
	 * A host reports the sessions it already had, and those are adopted into
	 * ownership without a client ever being installed for them. Releasing one has
	 * to work: it holds no client and no generation, so there is nothing it could
	 * be stripping from a live replacement. Refusing to release it would keep the
	 * session held forever and make its conversation undeletable.
	 */
	test("releases a session adopted from the host that was never acquired", async () => {
		const client = fakeClient("/work/a", ["adopted"]);
		const { pool } = harness({ connect: async () => client.client });
		await pool.acquire("/work/a");
		expect(pool.isHeld("adopted")).toBe(true);

		await pool.releaseSession("/work/a", "adopted");
		expect(pool.isHeld("adopted")).toBe(false);
	});
});

/**
 * What a host death and a slow acquire leave behind in the log.
 *
 * Both used to leave nothing. `#markDead` took the reason and discarded it, so a
 * host whose socket closed was invisible and the only evidence was the commands
 * that failed after it — and those say "not connected" whatever killed it. An
 * acquire reported one number covering six different waits, so a 42-second one
 * could not say which wait it was.
 */
describe("a host that stops answering", () => {
	test("its process is ended when its transport dies, and the next acquire starts afresh", async () => {
		let now = 0;
		let connectCalls = 0;
		const first = fakeClient("/work/a");
		const second = fakeClient("/work/a");
		const { pool, processes } = harness({
			clock: () => now,
			connect: async () => {
				connectCalls += 1;
				// Nothing listens before a spawn; after the first host's transport dies
				// its socket is gone too, so the second acquire spawns again.
				if (connectCalls === 1 || connectCalls === 3) throw new Error("ECONNREFUSED");
				return connectCalls === 2 ? first.client : second.client;
			},
		});
		await pool.acquire("/work/a", "s1");
		expect(processes).toHaveLength(1);
		expect(processes[0]?.killed).toBe(false);

		first.triggerClosed("socket closed");
		expect(processes[0]?.killed).toBe(true);
		expect(pool.isHeld("s1")).toBe(false);

		now = 61_000;
		await pool.acquire("/work/a", "s2");
		expect(processes).toHaveLength(2);
		expect(processes[1]?.killed).toBe(false);
		expect(pool.isHeld("s2")).toBe(true);
	});

	test("the exit of a process it replaced does not end the host that replaced it", async () => {
		let now = 0;
		let connectCalls = 0;
		const first = fakeClient("/work/a");
		const second = fakeClient("/work/a");
		const exits: Array<(code: number) => void> = [];
		const deaths: string[] = [];
		const { pool } = harness({
			clock: () => now,
			connect: async () => {
				connectCalls += 1;
				if (connectCalls === 1 || connectCalls === 3) throw new Error("ECONNREFUSED");
				return connectCalls === 2 ? first.client : second.client;
			},
			spawn: () => ({
				kill: () => undefined,
				exited: new Promise<number>((resolve) => {
					exits.push(resolve);
				}),
			}),
			onHostDied: (_host, death) => {
				deaths.push(death.reason);
			},
		});
		await pool.acquire("/work/a", "s1");
		first.triggerClosed("socket closed");
		now = 61_000;
		await pool.acquire("/work/a", "s2");
		expect(pool.isHeld("s2")).toBe(true);

		// The first process, killed a minute ago, only now reports its exit.
		exits[0]?.(137);
		await Bun.sleep(0);
		expect(pool.isHeld("s2")).toBe(true);
		expect(pool.hostCount).toBe(1);
		expect(deaths).toEqual(["socket closed"]);
	});

	test("a spawn that never accepts a connection is ended, not left running", async () => {
		const { pool, processes } = harness({ connect: missingHost(), connectTimeoutMs: 30 });
		await expect(pool.acquire("/work/a", "s1")).rejects.toMatchObject({
			code: "agent_unavailable",
		});
		expect(processes).toHaveLength(1);
		expect(processes[0]?.killed).toBe(true);
		expect(pool.hostCount).toBe(0);
	});

	test("a death releases every session the host held, adopted ones included", async () => {
		const client = fakeClient("/work/a", ["adopted"]);
		const { pool } = harness({ connect: async () => client.client });
		await pool.acquire("/work/a", "s1");
		expect(pool.isHeld("s1")).toBe(true);
		expect(pool.isHeld("adopted")).toBe(true);

		client.triggerClosed("socket closed");
		expect(pool.isHeld("s1")).toBe(false);
		expect(pool.isHeld("adopted")).toBe(false);
	});
});

describe("a host pool that can be read afterwards", () => {
	test("a death says what ended it, and whose turn it interrupted", async () => {
		const deaths: Array<{ host: HostInfo; death: HostDeath }> = [];
		const client = fakeClient("/work");
		const { pool } = harness({
			connect: async () => client.client,
			onHostDied: (host, death) => deaths.push({ host, death }),
		});
		await pool.acquire("/work", "s1");
		pool.markBusy("/work", "s1", true);

		client.triggerClosed("socket closed");

		expect(deaths).toHaveLength(1);
		expect(deaths[0]?.death.reason).toBe("socket closed");
		expect(deaths[0]?.host.cwd).toBe("/work");
		expect(deaths[0]?.death.interruptedSessionKeys).toEqual(["s1"]);
		// One death is recoverable, so nothing is beyond retrying yet.
		expect(deaths[0]?.death.quarantinedSessionKeys).toEqual([]);
	});

	test("a second death names the session it put beyond retrying", async () => {
		const deaths: HostDeath[] = [];
		const clients = [fakeClient("/work"), fakeClient("/work")];
		let next = 0;
		const { pool } = harness({
			connect: async () => clients[next++ % clients.length]?.client as never,
			onHostDied: (_host, death) => deaths.push(death),
		});

		for (const client of clients) {
			await pool.acquire("/work", "s1");
			pool.markBusy("/work", "s1", true);
			client.triggerClosed("socket closed");
		}

		expect(deaths).toHaveLength(2);
		expect(deaths[0]?.quarantinedSessionKeys).toEqual([]);
		// Quarantine is what makes a session unattachable. It used to happen silently.
		expect(deaths[1]?.quarantinedSessionKeys).toEqual(["s1"]);
	});

	test("a host's last words come with its death", async () => {
		const deaths: HostDeath[] = [];
		const client = fakeClient("/work");
		let connects = 0;
		const { pool } = harness({
			connect: async () => {
				connects += 1;
				if (connects === 1) throw new Error("ENOENT");
				return client.client;
			},
			spawn: () => ({
				kill: () => undefined,
				exited: new Promise<number>(() => undefined),
				stderr: new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("mica-host: no API key found\n"));
						controller.close();
					},
				}),
			}),
			onHostDied: (_host, death) => deaths.push(death),
		});
		await pool.acquire("/work", "s1");
		// The drain runs on its own; let it get there before the host dies.
		await Bun.sleep(5);

		client.triggerClosed("socket closed");

		expect(deaths[0]?.stderr).toBe("mica-host: no API key found\n");
	});

	/*
	 * The reason the pipe is read at all. Nothing consumed it, and a pipe holds
	 * about 64 KB before the writer blocks — a host that fills it stops answering
	 * its socket while staying alive and listening, which is the wedge nobody
	 * could explain. Only the tail is kept, so a chatty host cannot grow the
	 * server either.
	 */
	test("a chatty host is read to the end, and only its tail is kept", async () => {
		const deaths: HostDeath[] = [];
		const client = fakeClient("/work");
		const writtenBytes = 200_000;
		let connects = 0;
		const { pool } = harness({
			connect: async () => {
				connects += 1;
				if (connects === 1) throw new Error("ENOENT");
				return client.client;
			},
			spawn: () => ({
				kill: () => undefined,
				exited: new Promise<number>(() => undefined),
				stderr: new ReadableStream<Uint8Array>({
					start(controller) {
						const chunk = new TextEncoder().encode("x".repeat(1_000));
						for (let sent = 0; sent < 200; sent += 1) controller.enqueue(chunk);
						controller.enqueue(new TextEncoder().encode("LAST"));
						controller.close();
					},
				}),
			}),
			onHostDied: (_host, death) => deaths.push(death),
		});
		await pool.acquire("/work", "s1");
		await Bun.sleep(20);

		client.triggerClosed("socket closed");

		const kept = deaths[0]?.stderr ?? "";
		// Everything was read — the writer was never left blocked — and the end of
		// it survived, which is the part that says why a host stopped.
		expect(kept.endsWith("LAST")).toBe(true);
		expect(kept.length).toBeLessThan(writtenBytes);
	});

	test("an acquire says which of its waits was the slow one", async () => {
		const reports: AcquireReport[] = [];
		const client = fakeClient("/work");
		let now = 0;
		let connects = 0;
		const { pool } = harness({
			clock: () => now,
			directoryExists: async () => {
				now += 5;
				return true;
			},
			connect: async () => {
				connects += 1;
				if (connects === 1) {
					now += 10;
					throw new Error("ENOENT");
				}
				now += 30;
				return client.client;
			},
			spawn: () => {
				now += 7;
				return { kill: () => undefined, exited: new Promise<number>(() => undefined) };
			},
			onHostAcquired: (report) => reports.push(report),
		});

		await pool.acquire("/work", "s1");

		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({
			cwd: "/work",
			directoryMs: 5,
			connectMs: 10,
			spawnMs: 7,
			retryMs: 30,
			retryAttempts: 1,
			spawned: true,
			failed: false,
			sharedMs: 0,
		});
		// The total covers every stage, so no wait can hide outside the breakdown.
		expect(reports[0]?.totalMs).toBeGreaterThanOrEqual(52);
	});

	test("waiting on a start someone else began is counted apart", async () => {
		const reports: AcquireReport[] = [];
		const client = fakeClient("/work");
		const opened = Promise.withResolvers<void>();
		let now = 0;
		const { pool } = harness({
			clock: () => now,
			connect: async () => {
				await opened.promise;
				return client.client;
			},
			onHostAcquired: (report) => reports.push(report),
		});

		const first = pool.acquire("/work", "s1");
		// Let the first call reach the connect it is now stuck in.
		await Bun.sleep(5);
		const second = pool.acquire("/work", "s2");
		await Bun.sleep(5);
		now += 40;
		opened.resolve();
		await Promise.all([first, second]);

		const shared = reports.find((report) => report.sharedMs > 0);
		// The second did none of the work, and its time says so rather than
		// looking like a connect of its own.
		expect(shared?.sharedMs).toBe(40);
		expect(shared?.connectMs).toBe(0);
		expect(shared?.spawned).toBe(false);
	});
});

/*
 * A connect that does not land must not be waited on.
 *
 * `Bun.connect` has no timeout, and a unix connect does not fail when nobody is
 * accepting — it waits in the listen backlog. One attempt sat there for sixty
 * seconds and then succeeded: `retryMs: 60101` over `retryAttempts: 2`, so a
 * single attempt had taken the whole wait while the loop around it, which
 * counted attempts and never elapsed time, had no way to notice. Every attach
 * behind it waited too.
 */
describe("a socket that accepts nothing", () => {
	test("the attempt is abandoned and the next one is tried", async () => {
		const client = fakeClient("/work");
		let attempts = 0;
		const { pool } = harness({
			connectTimeoutMs: 500,
			connectAttemptMs: 30,
			connect: async (socketPath) => {
				attempts += 1;
				// The first attempt after the spawn never lands, the way a backlog
				// that nobody is accepting from never lands.
				if (attempts === 2) return new Promise<never>(() => undefined);
				if (attempts === 1) throw new Error("ENOENT");
				void socketPath;
				return client.client;
			},
		});

		const started = Date.now();
		const lease = await pool.acquire("/work", "s1");

		expect(lease.cwd).toBe("/work");
		// It got there by giving up on the hung attempt, not by waiting it out.
		expect(attempts).toBeGreaterThanOrEqual(3);
		expect(Date.now() - started).toBeLessThan(2_000);
	});

	test("a socket that never answers ends the wait rather than holding it", async () => {
		const { pool } = harness({
			connectTimeoutMs: 120,
			connectAttemptMs: 30,
			connect: async () => new Promise<never>(() => undefined),
		});

		const started = Date.now();
		await expect(pool.acquire("/work", "s1")).rejects.toMatchObject({
			code: "agent_unavailable",
		});
		// Bounded by the budget the pool was given, not by the attempt that hung.
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});

test.each(["subagent", "MCP task"])("restores %s activity before eviction", async (kind) => {
	const warm = fakeClient("/work/a", ["existing"]);
	const child = warm.sessions.get("existing");
	if (!child) throw new Error("missing warm child");
	if (kind === "subagent") child.backgroundAgentIds = ["background-child"];
	else child.backgroundMcpTaskCount = 1;
	const next = fakeClient("/work/b");
	const warmPath = socketPathFor("/work/a", "/tmp/mica-agent", "/tmp/mica-run/hosts");
	const { pool } = harness({
		maxHosts: 1,
		connect: async (path) => (path === warmPath ? warm.client : next.client),
	});
	await pool.acquire("/work/a", "existing");
	pool.markOpened("/work/a", "existing");
	await expect(pool.acquire("/work/b", "next")).rejects.toMatchObject({
		code: "capacity_exhausted",
	});
	expect(warm.closed).toBe(false);
	child.backgroundAgentIds = [];
	child.backgroundMcpTaskCount = 0;
	child.emit({
		type: "state",
		state: {
			sessionId: "existing",
			isStreaming: false,
			backgroundAgentIds: [],
			backgroundMcpTaskCount: 0,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			interruptMode: "immediate",
			autoCompactionEnabled: true,
			fastModeEnabled: false,
			fastModeActive: false,
			tokensPerSecond: null,
			messageCount: 0,
			queuedMessageCount: 0,
		},
	});
	await pool.acquire("/work/b", "next");
	expect(warm.closed).toBe(true);
});

test("reattached process exit releases admission after socket loss", async () => {
	const fake = fakeClient("/workspace/reattached", ["session"]);
	let alive = true;
	let exits = 0;
	const pool = new HostPool({
		agentDir: "/tmp/mica-reattached-test",
		connect: async () => fake.client,
		directoryExists: async () => true,
		processAlive: (pid) => {
			expect(pid).toBe(123);
			return alive;
		},
		admissionConnection: () => ({
			onAdmissionExit: () => {
				exits++;
			},
		}),
	});
	cleanups.push(() => pool.close());
	await pool.acquire("/workspace/reattached", "session");
	fake.triggerClosed();
	expect(exits).toBe(0);
	alive = false;
	await Bun.sleep(1100);
	expect(exits).toBe(1);
});

test("replacement PID owns a fresh admission generation and disposes the stale watcher", async () => {
	const cwd = "/workspace/replacement";
	const old = fakeClient(cwd, ["session"], 123);
	const replacement = fakeClient(cwd, ["session"], 456);
	let current = old;
	let oldAlive = true;
	const probes: number[] = [];
	const exits = [0, 0];
	let generation = 0;
	const pool = new HostPool({
		agentDir: "/tmp/mica-replacement-test",
		restartWindowMs: 0,
		connect: async () => current.client,
		directoryExists: async () => true,
		processAlive: (pid) => {
			probes.push(pid);
			return pid === 456 || oldAlive;
		},
		admissionConnection: () => {
			const index = generation++;
			return {
				onAdmissionExit: () => {
					exits[index] = (exits[index] ?? 0) + 1;
				},
			};
		},
	});
	cleanups.push(() => pool.close());
	await pool.acquire(cwd, "session");
	old.triggerClosed();
	current = replacement;
	await pool.acquire(cwd, "session");
	oldAlive = false;
	probes.length = 0;
	await Bun.sleep(1100);
	expect(exits).toEqual([1, 0]);
	expect(probes).toEqual([456]);
	await pool.close();
	probes.length = 0;
	await Bun.sleep(1100);
	expect(probes).toEqual([]);
});

test("same PID reconnection keeps one watcher and shutdown disposes it", async () => {
	const cwd = "/workspace/reconnection";
	const first = fakeClient(cwd, ["session"]);
	const second = fakeClient(cwd, ["session"]);
	let current = first;
	let probes = 0;
	const pool = new HostPool({
		agentDir: "/tmp/mica-reconnection-test",
		restartWindowMs: 0,
		connect: async () => current.client,
		directoryExists: async () => true,
		processAlive: () => {
			probes++;
			return true;
		},
	});
	cleanups.push(() => pool.close());
	await pool.acquire(cwd, "session");
	first.triggerClosed();
	current = second;
	await pool.acquire(cwd, "session");
	probes = 0;
	await Bun.sleep(1100);
	expect(probes).toBe(1);
	await pool.close();
	probes = 0;
	await Bun.sleep(1100);
	expect(probes).toBe(0);
});
