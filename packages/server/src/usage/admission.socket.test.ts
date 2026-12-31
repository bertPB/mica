import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRootBudget, requestAdmission } from "../../../agent-host/src/admission.ts";
import { connectHost } from "../../../agent-host/src/client.ts";
import type { HostRuntime } from "../../../agent-host/src/host.ts";
import { serveHost } from "../../../agent-host/src/socket-server.ts";
import { HOST_PROTOCOL_VERSION } from "../../../agent-host/src/wire.ts";
import { HostPool, socketPathFor } from "../sessions/host-pool.ts";
import { AdmissionCoordinator } from "./admission.ts";
import { admissionConnection } from "./admission-connection.ts";
import { RequestUsageStore } from "./requests.ts";

test("reconcile records unknown active requests explicitly", async () => {
	const directory = await mkdtemp(join(tmpdir(), "admission-reconcile-"));
	const usage = new RequestUsageStore({ agentDir: directory });
	const coordinator = new AdmissionCoordinator(usage);
	const connection = admissionConnection(coordinator, usage, async () => ({
		maxConcurrentRequests: 1,
	}));
	const logged = Promise.withResolvers<unknown[]>();
	const log = spyOn(console, "error").mockImplementation((...args) => logged.resolve(args));
	try {
		connection.onAdmission({ type: "admission.reconcile", requestIds: ["unknown"] }, () => {});
		const args = await logged.promise;
		expect(args[0]).toBe("Unrecognized active admission requests");
		expect(args[1]).toMatchObject({ requestIds: [expect.stringContaining(":unknown")] });
	} finally {
		log.mockRestore();
		await rm(directory, { recursive: true, force: true });
	}
});

test("reconnect adopts unknown streams before admitting new requests and releases on settlement", async () => {
	const directory = await mkdtemp(join(tmpdir(), "admission-adopt-"));
	const usage = new RequestUsageStore({ agentDir: directory });
	const coordinator = new AdmissionCoordinator(usage, { maxConcurrentRequests: 1 });
	const connection = admissionConnection(coordinator, usage, async () => ({
		maxConcurrentRequests: 1,
	}));
	try {
		connection.onAdmission(
			{
				type: "admission.reconcile",
				requestIds: ["unknown"],
				requests: [
					{
						requestId: "unknown",
						rootSessionId: "root",
						provider: "test",
						credentialFingerprint: "credential",
						modelId: "model",
						kind: "turn",
					},
				],
			} as Parameters<typeof connection.onAdmission>[0],
			() => {},
		);
		const waiting = Promise.withResolvers<string>();
		const next = coordinator.acquire(
			{
				requestId: "next",
				hostId: "other",
				rootSessionId: "other",
				provider: "test",
				credentialFingerprint: "credential",
				modelId: "model",
				maxOutputTokens: 1,
			},
			{ onWaiting: waiting.resolve },
		);
		expect(await waiting.promise).toContain("1 of 1");
		await usage.append({
			requestId: "settled",
			rootSessionId: "root",
			kind: "assistant",
			at: Date.now(),
			cost: 0,
			tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
		});
		connection.onAdmission(
			{ type: "admission.release", requestId: "unknown", usageRequestId: "settled" },
			() => {},
		);
		await (await next).release({
			requestId: "next",
			rootSessionId: "other",
			kind: "failed",
			at: Date.now(),
		});
		expect((await usage.readRootAggregate("root")).unknownUsageRequests).toBe(0);
	} finally {
		connection.onAdmissionExit();
		await rm(directory, { recursive: true, force: true });
	}
});
test("admission bypasses prompts, process exit releases, and waiting cancellation drains", async () => {
	const directory = await mkdtemp(join(tmpdir(), "admission-socket-"));
	const prompt = Promise.withResolvers<{ kind: "ok" }>();
	const started = Promise.withResolvers<void>();
	const runtime = {
		onPush: () => () => {},
		hello: () => ({
			protocolVersion: HOST_PROTOCOL_VERSION,
			pid: process.pid,
			cwd: directory,
			sessions: [],
		}),
		handle: () => {
			started.resolve();
			return prompt.promise;
		},
	} as unknown as HostRuntime;
	const socket = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
	const otherSocket = await serveHost({ runtime, socketPath: join(directory, "other.sock") });
	const usage = new RequestUsageStore({ agentDir: directory });
	const coordinator = new AdmissionCoordinator(usage, { maxConcurrentRequests: 1 });
	const waiting = Promise.withResolvers<void>();
	const states: Array<{ sessionId: string; status?: string; agentId?: string; reason?: string }> =
		[];
	const connections = new Map<string, ReturnType<typeof admissionConnection>>();
	const connect = (socketPath = socket.socketPath) => {
		const handlers = admissionConnection(
			coordinator,
			usage,
			async () => ({
				maxConcurrentRequests: 1,
			}),
			(sessionId, change) => states.push({ sessionId, ...change }),
		);
		connections.set(socketPath, handlers);
		return connectHost({
			socketPath,
			...handlers,
			onAdmission: (frame, reply) => {
				// These sockets model separate host processes, which do not share active requests.
				if (socketPath === otherSocket.socketPath && frame.type === "admission.reconcile")
					frame = { type: "admission.reconcile", requestIds: [], requests: [] };
				handlers.onAdmission(frame, (response) => {
					if (response.type === "admission.waiting") waiting.resolve();
					reply(response);
				});
			},
		});
	};
	const client = await connect();
	let otherClient: Awaited<ReturnType<typeof connect>> | undefined;
	const info = { rootSessionId: "root", provider: "test", modelId: "test", kind: "turn" as const };
	let active: Awaited<ReturnType<typeof requestAdmission>> | undefined;
	try {
		const running = client.session("s").send({ type: "session.prompt", text: "long" });
		void running.catch(() => undefined);
		await started.promise;
		active = await requestAdmission(info);
		otherClient = await connect(otherSocket.socketPath);
		const abort = new AbortController();
		const cancelled = requestAdmission({ ...info, agentId: "child" }, abort.signal);
		await waiting.promise;
		expect(states).toContainEqual(
			expect.objectContaining({
				sessionId: "root",
				agentId: "child",
				status: "waiting",
				reason: "Waiting: 1 of 1 requests in flight for test",
			}),
		);
		abort.abort();
		await expect(cancelled).rejects.toThrow("cancelled");
		const second = requestAdmission(info);
		void second.catch(() => undefined);
		await client.close();
		connections.get(socket.socketPath)?.onAdmissionExit();
		await expect(running).rejects.toThrow("disconnected");
		const permit = await second;
		permit.release();
		const next = await requestAdmission(info);
		next.release();
	} finally {
		active?.release();
		prompt.resolve({ kind: "ok" });
		await client.close();
		await otherClient?.close();
		await socket.stop();
		await otherSocket.stop();
		await rm(directory, { recursive: true, force: true });
	}
}, 10000);

test("automatic reconnect reconciles live and completed streams and reads trusted root accounting", async () => {
	const directory = await mkdtemp(join(tmpdir(), "admission-reconnect-"));
	const runtime = {
		onPush: () => () => {},
		hello: () => ({
			protocolVersion: HOST_PROTOCOL_VERSION,
			pid: process.pid,
			cwd: directory,
			sessions: [],
		}),
	} as unknown as HostRuntime;
	const socket = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
	const usage = new RequestUsageStore({ agentDir: directory });
	const coordinator = new AdmissionCoordinator(usage);
	let rootTokenLimit: number | undefined;
	const handlers = admissionConnection(coordinator, usage, async () => ({
		maxConcurrentRequests: 1,
		rootTokenLimit,
	}));
	let client = await connectHost({ socketPath: socket.socketPath, ...handlers });
	const info = { rootSessionId: "root", provider: "test", modelId: "test", kind: "turn" as const };
	try {
		const active = await requestAdmission(info);
		await client.close();
		const waiting = Promise.withResolvers<string>();
		const queued = coordinator.acquire(
			{
				requestId: "other",
				hostId: "other",
				rootSessionId: "other",
				provider: "test",
				modelId: "test",
				maxOutputTokens: 1,
			},
			{ onWaiting: waiting.resolve },
		);
		expect(await waiting.promise).toContain("disconnected host streams");
		client = await connectHost({ socketPath: socket.socketPath, ...handlers });
		expect(await readRootBudget("root")).toEqual({ total: null, spent: 0 });
		active.release();
		await (await queued).release({
			requestId: "other",
			rootSessionId: "other",
			kind: "failed",
			at: Date.now(),
		});
		const completed = await requestAdmission(info);
		await client.close();
		completed.release();
		client = await connectHost({ socketPath: socket.socketPath, ...handlers });
		const next = await requestAdmission(info);
		next.release();
		await usage.append({
			requestId: "past",
			rootSessionId: "root",
			kind: "assistant",
			at: Date.now(),
			tokens: { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, total: 12 },
		});
		rootTokenLimit = 100_000;
		expect(await readRootBudget("root")).toEqual({ total: 100_000, spent: 12 });
	} finally {
		await client.close();
		handlers.onAdmissionExit();
		await socket.stop();
		await rm(directory, { recursive: true, force: true });
	}
});

test("socket reconnect to a fresh coordinator reports metadata and blocks until settlement", async () => {
	const directory = await mkdtemp(join(tmpdir(), "admission-fresh-"));
	const runtime = {
		onPush: () => () => {},
		hello: () => ({
			protocolVersion: HOST_PROTOCOL_VERSION,
			pid: process.pid,
			cwd: directory,
			sessions: [],
		}),
	} as unknown as HostRuntime;
	const socket = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
	const usage = new RequestUsageStore({ agentDir: directory });
	const original = admissionConnection(new AdmissionCoordinator(usage), usage, async () => ({
		maxConcurrentRequests: 1,
	}));
	let client = await connectHost({ socketPath: socket.socketPath, ...original });
	const fresh = admissionConnection(new AdmissionCoordinator(usage), usage, async () => ({
		maxConcurrentRequests: 1,
	}));
	const info = {
		rootSessionId: "root",
		agentId: "child",
		provider: "test",
		modelId: "test",
		kind: "turn" as const,
		credentialFingerprint: "a".repeat(64),
		maxOutputTokens: 42,
		estimatedCost: 0.25,
	};
	let active: Awaited<ReturnType<typeof requestAdmission>> | undefined;
	try {
		active = await requestAdmission(info, undefined, "live-stream");
		await client.close();
		const reported = Promise.withResolvers<unknown>();
		const waiting = Promise.withResolvers<string>();
		client = await connectHost({
			socketPath: socket.socketPath,
			...fresh,
			onAdmission: (frame, reply) => {
				if (frame.type === "admission.reconcile") reported.resolve(frame);
				fresh.onAdmission(frame, (response) => {
					if (response.type === "admission.waiting") waiting.resolve(response.reason);
					reply(response);
				});
			},
		});
		expect(await reported.promise).toEqual({
			type: "admission.reconcile",
			requestIds: ["live-stream"],
			requests: [{ ...info, requestId: "live-stream" }],
		});
		const next = requestAdmission(info);
		expect(await waiting.promise).toContain("1 of 1");
		await usage.append({
			requestId: "settled",
			rootSessionId: "root",
			kind: "assistant",
			at: Date.now(),
			cost: 0,
			tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
		});
		active.release("settled");
		(await next).release();
		expect((await usage.readRootAggregate("root")).unknownUsageRequests).toBe(0);
	} finally {
		active?.release();
		await client.close();
		original.onAdmissionExit();
		fresh.onAdmissionExit();
		await socket.stop();
		await rm(directory, { recursive: true, force: true });
	}
}, 10000);

test("host pool process exit releases orphaned permits without waiting for grace", async () => {
	const directory = await mkdtemp(join(tmpdir(), "admission-process-"));
	const usage = new RequestUsageStore({ agentDir: directory });
	const coordinator = new AdmissionCoordinator(usage);
	const exited = Promise.withResolvers<number>();
	let socket: Awaited<ReturnType<typeof serveHost>> | undefined;
	const runtime = {
		onPush: () => () => {},
		hello: () => ({
			protocolVersion: HOST_PROTOCOL_VERSION,
			pid: process.pid,
			cwd: directory,
			sessions: [],
		}),
	} as unknown as HostRuntime;
	const pool = new HostPool({
		agentDir: directory,
		admissionConnection: () =>
			admissionConnection(coordinator, usage, async () => ({ maxConcurrentRequests: 1 })),
		spawn: async () => {
			socket = await serveHost({ runtime, socketPath: socketPathFor(directory, directory) });
			return { exited: exited.promise, kill: () => {} };
		},
	});
	try {
		const lease = await pool.acquire(directory);
		const active = await requestAdmission({
			rootSessionId: "root",
			provider: "test",
			modelId: "test",
			kind: "turn",
		});
		await lease.client.close();
		const waiting = Promise.withResolvers<string>();
		const queued = coordinator.acquire(
			{
				requestId: "next",
				hostId: "other",
				rootSessionId: "root",
				provider: "test",
				modelId: "test",
				maxOutputTokens: 1,
			},
			{ onWaiting: waiting.resolve },
		);
		expect(await waiting.promise).toContain("disconnected host streams");
		exited.resolve(0);
		await (await queued).release({
			requestId: "next",
			rootSessionId: "root",
			kind: "failed",
			at: Date.now(),
		});
		active.release();
	} finally {
		exited.resolve(0);
		await pool.close();
		await socket?.stop();
		await rm(directory, { recursive: true, force: true });
	}
});
