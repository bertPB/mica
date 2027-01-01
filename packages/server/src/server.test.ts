/**
 * Server tests.
 *
 * These start a real Bun server and a real `SessionStore` over real JSONL files on
 * disk, but never spawn an omp child — every test here exercises a read path or a
 * failure path, which is exactly where "no agent required" has to hold.
 */
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { toModelInfo } from "@mica/agent-host";
import type { HostClient, HostSessionClient } from "@mica/agent-host/client";
import type {
	ChatMessage,
	ClientCommand,
	DeviceIdentity,
	GlobalEvent,
	MessagePage,
	ModelCatalogResult,
	ModelInfo,
	SessionEvent,
	SessionState,
	SessionSummary,
	SkillListResult,
} from "@mica/protocol";
import {
	ArtifactListResultSchema,
	ArtifactPageResultSchema,
	ArtifactResultSchema,
	ArtifactRevokeResultSchema,
	ArtifactShareResultSchema,
	ArtifactSharesResultSchema,
	ClientCommandSchema,
	PROTOCOL_VERSION,
	ProjectSchema,
	TerminalInfoSchema,
} from "@mica/protocol";
import { ModelCatalog } from "./agent/catalog.ts";
import { fixtureModel } from "./agent/model-fixture.ts";

import { ApprovalBroker } from "./approvals/broker.ts";
import { ArtifactShares } from "./artifacts/shares.ts";
import { ArtifactStore } from "./artifacts/store.ts";
import { AskBroker } from "./asks/broker.ts";
import { DeviceAuthStore } from "./auth/device-store.ts";
import { isPcCommand } from "./auth/pc-only.ts";
import { type DispatchContext, dispatch, ModelCache, pageFromDisk } from "./dispatch.ts";
import { GitHubWatches } from "./github/watches.ts";
import { ClientHub, type ClientSocket, JOURNAL_LIMIT } from "./hub.ts";
import { PlanCoordinator } from "./plan/coordinator.ts";
import { UiPreferencesStore } from "./preferences/store.ts";
import {
	createMicaServer,
	deviceAuthDbPath,
	type MicaServer,
	SocketCommandQueue,
} from "./server.ts";
import { HostPool } from "./sessions/host-pool.ts";
import { SessionStore } from "./sessions/store.ts";
import { SessionSupervisor } from "./sessions/supervisor.ts";
import { listWorkspace } from "./sessions/workspace.ts";
import { SettingsStore } from "./settings/store.ts";
import type { TerminalProcess, TerminalProcessFactory } from "./terminal/pty.ts";

let root: string;
let sessionsRoot: string;
let server: MicaServer;
let serverCredential: string;

type TestDevice = { device: DeviceIdentity; credential: string };
function at<T>(items: readonly T[], index: number): T {
	const item = items[index];
	if (item === undefined) throw new Error(`no item at index ${index}`);
	return item;
}

async function createTestDevice(authDbPath: string, deviceName: string): Promise<TestDevice> {
	const auth = new DeviceAuthStore(authDbPath);
	try {
		const pairing = auth.createPairingCode();
		const result = auth.pair({ code: pairing.code, deviceName });
		if (!result.ok) throw new Error(`test device pairing failed: ${result.code}`);
		return { device: result.device, credential: result.credential };
	} finally {
		auth.close();
	}
}

type TestTerminal = TerminalProcess & {
	writes: string[];
	stopCount: number;
	killCount: number;
	push: (chunk: string) => void;
};

/**
 * A fake host session and a fake shell for one session.
 *
 * `emit` pushes a protocol event into the host session, the same way a real host would,
 * so a test can drive a turn without spawning anything.
 */
function sessionTestHarness(
	sessionId: string,
	cwd: string,
	promptStartsTurn = false,
): {
	terminalFactory: TerminalProcessFactory;
	hostPool: HostPool;
	current: () => TestTerminal | undefined;
	emit: (event: SessionEvent) => void;
	commands: Array<{ type: string }>;
} {
	let current: TestTerminal | undefined;
	const commands: Array<{ type: string }> = [];
	let state: SessionState = {
		sessionId,
		isStreaming: false,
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
	};
	const eventListeners = new Set<(event: SessionEvent, seq: number) => void>();
	const toolCallListeners = new Set<
		(call: { callId: string; name: string; arguments: unknown }) => void
	>();
	const approvalListeners = new Set<
		(request: { requestId: string; toolName: string; input: unknown }) => void
	>();
	const goneListeners = new Set<(reason: string) => void>();
	const gapListeners = new Set<
		(gap: { sessionKey: string; expected: number; received: number }) => void
	>();

	/*
	 * The test host only exercises the state/tool setup responses. The remaining commands
	 * return an acknowledgement because these tests drive events directly.
	 */
	const session = {
		open: async (options: { sessionPath?: string }) => {
			if (options.sessionPath !== undefined) state = { ...state, sessionPath: options.sessionPath };
			return { state };
		},
		send: async (command: { type: string; hostTools?: Array<{ name: string }> }) => {
			commands.push(command);
			if (command.type === "session.prompt" && promptStartsTurn) {
				state = { ...state, isStreaming: true };
				for (const listener of eventListeners) listener({ type: "agent.start" }, 0);
			}
			if (command.type === "session.state") return { kind: "state", state };
			if (command.type === "session.deliverGitHubWatch")
				return { kind: "githubWatchDelivery", state: "settled" };
			if (command.type === "session.setHostTools") {
				return { kind: "toolNames", names: command.hostTools?.map((tool) => tool.name) ?? [] };
			}
			return { kind: "ok" };
		},
		onEvent: (listener: (event: SessionEvent, seq: number) => void) => {
			eventListeners.add(listener);
			return () => eventListeners.delete(listener);
		},
		onToolCall: (
			listener: (call: { callId: string; name: string; arguments: unknown }) => void,
		) => {
			toolCallListeners.add(listener);
			return () => toolCallListeners.delete(listener);
		},
		onApproval: (
			listener: (request: { requestId: string; toolName: string; input: unknown }) => void,
		) => {
			approvalListeners.add(listener);
			return () => approvalListeners.delete(listener);
		},
		onGone: (listener: (reason: string) => void) => {
			goneListeners.add(listener);
			return () => goneListeners.delete(listener);
		},
		onGap: (
			listener: (gap: { sessionKey: string; expected: number; received: number }) => void,
		) => {
			gapListeners.add(listener);
			return () => gapListeners.delete(listener);
		},
		resolveToolCall: async (_callId: string, _output: string, _isError?: boolean) => undefined,
		resolveApproval: async (_requestId: string, _allow: boolean, _reason?: string) => undefined,
		close: async () => undefined,
	} as unknown as HostSessionClient;
	const client = {
		connect: async () => ({
			protocolVersion: 1,
			pid: 4_321,
			cwd,
			sessions: [sessionId],
		}),
		session: (_key: string) => session,
		close: async () => undefined,
		onClosed: (_listener: (reason: string) => void) => () => undefined,
	} as unknown as HostClient;
	const hostPool = new HostPool({
		agentDir: join(root, `host-agent-${sessionId}`),
		runDir: join(root, "host-run"),
		connect: async () => client,
		spawn: () => {
			throw new Error("test host should not spawn");
		},
		// Fake connect and spawn, so the session directories here are names only.
		directoryExists: async () => true,
	});
	const terminalFactory: TerminalProcessFactory = async (options) => {
		let resolveExit!: (result: { exitCode?: number; cancelled: boolean }) => void;
		let settled = false;
		const exited = new Promise<{ exitCode?: number; cancelled: boolean }>((resolve) => {
			resolveExit = resolve;
		});
		const settle = (result: { exitCode?: number; cancelled: boolean }) => {
			if (settled) return;
			settled = true;
			resolveExit(result);
		};
		const terminal = {
			pid: 4_321,
			shell: "/bin/fake-shell",
			writes: [] as string[],
			stopCount: 0,
			killCount: 0,
			write(data: string) {
				terminal.writes.push(data);
			},
			resize: (_cols: number, _rows: number) => undefined,
			kill() {
				terminal.killCount += 1;
				settle({ cancelled: true });
			},
			stop: async () => {
				terminal.stopCount += 1;
				settle({ exitCode: 0, cancelled: false });
			},
			exited,
			push: options.onChunk,
		} satisfies TestTerminal;
		current = terminal;
		return terminal;
	};
	return {
		terminalFactory,
		commands,
		hostPool,
		current: () => current,
		emit: (event) => {
			for (const listener of eventListeners) listener(event, 0);
		},
	};
}
function failingHostPool(agentDir: string): HostPool {
	return new HostPool({
		agentDir,
		runDir: join(agentDir, "run"),
		connectTimeoutMs: 1,
		connect: async () => {
			throw new Error("test host is unavailable");
		},
		spawn: () => {
			throw new Error("test host cannot spawn");
		},
		/*
		 * The directory is present and the host still cannot start. That is the
		 * subject here: a spawn failure, not a conversation whose directory was
		 * deleted, which is a different refusal with a different message.
		 */
		directoryExists: async () => true,
	});
}

function apiFetch(
	url: string,
	init?: RequestInit,
	credential: string = serverCredential,
): Promise<Response> {
	const headers = new Headers(init?.headers);
	headers.set("authorization", `Bearer ${credential}`);
	return fetch(url, { ...init, headers });
}

/**
 * A minimal but real omp session file: one user turn, one assistant reply.
 *
 * `version` is not decoration. Every transcript on disk carries it, and without
 * it base Pi's migration treats the file as ancient and renumbers every entry
 * id, which is a thing no real file experiences.
 */
function sessionJsonl(sessionId: string, cwd: string): string {
	return [
		JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			timestamp: "2026-08-05T00:00:00.000Z",
			cwd,
		}),
		JSON.stringify({
			type: "model_change",
			id: "model-1",
			parentId: null,
			timestamp: "2026-08-05T00:00:00.500Z",
			model: "anthropic/claude-sonnet-5",
			role: "default",
		}),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: "model-1",
			message: { role: "user", content: [{ type: "text", text: "hello there" }], timestamp: 1 },
		}),
		JSON.stringify({
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-08-05T00:00:02.000Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hi back" }],
				timestamp: 2,
				api: "anthropic",
				provider: "anthropic",
				model: "claude-sonnet-5",
				usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 7 },
				stopReason: "stop",
			},
		}),
		"",
	].join("\n");
}

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "mica-test-"));
	sessionsRoot = join(root, "sessions");
	const projectDir = join(sessionsRoot, "-work-a");
	await mkdir(projectDir, { recursive: true });
	await writeFile(
		join(projectDir, "2026-08-05T00-00-00-000Z_sess-one.jsonl"),
		sessionJsonl("sess-one", "/work/a"),
	);

	const agentDir = join(root, "agent");
	const authDbPath = deviceAuthDbPath(agentDir);
	const device = await createTestDevice(authDbPath, "server test");
	serverCredential = device.credential;
	const previous = process.env.MICA_TUNNEL_SPIKE;
	process.env.MICA_TUNNEL_SPIKE = "1";
	server = await createMicaServer({
		port: 0,
		sessionsRoot,
		agentDir,
		serverStateDir: agentDir,
		hostPool: failingHostPool(agentDir),
		authDbPath,
		log: () => undefined,
	});
	if (previous === undefined) delete process.env.MICA_TUNNEL_SPIKE;
	else process.env.MICA_TUNNEL_SPIKE = previous;
});

afterAll(async () => {
	await server?.stop();
	if (root) await rm(root, { recursive: true, force: true });
});

describe("health", () => {
	test("reports the minimal protocol health payload", async () => {
		const response = await fetch(`${server.url}/api/health`);
		expect(response.status).toBe(200);
		const body = (await response.json()) as Record<string, unknown>;
		expect(body).toEqual({ ok: true, protocolVersion: PROTOCOL_VERSION });
	});

	test("binds loopback by default", () => {
		expect(server.hostname).toBe("127.0.0.1");
	});
});

describe("session listing", () => {
	test("lists sessions read off disk with no agent attached", async () => {
		const response = await apiFetch(`${server.url}/api/sessions`);
		expect(response.status).toBe(200);

		const body = (await response.json()) as {
			sessions: Array<Record<string, unknown>>;
			skippedProjects: number;
			streamingSessionIds: string[];
		};
		expect(body.skippedProjects).toBe(0);
		expect(body.streamingSessionIds).toEqual([]);
		expect(body.sessions).toHaveLength(1);
		expect(body.sessions[0]).toMatchObject({ id: "sess-one", cwd: "/work/a", messageCount: 2 });
	});

	test("filters by cwd", async () => {
		const match = await apiFetch(`${server.url}/api/sessions?cwd=${encodeURIComponent("/work/a")}`);
		expect(((await match.json()) as { sessions: unknown[] }).sessions).toHaveLength(1);

		const miss = await apiFetch(`${server.url}/api/sessions?cwd=${encodeURIComponent("/nowhere")}`);
		expect(((await miss.json()) as { sessions: unknown[] }).sessions).toHaveLength(0);
	});

	test("a missing sessions root reads as empty, not as an error", async () => {
		const store = new SessionStore({ sessionsRoot: join(root, "does-not-exist") });
		await expect(store.list()).resolves.toEqual({ sessions: [], skippedProjects: 0 });
	});
});

describe("file uploads", () => {
	let uploadRoot: string;
	let uploadProject: string;
	let uploadServer: MicaServer;
	let uploadCredential: string;
	const uploadSessionId = "upload-session";

	beforeAll(async () => {
		uploadRoot = await mkdtemp(join(tmpdir(), "mica-upload-server-"));
		const uploadSessionsRoot = join(uploadRoot, "sessions");
		uploadProject = join(uploadRoot, "project");
		const projectSessions = join(uploadSessionsRoot, "project");
		await mkdir(uploadProject, { recursive: true });
		await mkdir(projectSessions, { recursive: true });
		await writeFile(
			join(projectSessions, "2026-08-05T00-00-00-000Z_upload.jsonl"),
			sessionJsonl(uploadSessionId, uploadProject),
		);

		const agentDir = join(uploadRoot, "agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const device = await createTestDevice(authDbPath, "upload test");
		uploadCredential = device.credential;
		uploadServer = await createMicaServer({
			port: 0,
			sessionsRoot: uploadSessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
		});
	});

	afterAll(async () => {
		await uploadServer?.stop();
		if (uploadRoot) await rm(uploadRoot, { recursive: true, force: true });
	});

	function uploadUrl(name: string, overwrite = false): string {
		const query = new URLSearchParams({ name });
		if (overwrite) query.set("overwrite", "1");
		return `${uploadServer.url}/api/sessions/${uploadSessionId}/files?${query}`;
	}

	test("writes the request body to the session project directory", async () => {
		const response = await apiFetch(
			uploadUrl("hello.txt"),
			{
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: "hello",
			},
			uploadCredential,
		);
		expect(response.status).toBe(201);
		expect(await response.json()).toMatchObject({
			name: "hello.txt",
			path: join(uploadProject, "hello.txt"),
			kind: "file",
			size: 5,
		});
		expect(await readFile(join(uploadProject, "hello.txt"), "utf8")).toBe("hello");
	});

	test("does not mutate files through GET", async () => {
		const path = join(uploadProject, "method.txt");
		await writeFile(path, "keep");
		const response = await apiFetch(
			uploadUrl("method.txt", true),
			{ method: "GET" },
			uploadCredential,
		);
		expect(response.status).toBe(405);
		expect(await readFile(path, "utf8")).toBe("keep");
	});

	test("requires confirmation before replacing an existing file", async () => {
		const path = join(uploadProject, "replace.txt");
		await writeFile(path, "old");

		const conflict = await apiFetch(
			uploadUrl("replace.txt"),
			{ method: "POST", body: "new" },
			uploadCredential,
		);
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toMatchObject({
			error: { code: "confirmation_required" },
		});
		expect(await readFile(path, "utf8")).toBe("old");

		const replaced = await apiFetch(
			uploadUrl("replace.txt", true),
			{ method: "POST", body: "new" },
			uploadCredential,
		);
		expect(replaced.status).toBe(201);
		expect(await readFile(path, "utf8")).toBe("new");
	});

	test("requires authentication and supports an allowed browser origin", async () => {
		const unauthenticated = await fetch(uploadUrl("no-auth.txt"), {
			method: "POST",
			body: "no",
		});
		expect(unauthenticated.status).toBe(401);

		const origin = `http://127.0.0.1:${uploadServer.port}`;
		const preflight = await fetch(uploadUrl("cors.txt"), {
			method: "OPTIONS",
			headers: {
				origin,
				"access-control-request-method": "POST",
				"access-control-request-headers": "authorization, content-type",
			},
		});
		expect(preflight.status).toBe(204);
		expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);

		const denied = await apiFetch(
			uploadUrl("denied.txt"),
			{ method: "POST", headers: { origin: "https://evil.example" }, body: "denied" },
			uploadCredential,
		);
		expect(denied.status).toBe(403);
	});
});

describe("provider usage reads", () => {
	test("reads and writes directory settings without attaching, then invalidates detached data", async () => {
		const cwd = join(root, "new-session-settings");
		await mkdir(cwd, { recursive: true });
		const settings = new SettingsStore({ agentDir: join(root, "settings-agent") });
		let attachCalls = 0;
		let closeCalls = 0;
		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => [],
				refresh: async () => undefined,
				close: () => {
					closeCalls += 1;
				},
			}),
		});
		const models = new ModelCache();
		models.set("stale-session", [{ provider: "openai", id: "gpt-5.6", thinkingLevels: [] }]);
		const context = {
			store: {},
			supervisor: {
				get: () => null,
				liveSessions: () => [],
				attach: async () => {
					attachCalls += 1;
					throw new Error("directory settings must not attach");
				},
			},
			hub: {},
			approvals: {},
			settings,
			models,
			catalog,
		} as unknown as DispatchContext;

		try {
			// Seed a detached runtime so the settings write proves catalog invalidation.
			await catalog.listDetached({ waitForRefresh: true });
			const initial = (await dispatch({ command: "getSettingsForDirectory", cwd }, context)) as {
				files: { project: string; projectExists: boolean };
			};
			expect(initial.files).toMatchObject({
				project: settings.projectPath(cwd),
				projectExists: false,
			});

			const updated = (await dispatch(
				{
					command: "setSettingForDirectory",
					cwd,
					scope: "project",
					key: "steeringMode",
					value: "all",
				},
				context,
			)) as {
				values: Array<{
					key: string;
					project?: unknown;
					effective?: unknown;
					source: string;
				}>;
			};
			expect(updated.values.find((value) => value.key === "steeringMode")).toMatchObject({
				project: "all",
				effective: "all",
				source: "project",
			});
			expect(await settings.read(settings.projectPath(cwd))).toMatchObject({
				steeringMode: "all",
			});
			expect(models.get("stale-session")).toBeNull();
			expect(closeCalls).toBe(1);
			expect(attachCalls).toBe(0);
		} finally {
			await catalog.close();
		}
	});
	test("new Chat settings stay separate from the last Code project", async () => {
		const agentDir = join(root, "chat-settings-agent");
		const codeCwd = join(root, "last-code-project");
		const chatCwd = join(agentDir, ".mica", "chat");
		const settings = new SettingsStore({ agentDir });
		await settings.write(settings.projectPath(codeCwd), "steeringMode", "one-at-a-time");
		const models = new ModelCache();
		models.set("stale", [{ provider: "openai", id: "gpt-5.6", thinkingLevels: [] }]);
		let invalidations = 0;
		const context = {
			agentDir,
			settings,
			models,
			catalog: {
				invalidate: () => {
					invalidations += 1;
				},
			},
		} as unknown as DispatchContext;
		const read = (cwd?: string) =>
			dispatch({ command: "getSettingsForDirectory", experience: "chat", cwd }, context);
		expect(await read()).toMatchObject({ files: { project: settings.projectPath(chatCwd) } });
		expect(await read(codeCwd)).toMatchObject({
			files: { project: settings.projectPath(chatCwd) },
		});
		const updated = await dispatch(
			{
				command: "setSettingForDirectory",
				experience: "chat",
				cwd: codeCwd,
				scope: "project",
				key: "steeringMode",
				value: "all",
			},
			context,
		);
		expect(updated).toMatchObject({ files: { project: settings.projectPath(chatCwd) } });
		expect(await settings.read(settings.projectPath(chatCwd))).toMatchObject({
			steeringMode: "all",
		});
		expect(await settings.read(settings.projectPath(codeCwd))).toMatchObject({
			steeringMode: "one-at-a-time",
		});
		expect(models.get("stale")).toBeNull();
		expect(invalidations).toBe(1);
		await dispatch(
			{
				command: "setSettingForDirectory",
				experience: "chat",
				scope: "global",
				key: "steeringMode",
				value: "all",
			},
			context,
		);
		expect(await settings.read(settings.pathFor("global", codeCwd))).toMatchObject({
			steeringMode: "all",
		});
	});
	test("Chat skills are created and listed in Chat's own folder", async () => {
		const agentDir = join(root, "chat-skills-agent");
		const context = { agentDir } as unknown as DispatchContext;
		const content = '---\ndescription: "Plan trips"\n---\n\nBody';
		const saved = (await dispatch(
			{
				command: "saveSkillForDirectory",
				experience: "chat",
				scope: "project",
				content,
				target: { type: "create", name: "trips" },
			},
			context,
		)) as { path: string };
		expect(saved.path).toBe(join(agentDir, ".mica", "chat", ".pi", "skills", "trips", "SKILL.md"));
		const listed = (await dispatch(
			{ command: "listSkillsForDirectory", experience: "chat" },
			context,
		)) as SkillListResult;
		expect(listed.skills).toContainEqual(
			expect.objectContaining({ name: "trips", scope: "project", editable: true }),
		);
		await expect(
			dispatch(
				{ command: "readSkillForDirectory", experience: "chat", scope: "global", path: saved.path },
				context,
			),
		).rejects.toThrow("Chat skills use project scope");
	});
});

describe("history reads", () => {
	test("returns messages from disk without spawning an agent", async () => {
		const response = await apiFetch(`${server.url}/api/sessions/sess-one/messages`);
		expect(response.status).toBe(200);

		const page = (await response.json()) as {
			messages: Array<Record<string, unknown>>;
			totalMessages: number;
			persistedModel: { provider: string; id: string } | null;
			revision: string;
			sequence: number;
		};
		expect(page.revision).toEqual(expect.any(String));
		expect(page.sequence).toBe(0);
		expect(page.persistedModel).toEqual({ provider: "anthropic", id: "claude-sonnet-5" });
		expect(page.totalMessages).toBe(2);
		expect(page.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
		expect(page.messages[0]).toMatchObject({ id: "msg:0", index: 0 });

		// A read must not attach a child.
		expect(await (await fetch(`${server.url}/api/health`)).json()).toEqual({
			ok: true,
			protocolVersion: PROTOCOL_VERSION,
		});
	});

	test("recovers the active branch's default selector and ignores fallback entries", async () => {
		const path = join(root, "branch-model.jsonl");
		await writeFile(
			path,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "branch-model",
					timestamp: "2026-08-05T00:00:00.000Z",
					cwd: "/work/a",
				}),
				JSON.stringify({
					type: "model_change",
					id: "model-1",
					parentId: null,
					timestamp: "2026-08-05T00:00:00.100Z",
					model: "openai/gpt-5.5",
				}),
				JSON.stringify({
					type: "message",
					id: "turn-1",
					parentId: "model-1",
					timestamp: "2026-08-05T00:00:00.200Z",
					message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
				}),
				JSON.stringify({
					type: "model_change",
					id: "abandoned-model",
					parentId: "turn-1",
					timestamp: "2026-08-05T00:00:00.300Z",
					model: "anthropic/claude-sonnet-5",
				}),
				JSON.stringify({
					type: "model_change",
					id: "current-model",
					parentId: "turn-1",
					timestamp: "2026-08-05T00:00:00.400Z",
					model: "openai/gpt-5.6",
				}),
				JSON.stringify({
					type: "model_change",
					id: "fallback-model",
					parentId: "current-model",
					timestamp: "2026-08-05T00:00:00.500Z",
					model: "anthropic/claude-haiku-4-5",
					role: "fallback",
				}),
				"",
			].join("\n"),
		);

		await expect(new SessionStore().readPersistedModel(path)).resolves.toEqual({
			provider: "openai",
			id: "gpt-5.6",
		});
		await expect(new SessionStore().readModelChanges(path)).resolves.toContainEqual(
			expect.objectContaining({
				to: { provider: "anthropic", id: "claude-haiku-4-5" },
				actor: "auto",
			}),
		);
	});

	/*
	 * The shape the agent host actually writes. omp put one
	 * `provider/id` selector in `model`; base Pi puts `provider` and `modelId` in
	 * separate fields. The store read only omp's, so a reopened session came back
	 * with no model at all while its transcript recorded four switches.
	 */
	test("recovers the model from base Pi's provider and modelId fields", async () => {
		const path = join(root, "base-model.jsonl");
		await writeFile(
			path,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "base-model",
					timestamp: "2026-09-03T00:00:00.000Z",
					cwd: "/work/a",
				}),
				JSON.stringify({
					type: "model_change",
					id: "model-1",
					parentId: null,
					timestamp: "2026-09-03T00:00:00.100Z",
					provider: "openai-codex",
					modelId: "gpt-5.6-luna",
				}),
				JSON.stringify({
					type: "message",
					id: "turn-1",
					parentId: "model-1",
					timestamp: "2026-09-03T00:00:00.200Z",
					message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
				}),
				JSON.stringify({
					type: "model_change",
					id: "model-2",
					parentId: "turn-1",
					timestamp: "2026-09-03T00:00:00.300Z",
					provider: "openai-codex",
					modelId: "gpt-5.3-codex-spark",
				}),
				"",
			].join("\n"),
		);

		await expect(new SessionStore().readPersistedModel(path)).resolves.toEqual({
			provider: "openai-codex",
			id: "gpt-5.3-codex-spark",
		});
		await expect(new SessionStore().readModelChanges(path)).resolves.toContainEqual(
			expect.objectContaining({
				from: { provider: "openai-codex", id: "gpt-5.6-luna" },
				to: { provider: "openai-codex", id: "gpt-5.3-codex-spark" },
			}),
		);
	});

	test("assistant usage is normalized onto our token shape", async () => {
		const response = await apiFetch(`${server.url}/api/sessions/sess-one/messages`);
		const page = (await response.json()) as { messages: Array<Record<string, unknown>> };
		const assistant = page.messages.find((message) => message.role === "assistant");
		expect(assistant?.usage).toMatchObject({ input: 5, output: 2, total: 7 });
	});

	test("an unknown session is a 404 with a coded error, not an empty 200", async () => {
		const response = await apiFetch(`${server.url}/api/sessions/nope/messages`);
		expect(response.status).toBe(404);
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe("session_not_found");
	});

	test("a non-integer limit is rejected", async () => {
		const response = await apiFetch(`${server.url}/api/sessions/sess-one/messages?limit=abc`);
		expect(response.status).toBe(400);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
			"invalid_request",
		);
	});

	test("a malformed `before` is rejected rather than silently ignored", async () => {
		// Silently dropping it would return the newest window while the client
		// believed it was walking backwards, looping forever on the same messages.
		for (const value of ["garbage", "-1", "1.5"]) {
			const response = await apiFetch(
				`${server.url}/api/sessions/sess-one/messages?before=${value}`,
			);
			expect(response.status).toBe(400);
			expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
				"invalid_request",
			);
		}
	});

	test("`before` walks backwards over a real session file", async () => {
		const newest = await apiFetch(`${server.url}/api/sessions/sess-one/messages?limit=1`);
		const newestPage = (await newest.json()) as {
			messages: Array<{ index: number }>;
			hasOlder: boolean;
		};
		expect(newestPage.messages.map((m) => m.index)).toEqual([0, 1]);
		expect(newestPage.hasOlder).toBe(false);

		const older = await apiFetch(`${server.url}/api/sessions/sess-one/messages?before=1&limit=1`);
		const olderPage = (await older.json()) as {
			messages: Array<{ index: number }>;
			hasOlder: boolean;
		};
		expect(olderPage.messages.map((m) => m.index)).toEqual([0]);
		expect(olderPage.hasOlder).toBe(false);
	});
});

describe("state reads on a detached session", () => {
	test("state is refused rather than synthesized as idle", async () => {
		// Synthesizing "idle" here is the bug this guards: a UI would report a
		// session as finished when nothing is actually known about it.
		const response = await apiFetch(`${server.url}/api/sessions/sess-one/state`);
		expect(response.status).toBe(409);
		expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
			"session_not_attached",
		);
	});
});

describe("routing", () => {
	test("unknown paths 404 and non-GET is rejected", async () => {
		const unknown = await apiFetch(`${server.url}/api/nope`);
		expect(unknown.status).toBe(404);
		await unknown.text();
		const method = await apiFetch(`${server.url}/api/sessions`, { method: "POST" });
		expect(method.status).toBe(405);
		await method.text();
	});
	test("a request that fails unexpectedly shows nothing of the server", async () => {
		const response = await apiFetch(`${server.url}/api/sessions/%ff/state`);
		expect(response.status).toBe(500);
		const body = await response.text();
		expect(body).not.toContain("server.ts");
		expect(body).not.toContain(process.cwd());
	});
	test("protected reads reject missing credentials", async () => {
		const response = await fetch(`${server.url}/api/sessions`);
		expect(response.status).toBe(401);
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe("unauthorized");
	});
});
test("artifact catalog rejects partial session enumeration", async () => {
	let called = false;
	const context = {
		store: { list: async () => ({ sessions: [], skippedProjects: 1 }) },
		artifacts: {
			listAll: async () => {
				called = true;
				return [];
			},
		},
	} as unknown as DispatchContext;
	await expect(dispatch({ command: "listAllArtifacts" }, context)).rejects.toThrow(
		"Could not list artifacts from 1 session directories",
	);
	expect(called).toBe(false);
});

describe("service command authorization", () => {
	test("session-scoped service commands require a subscribed socket", async () => {
		const socket: ClientSocket = { send: () => undefined };
		const hub = new ClientHub();
		hub.add(socket);
		const context = { hub, socket } as unknown as DispatchContext;
		const commands: ClientCommand[] = [
			{
				command: "saveServiceDefinition",
				sessionId: "session-a",
				definition: {
					name: "web",
					command: "bun run dev",
				},
			},
			{
				command: "deleteServiceDefinition",
				sessionId: "session-a",
				definitionId: "550e8400-e29b-41d4-a716-446655440000",
			},
			{
				command: "startService",
				sessionId: "session-a",
				definitionId: "550e8400-e29b-41d4-a716-446655440000",
			},
			{ command: "stopService", sessionId: "session-a", serviceId: "service-a" },
			{ command: "restartService", sessionId: "session-a", serviceId: "service-a" },
		];
		for (const command of commands) {
			await expect(dispatch(command, context)).rejects.toMatchObject({ code: "invalid_request" });
		}
	});
});

describe("new-session state replay", () => {
	test("newSession validates the selected checkout against its original repository", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-selected-checkout-"));
		const repoRoot = join(root, "repo");
		const cwd = join(root, "checkout");
		const git = (...args: string[]) => {
			const result = Bun.spawnSync(["git", ...args], { cwd: root });
			if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		};
		const started: string[] = [];
		const context = {
			supervisor: {
				createSession: async (
					path: string,
					_parent: unknown,
					_experience: unknown,
					_target: unknown,
					ownsCheckout: boolean,
				) => {
					expect(ownsCheckout).toBe(true);
					started.push(path);
				},
			},
		} as unknown as DispatchContext;
		const command = { command: "newSession", cwd, repoRoot, ownsCheckout: true } as const;
		const initRepo = () => {
			git("init", "-b", "main", repoRoot);
			git(
				"-C",
				repoRoot,
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"--allow-empty",
				"-m",
				"initial",
			);
		};
		try {
			initRepo();
			git("-C", repoRoot, "worktree", "add", "--detach", cwd);
			await dispatch(command, context);
			await rm(cwd, { recursive: true });
			git("init", cwd);
			await expect(dispatch(command, context)).rejects.toMatchObject({ code: "invalid_request" });
			expect(started).toEqual([cwd]);

			const listing = await listWorkspace(repoRoot, async () => 0);
			if (listing.status !== "repo" || !listing.repositoryId) {
				throw new Error("Expected a repository identity");
			}
			const primaryCommand = { ...command, cwd: repoRoot, repositoryId: listing.repositoryId };
			await dispatch(primaryCommand, context);
			await rename(repoRoot, join(root, "original"));
			initRepo();
			await expect(dispatch(primaryCommand, context)).rejects.toMatchObject({
				code: "invalid_request",
			});
			expect(started).toEqual([cwd, repoRoot]);

			const create = {
				command: "createWorktree",
				cwd: repoRoot,
				name: "draft-branch",
				baseBranch: "main",
			} as const;
			await expect(
				dispatch({ ...create, repositoryId: listing.repositoryId }, context),
			).rejects.toMatchObject({
				code: "invalid_request",
				message: "the session repository has changed",
			});
			await expect(dispatch(create, context)).resolves.toMatchObject({ branch: create.name });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("sends the live model after subscribing the creating socket", async () => {
		const sent: string[] = [];
		const socket: ClientSocket = { send: (data) => sent.push(data) };
		const hub = new ClientHub();
		hub.add(socket);
		const state = {
			sessionId: "created",
			model: { provider: "openai", id: "gpt-5.6" },
			isStreaming: false,
		};
		const context = {
			store: {},
			supervisor: {
				createSession: async () => ({ sessionId: "created", path: "/sessions/p/created.jsonl" }),
				get: (sessionId: string) =>
					sessionId === "created" ? { getState: async () => state } : null,
				noteWatchers: () => {},
			},
			hub,
			approvals: {},
			settings: {},
			models: new ModelCache(),
			socket,
		} as unknown as DispatchContext;

		await expect(dispatch({ command: "newSession", cwd: "/work/a" }, context)).resolves.toEqual({
			sessionId: "created",
			path: "/sessions/p/created.jsonl",
		});
		expect(sent.map((frame) => JSON.parse(frame))).toContainEqual(
			expect.objectContaining({
				kind: "session-event",
				sessionId: "created",
				event: { type: "state", state },
			}),
		);
	});
});
describe("live execution plan", () => {
	test("reads the plan from a live session before its transcript exists", async () => {
		const live: SessionSummary = {
			id: "execution",
			path: "/sessions/p/execution.jsonl",
			cwd: "/work/a",
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		};
		const context = {
			store: {
				find: async () => null,
				readExecutionPlan: async (path: string) =>
					path === live.path ? { planFilePath: "local://PLAN.md", content: "# Approved\n" } : null,
			},
			supervisor: { liveSessions: () => [live] },
			plan: new PlanCoordinator({
				onSessionEvent: () => undefined,
			}),
			asks: new AskBroker({
				onSessionEvent: () => undefined,
			}),
		} as unknown as DispatchContext;

		await expect(
			dispatch({ command: "getPlan", sessionId: "execution" }, context),
		).resolves.toEqual({
			mode: "none",
			content: "# Approved\n",
		});
	});
});

describe("plan execution admission", () => {
	for (const blockedAt of ["checkpoint", "model roles"] as const) {
		test(`Start cannot overtake a prompt waiting on ${blockedAt}`, async () => {
			const sessionId = `plan-race-${blockedAt}`;
			const directory = await mkdtemp(join(tmpdir(), "mica-plan-admission-"));
			const host = sessionTestHarness(sessionId, directory, true);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const plan = new PlanCoordinator({ onSessionEvent: () => undefined });
			let blockRoles = false;
			const summary: SessionSummary = {
				id: sessionId,
				path: join(directory, "session.jsonl"),
				cwd: directory,
				createdAt: 0,
				modifiedAt: 0,
				messageCount: 0,
				sizeBytes: 0,
			};
			const supervisor = new SessionSupervisor({
				agentDir: join(directory, "agent"),
				hostPool: host.hostPool,
				store: {
					find: async () => summary,
					findByPath: async () => null,
					isWritable: () => true,
				} as unknown as SessionStore,
				plan,
				asks: new AskBroker({ onSessionEvent: () => undefined }),
				approvals: new ApprovalBroker({ onSessionEvent: () => undefined, hasWatchers: () => true }),
				onSessionEvent: () => undefined,
				onGlobalEvent: () => undefined,
				getModelRoles: async () => {
					if (blockRoles) {
						entered.resolve();
						await release.promise;
					}
					return [];
				},
			});
			const context = { supervisor, plan } as unknown as DispatchContext;
			try {
				await supervisor.attach(sessionId);
				await supervisor.setPlanMode(sessionId, "plan");
				const draft = plan.publishDraft({
					sessionId,
					title: "Draft",
					planContent: "# Investigate",
				});
				if (!draft) throw new Error("missing draft");
				if (blockedAt === "checkpoint") {
					supervisor.captureBeforePrompt = async () => {
						entered.resolve();
						await release.promise;
					};
				} else blockRoles = true;
				const prompting = dispatch(
					{ command: "prompt", sessionId, text: "Compare alternatives" },
					context,
				);
				await entered.promise;
				const starting = dispatch(
					{
						command: "resolvePlanApproval",
						sessionId,
						approvalId: draft.approvalId,
						decision: { decision: "approve" },
					},
					context,
				).catch((error: unknown) => error);
				await dispatch({ command: "abort", sessionId }, context);
				expect(host.commands.find((command) => command.type === "session.abort")).toMatchObject({
					continueQueue: true,
				});
				expect(host.commands.some((command) => command.type === "session.prompt")).toBe(false);
				expect(plan.getPendingApproval(sessionId)).toEqual(draft);
				release.resolve();
				await prompting;
				expect(await starting).toMatchObject({ code: "invalid_state" });
				expect(plan.getPendingApproval(sessionId)).toEqual(draft);
				expect(host.commands.filter((command) => command.type === "session.prompt")).toHaveLength(
					1,
				);
			} finally {
				release.resolve();
				await supervisor.stopAll();
				await rm(directory, { recursive: true, force: true });
			}
		});
	}

	test("concurrent Start requests submit the reviewed draft only once", async () => {
		const sessionId = "plan-double-start";
		const directory = await mkdtemp(join(tmpdir(), "mica-plan-double-start-"));
		const host = sessionTestHarness(sessionId, directory, true);
		const plan = new PlanCoordinator({ onSessionEvent: () => undefined });
		const supervisor = new SessionSupervisor({
			agentDir: join(directory, "agent"),
			hostPool: host.hostPool,
			store: {
				find: async () => ({
					id: sessionId,
					path: join(directory, "session.jsonl"),
					cwd: directory,
					createdAt: 0,
					modifiedAt: 0,
					messageCount: 0,
					sizeBytes: 0,
				}),
				isWritable: () => true,
			} as unknown as SessionStore,
			plan,
			asks: new AskBroker({ onSessionEvent: () => undefined }),
			approvals: new ApprovalBroker({ onSessionEvent: () => undefined, hasWatchers: () => true }),
			onSessionEvent: () => undefined,
			onGlobalEvent: () => undefined,
		});
		try {
			await supervisor.attach(sessionId);
			await supervisor.setPlanMode(sessionId, "plan");
			const draft = plan.publishDraft({ sessionId, title: "Draft", planContent: "# Implement" });
			if (!draft) throw new Error("missing draft");
			const context = { supervisor, plan } as unknown as DispatchContext;
			const command: ClientCommand = {
				command: "resolvePlanApproval",
				sessionId,
				approvalId: draft.approvalId,
				decision: { decision: "approve" },
			};
			const results = await Promise.allSettled([
				dispatch(command, context),
				dispatch(command, context),
			]);
			expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
			expect(host.commands.filter((command) => command.type === "session.prompt")).toHaveLength(1);
		} finally {
			await supervisor.stopAll();
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("memory dispatch", () => {
	const withMemory = async (
		setting: string | undefined,
		run: (context: DispatchContext) => Promise<void>,
	): Promise<void> => {
		const previous = process.env.MICA_MEMORY;
		if (setting === undefined) delete process.env.MICA_MEMORY;
		else process.env.MICA_MEMORY = setting;
		const agentDir = await mkdtemp(join(tmpdir(), "mica-memory-dispatch-"));
		const mustNotAttach = (): never => {
			throw new Error("must not attach");
		};
		try {
			await run({
				agentDir,
				store: {
					find: async (id: string) =>
						id === "s1" ? { id } : id === "chat" ? { id, experience: "chat" } : null,
				},
				supervisor: { get: mustNotAttach, attach: mustNotAttach },
			} as unknown as DispatchContext);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
			if (previous === undefined) delete process.env.MICA_MEMORY;
			else process.env.MICA_MEMORY = previous;
		}
	};

	test("saves and searches by default, without starting the session", async () => {
		await withMemory(undefined, async (context) => {
			await expect(
				dispatch({ command: "commitMemory", sessionId: "s1", content: "Use Vim." }, context),
			).resolves.toMatchObject({ outcome: "remembered" });
			await expect(
				dispatch({ command: "searchMemory", sessionId: "s1", query: "vim editor" }, context),
			).resolves.toMatchObject({ found: true, hits: [{ content: "Use Vim.", match: "lexical" }] });
			await expect(
				dispatch({ command: "listMemory", sessionId: "s1" }, context),
			).resolves.toMatchObject({ lookupMode: "list", hits: [{ content: "Use Vim." }] });
		});
	});
	test("Chat memory is isolated and unknown sessions fail closed", async () => {
		await withMemory(undefined, async (context) => {
			await dispatch(
				{ command: "commitMemory", sessionId: "chat", content: "Enjoy tea." },
				context,
			);
			expect(await dispatch({ command: "listMemory", sessionId: "s1" }, context)).toMatchObject({
				reason: "not_found",
			});
			expect(await dispatch({ command: "listMemory", sessionId: "chat" }, context)).toMatchObject({
				hits: [{ content: "Enjoy tea." }],
			});
			await expect(
				dispatch({ command: "listMemory", sessionId: "missing" }, context),
			).rejects.toMatchObject({ code: "session_not_found" });
		});
	});

	test("switched off, it refuses search and commit but still lists", async () => {
		await withMemory("off", async (context) => {
			await expect(
				dispatch({ command: "listMemory", sessionId: "s1" }, context),
			).resolves.toMatchObject({ reason: "not_found", lookupMode: "list" });
			await expect(
				dispatch({ command: "searchMemory", sessionId: "s1", id: "a".repeat(64) }, context),
			).resolves.toMatchObject({ reason: "not_found", lookupMode: "exact_id" });
			await expect(
				dispatch({ command: "searchMemory", sessionId: "s1", query: "editor" }, context),
			).resolves.toMatchObject({ reason: "unavailable", summary: expect.stringContaining("off") });
			await expect(
				dispatch({ command: "commitMemory", sessionId: "s1", content: "Use Vim." }, context),
			).resolves.toMatchObject({ outcome: "unavailable", summary: "Memory is off" });
		});
	});
});

describe("approval replay", () => {
	test("a late subscriber receives the original approval expiry", async () => {
		let now = 1_000;
		const approvals = new ApprovalBroker({
			onSessionEvent: () => undefined,
			hasWatchers: () => true,
			timeoutMs: 5_000,
			clock: () => now,
		});
		approvals.setGate("s1", true);
		const pending = approvals.request({ sessionId: "s1", toolName: "bash" });
		const originalExpiry = approvals.pendingFor("s1")[0]?.expiresAt;
		expect(originalExpiry).toBe(6_000);

		const sent: string[] = [];
		const socket: ClientSocket = { send: (data) => sent.push(data) };
		const hub = new ClientHub();
		hub.add(socket);
		const state = { sessionId: "s1" };
		const runner = {
			getState: async () => state,
			mcpLog: [],
			listCommands: async () => [],
		};
		const context = {
			store: { find: async () => null },
			supervisor: {
				liveSessions: () => [],
				assertCommandAllowed: () => {},
				touch: () => {},
				noteWatchers: () => {},
				attach: async () => runner,
				fileStatusesOf: () => [],
				isBusy: () => true,
			},
			hub,
			approvals,
			plan: new PlanCoordinator({
				onSessionEvent: () => undefined,
			}),
			asks: new AskBroker({
				onSessionEvent: () => undefined,
			}),
			settings: {},
			models: new ModelCache(),
			socket,
		} as unknown as DispatchContext;

		now = 9_000;
		await expect(
			dispatch({ command: "subscribe", sessionId: "s1" }, context),
		).resolves.toMatchObject({
			subscribed: true,
			state,
			resetRequired: false,
		});

		const replay = sent
			.map((frame) => JSON.parse(frame) as { event?: { type?: string; expiresAt?: number } })
			.find((frame) => frame.event?.type === "approval.requested");
		expect(replay?.event?.expiresAt).toBe(originalExpiry);

		approvals.denyAll("cleanup");
		await pending;
	});
});

describe("subscribe replay", () => {
	/**
	 * omp runs one ordinary command at a time. A command list read issued while a turn
	 * runs waits out the request deadline, so subscribe must not await it.
	 */
	const blockedRunner = (state: unknown) => {
		const asked = { commands: 0 };
		// Never settles, the way a request does when it is queued behind a running turn.
		const blocked = Promise.withResolvers<void>();
		const runner = {
			getState: async () => state,
			mcpLog: [],
			listCommands: async () => {
				asked.commands += 1;
				await blocked.promise;
				return [];
			},
			inFlightMessage: null,
		};
		return { runner, asked };
	};

	const contextFor = (runner: unknown, socket: ClientSocket, hub: ClientHub) =>
		({
			store: { find: async () => null },
			supervisor: {
				liveSessions: () => [],
				assertCommandAllowed: () => {},
				touch: () => {},
				noteWatchers: () => {},
				attach: async () => runner,
				fileStatusesOf: () => [],
				isBusy: () => true,
			},
			hub,
			approvals: new ApprovalBroker({
				onSessionEvent: () => undefined,
				hasWatchers: () => true,
			}),
			plan: new PlanCoordinator({
				onSessionEvent: () => undefined,
			}),
			asks: new AskBroker({
				onSessionEvent: () => undefined,
			}),
			settings: {},
			models: new ModelCache(),
			socket,
		}) as unknown as DispatchContext;

	test("a live frame during the state read does not discard the burst", async () => {
		/*
		 * A subscription is synchronized the moment it is acquired, so live frames start
		 * advancing the client's cursor immediately. The client drops a snapshot that sits
		 * behind that cursor as a delayed one. Everything answered from memory is therefore
		 * sent before the read that can stall. Otherwise a single delta arriving mid-read
		 * silently threw away the approvals and the in-flight partial on exactly the busy
		 * sessions that need them.
		 */
		const sent: string[] = [];
		const socket: ClientSocket = { send: (data) => sent.push(data) };
		const hub = new ClientHub();
		hub.add(socket);
		const { runner, asked } = blockedRunner({ sessionId: "s1" });
		const stalling = {
			...runner,
			getState: async () => {
				// The turn carries on while the child is being asked.
				hub.broadcastSessionEvent("s1", { type: "agent.start" });
				return { sessionId: "s1" };
			},
		};

		await dispatch({ command: "subscribe", sessionId: "s1" }, contextFor(stalling, socket, hub));

		/*
		 * The client's own admission rule: a snapshot behind the cursor is dropped, and
		 * the cursor is the sequence of the last live frame it accepted. So every
		 * snapshot must be stamped at or above every live frame that preceded it.
		 */
		let liveSoFar = 0;
		const dropped: string[] = [];
		for (const raw of sent) {
			const frame = JSON.parse(raw) as {
				kind?: string;
				snapshot?: boolean;
				sequence?: number;
				event?: { type?: string };
			};
			if (frame.kind !== "session-event" || frame.sequence === undefined) continue;
			if (frame.snapshot !== true) {
				liveSoFar = Math.max(liveSoFar, frame.sequence);
				continue;
			}
			if (frame.sequence < liveSoFar) dropped.push(frame.event?.type ?? "unknown");
		}
		expect(dropped).toEqual([]);
		expect(asked.commands).toBe(1);
	});

	test("answers while the child's command queue is still blocked", async () => {
		const sent: string[] = [];
		const socket: ClientSocket = { send: (data) => sent.push(data) };
		const hub = new ClientHub();
		hub.add(socket);
		const state = { sessionId: "s1" };
		const { runner, asked } = blockedRunner(state);

		await expect(
			dispatch({ command: "subscribe", sessionId: "s1" }, contextFor(runner, socket, hub)),
		).resolves.toMatchObject({ subscribed: true, state, resetRequired: false });

		expect(asked).toEqual({ commands: 1 });
		const types = sent.map((frame) => JSON.parse(frame).event?.type);
		expect(types).not.toContain("commands.updated");
	});

	test("a state read that never answers does not fail the subscribe", async () => {
		// Reading state is asking the child too, so it can stall the same way. Losing the
		// snapshot costs one round of stale controls; failing here left the session
		// unwatched and the transcript blank.
		const sent: string[] = [];
		const socket: ClientSocket = { send: (data) => sent.push(data) };
		const hub = new ClientHub();
		hub.add(socket);
		const { runner } = blockedRunner(undefined);
		const context = contextFor(
			{
				...runner,
				getState: async () => {
					throw new Error("Timeout waiting for response to get_state. Stderr: ");
				},
			},
			socket,
			hub,
		);

		await expect(
			dispatch({ command: "subscribe", sessionId: "s1" }, context),
		).resolves.toMatchObject({
			subscribed: true,
			resetRequired: false,
		});

		const types = sent.map((frame) => JSON.parse(frame).event?.type);
		expect(types).not.toContain("state");
		expect(types).toContain("approval.gate");
	});
});

describe("disk paging", () => {
	const messages = [0, 1, 2, 3, 4].map((index) => ({
		role: "user" as const,
		id: `msg:${index}` as const,
		index,
		timestamp: index,
		content: [],
	}));

	test("the default window is the NEWEST messages, not the oldest", () => {
		// The bug this replaced: omp pages forward from 0, so opening a long session
		// landed on message 1 with the recent work unreachable.
		const page = pageFromDisk(messages, { limit: 2 });
		expect(page.messages.map((m) => m.index)).toEqual([3, 4]);
		expect(page.hasOlder).toBe(true);
		expect(page.totalMessages).toBe(5);
	});

	test("walks backwards with `before` until nothing older remains", () => {
		const first = pageFromDisk(messages, { limit: 2 });
		expect(first.messages.map((m) => m.index)).toEqual([3, 4]);

		const second = pageFromDisk(messages, { before: 3, limit: 2 });
		expect(second.messages.map((m) => m.index)).toEqual([1, 2]);
		expect(second.hasOlder).toBe(true);

		const third = pageFromDisk(messages, { before: 1, limit: 2 });
		expect(third.messages.map((m) => m.index)).toEqual([0]);
		expect(third.hasOlder).toBe(false);
	});

	test("a whole history in one window reports nothing older", () => {
		const page = pageFromDisk(messages, { limit: 100 });
		expect(page.messages).toHaveLength(5);
		expect(page.hasOlder).toBe(false);
	});

	test("selects by index so skipped entries do not shift a window", () => {
		// Index 1 was unmappable and is absent from the array.
		const sparse = [at(messages, 0), at(messages, 2), at(messages, 3)];
		const page = pageFromDisk(sparse, { before: 3, limit: 10 });
		expect(page.messages.map((m) => m.index)).toEqual([0, 2]);
		expect(page.hasOlder).toBe(false);
	});

	test("`before` at or below the first index yields nothing rather than throwing", () => {
		const page = pageFromDisk(messages, { before: 0 });
		expect(page.messages).toEqual([]);
		expect(page.hasOlder).toBe(false);
	});

	test("an empty history is not reported as having older messages", () => {
		const page = pageFromDisk([], {});
		expect(page.messages).toEqual([]);
		expect(page.hasOlder).toBe(false);
		expect(page.totalMessages).toBe(0);
	});

	test("keeps every internal message in a selected user turn", () => {
		const longTurn = [
			{
				role: "user" as const,
				id: "msg:0" as const,
				index: 0,
				timestamp: 0,
				content: [],
			},
			...Array.from({ length: 130 }, (_, offset) => ({
				role: "assistant" as const,
				id: `msg:${offset + 1}` as `msg:${number}`,
				index: offset + 1,
				timestamp: offset + 1,
				content: [],
			})),
		];
		const page = pageFromDisk(longTurn, { limit: 1 });
		expect(page.messages).toHaveLength(131);
		expect(page.messages[0]?.role).toBe("user");
		expect(page.messages.at(-1)?.role).toBe("assistant");
	});

	test("keeps steering and synthetic messages inside their real user turn", () => {
		const turn: ChatMessage[] = [
			{ role: "user", timestamp: 0, content: [], index: 0, id: "msg:0" },
			{
				role: "user",
				timestamp: 1,
				content: [],
				index: 1,
				id: "msg:1",
				steering: true,
			},
			{
				role: "user",
				timestamp: 2,
				content: [],
				index: 2,
				id: "msg:2",
				synthetic: true,
			},
			{ role: "assistant", timestamp: 3, content: [], index: 3, id: "msg:3" },
		];
		const page = pageFromDisk(turn, { before: 3, limit: 1 });
		expect(page.messages.map((message) => message.index)).toEqual([0, 1, 2]);
	});
	test("leaves hub position fields to dispatch", () => {
		const page = pageFromDisk(messages, { limit: 1 });
		expect(page).not.toHaveProperty("revision");
		expect(page).not.toHaveProperty("sequence");
	});
});

describe("history authority", () => {
	const messages = [0, 1].map((index) => ({
		role: "user" as const,
		id: `msg:${index}` as const,
		index,
		timestamp: index,
		content: [],
	}));

	function contextWith(
		livePage: {
			messages: ChatMessage[];
			hasOlder: boolean;
			totalMessages: number;
		},
		diskMessages: ChatMessage[] = messages,
		diskSkipped = 0,
	): DispatchContext {
		const readHistory = async (_path: string, leafId?: string) => {
			if (leafId === undefined) return { messages: diskMessages, skipped: diskSkipped };
			const end = diskMessages.findIndex((message) => message.id === leafId);
			return {
				messages: end < 0 ? diskMessages : diskMessages.slice(0, end + 1),
				skipped: diskSkipped,
			};
		};
		return {
			supervisor: {
				get: () => ({ getMessages: async () => livePage }),
				assertCommandAllowed: () => {},
				touch: () => {},
				noteWatchers: () => {},
			},
			store: {
				find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
				/*
				 * The real store projects the file along the branch it is given, so the
				 * fake does too: asked for a leaf, it answers with that message and its
				 * ancestors, which is what a branched session looks like on disk.
				 */
				readHistory,
				readHistoryPage: async (
					_path: string,
					options: { before?: number; limit?: number },
					leafId?: string,
				) => {
					const { messages, skipped } = await readHistory(_path, leafId);
					return { ...pageFromDisk(messages, options), totalMessages: messages.length + skipped };
				},
				readPersistedModel: async () => ({ provider: "anthropic", id: "claude-sonnet-5" }),
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			hub: { position: () => ({ revision: "test", sequence: 0 }) },
		} as unknown as DispatchContext;
	}

	test("an empty answer from the live child does not erase a session that has messages", async () => {
		// What made an open session go blank: a child exposed before it was pointed at
		// the session answered with nothing, and the client rebuilt its transcript.
		const context = contextWith({ messages: [], hasOlder: false, totalMessages: 0 });

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({
			messages: [{ id: "msg:0" }, { id: "msg:1" }],
			totalMessages: 2,
			persistedModel: { provider: "anthropic", id: "claude-sonnet-5" },
		});
	});

	/*
	 * Branching appends nothing, so the file still ends with the branch that was left.
	 * Comparing totals alone, the file looks ahead and wins, and the turns the person
	 * just walked back from reappear underneath the branch point.
	 */
	test("a branched child is not overruled by the branch it left behind", async () => {
		const context = contextWith({
			messages: [messages[0] as ChatMessage],
			hasOlder: false,
			totalMessages: 1,
		});
		const supervisor = context.supervisor as unknown as { get: () => unknown };
		supervisor.get = () => ({
			getMessages: async () => ({
				messages: [messages[0] as ChatMessage],
				hasOlder: false,
				totalMessages: 1,
			}),
			// The child says which branch it is on; the file is read along that branch.
			activeTreeLeafId: "msg:0",
		});

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({ messages: [{ id: "msg:0" }], totalMessages: 1 });
	});

	/*
	 * The half a restart used to lose. Nothing is attached, so the child cannot say
	 * which branch is live, and the file still ends with the turns a revert walked
	 * back from. Without the remembered leaf they come back on screen while the files
	 * stay as the revert put them.
	 */
	test("a closed session is read along the branch it was left on", async () => {
		const context = contextWith({ messages: [], hasOlder: false, totalMessages: 0 });
		(context.supervisor as unknown as { get: () => unknown }).get = () => undefined;
		(context as { preferences?: unknown }).preferences = {
			sessionLeaf: (sessionId: string) => (sessionId === "s1" ? "msg:0" : undefined),
			setSessionLeaf: async () => undefined,
		};

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({ messages: [{ id: "msg:0" }], totalMessages: 1 });
	});

	test("a child that answers is still preferred over disk", async () => {
		const live = [
			{ role: "user" as const, id: "msg:9" as const, index: 9, timestamp: 9, content: [] },
		];
		const context = contextWith({ messages: live, hasOlder: true, totalMessages: 10 });

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({ messages: [{ id: "msg:9" }], hasOlder: true, totalMessages: 10 });
	});
	test("a stale non-empty live page falls back to newer disk history", async () => {
		const context = contextWith({
			messages: messages.slice(1),
			hasOlder: true,
			totalMessages: 1,
		});

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({
			messages: [{ id: "msg:0" }, { id: "msg:1" }],
			hasOlder: false,
			totalMessages: 2,
		});
	});

	test("ordinary message timestamp skew still falls back to disk", async () => {
		const disk = messages[0] as ChatMessage;
		const live = { ...disk, timestamp: disk.timestamp + 2 };
		const context = contextWith({ messages: [live], hasOlder: false, totalMessages: 1 }, [disk]);

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({ messages: [disk], totalMessages: 1 });
	});

	test("equal counts still use disk when message identity differs", async () => {
		const live = messages.map((message, index) => ({
			...message,
			content: [{ type: "text" as const, text: `wrong ${index}` }],
		}));
		const context = contextWith({ messages: live, hasOlder: false, totalMessages: 2 });

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({
			messages: [
				{ id: "msg:0", content: [] },
				{ id: "msg:1", content: [] },
			],
			totalMessages: 2,
		});
	});
	test("compares raw counts when disk mapping skips entries", async () => {
		const diskMessages = [
			...messages,
			{ role: "user" as const, id: "msg:2" as const, index: 2, timestamp: 2, content: [] },
		];
		const context = contextWith({ messages, hasOlder: false, totalMessages: 3 }, diskMessages, 1);

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({
			messages: [{ id: "msg:0" }, { id: "msg:1" }, { id: "msg:2" }],
			totalMessages: 4,
		});
	});

	test("the disk answer honours the window the client asked for", async () => {
		// `loadOlder` pages backwards, so the fallback must not hand back the newest
		// window and leave the reader stuck.
		const context = contextWith({ messages: [], hasOlder: false, totalMessages: 0 });

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1", before: 1 }, context),
		).resolves.toMatchObject({ messages: [{ id: "msg:0" }], hasOlder: false });
	});

	test("a live session with no file yet keeps the child's answer", async () => {
		// A session created this moment has nothing on disk to compare against, and
		// reading it would only fail.
		let diskReads = 0;
		const context = {
			supervisor: {
				get: () => ({
					getMessages: async () => ({ messages: [], hasOlder: false, totalMessages: 0 }),
				}),
				assertCommandAllowed: () => {},
				touch: () => {},
				noteWatchers: () => {},
			},
			store: {
				find: async () => null,
				readHistory: async () => {
					diskReads += 1;
					return { messages: [] };
				},
				readPersistedModel: async () => null,
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			hub: { position: () => ({ revision: "test", sequence: 0 }) },
		} as unknown as DispatchContext;

		await expect(
			dispatch({ command: "getMessages", sessionId: "fresh" }, context),
		).resolves.toMatchObject({ messages: [], totalMessages: 0 });
		expect(diskReads).toBe(0);
	});

	test("a session with nothing anywhere still reads as empty", async () => {
		const context = {
			supervisor: {
				get: () => ({
					getMessages: async () => ({ messages: [], hasOlder: false, totalMessages: 0 }),
				}),
				assertCommandAllowed: () => {},
				touch: () => {},
				noteWatchers: () => {},
			},
			store: {
				find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
				readHistory: async () => ({ messages: [] }),
				readHistoryPage: async () => pageFromDisk([], {}),
				readPersistedModel: async () => null,
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			hub: { position: () => ({ revision: "test", sequence: 0 }) },
		} as unknown as DispatchContext;

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).resolves.toMatchObject({ messages: [], hasOlder: false, totalMessages: 0 });
	});
});

describe("compacted history paging", () => {
	const messages: ChatMessage[] = Array.from({ length: 6 }, (_, index) => ({
		role: index % 2 === 0 ? "user" : "assistant",
		id: `compacted:${index}`,
		index,
		timestamp: index,
		content: [{ type: "text", text: `message ${index}` }],
		...(index % 2 === 1
			? { provider: "anthropic", model: "claude-sonnet-5", stopReason: "stop" as const }
			: {}),
	}));
	const context = {
		supervisor: { get: () => undefined },
		store: {
			find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
			readCompactedHistory: async () => messages,
			readCompactedHistoryPage: async (
				_path: string,
				options: { before?: number; limit?: number },
			) => pageFromDisk(messages, { ...options, limit: options.limit ?? 5 }),
		},
	} as unknown as DispatchContext;

	test("returns complete newest turns and reports older pages", async () => {
		await expect(
			dispatch({ command: "getCompactedMessages", sessionId: "s1", limit: 1 }, context),
		).resolves.toMatchObject({
			messages: [{ id: "compacted:4" }, { id: "compacted:5" }],
			hasOlder: true,
			totalMessages: 6,
		});
	});

	test("uses the display index as the older-page anchor", async () => {
		await expect(
			dispatch({ command: "getCompactedMessages", sessionId: "s1", before: 4, limit: 1 }, context),
		).resolves.toMatchObject({
			messages: [{ id: "compacted:2" }, { id: "compacted:3" }],
			hasOlder: true,
		});
	});
});

describe("history position transactions", () => {
	const messages = [
		{
			role: "user" as const,
			id: "msg:0" as const,
			index: 0,
			timestamp: 0,
			content: [],
		},
	];

	/** The value for this call, then the last one for every call after that. */
	function nextOrLast<T>(values: readonly T[], call: number): T {
		const value = values[Math.min(call, values.length - 1)];
		if (value === undefined) throw new Error("the test listed no value to return");
		return value;
	}

	function contextWithPositions(
		positions: Array<{ revision: string; sequence: number }>,
		subscriptionGenerations: Array<number | null>,
	): DispatchContext {
		let positionCalls = 0;
		let generationCalls = 0;
		const socket: ClientSocket = { send: () => undefined };
		return {
			supervisor: {
				get: () => ({ getMessages: async () => ({ messages, hasOlder: false, totalMessages: 1 }) }),
			},
			store: {
				find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
				readHistory: async () => ({ messages }),
				readHistoryPage: async () => pageFromDisk(messages, {}),
				readPersistedModel: async () => null,
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			socket,
			hub: {
				position: () => nextOrLast(positions, positionCalls++),
				subscriptionGeneration: () => nextOrLast(subscriptionGenerations, generationCalls++),
			},
		} as unknown as DispatchContext;
	}

	function deferredHistoryRead(
		hub: ClientHub,
		socket: ClientSocket,
	): {
		context: DispatchContext;
		started: Promise<void>;
		release: () => void;
	} {
		let markStarted: () => void = () => undefined;
		let release: () => void = () => undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		return {
			context: {
				supervisor: {
					get: () => ({
						getMessages: async () => {
							markStarted();
							await blocked;
							return { messages, hasOlder: false, totalMessages: 1 };
						},
					}),
				},
				store: {
					find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
					readHistory: async () => ({ messages }),
					readHistoryPage: async () => pageFromDisk(messages, {}),
					readPersistedModel: async () => null,
					readModelChanges: async () => [],
					readAgentRuns: async () => ({}),
				},
				socket,
				hub,
			} as unknown as DispatchContext,
			started,
			release,
		};
	}

	test("stamps a stable page with its read position", async () => {
		await expect(
			dispatch(
				{ command: "getMessages", sessionId: "s1" },
				contextWithPositions([{ revision: "rev-a", sequence: 4 }], [1]),
			),
		).resolves.toMatchObject({ revision: "rev-a", sequence: 4 });
	});

	test("rejects a page when its revision changes during the read", async () => {
		await expect(
			dispatch(
				{ command: "getMessages", sessionId: "s1" },
				contextWithPositions(
					[
						{ revision: "rev-a", sequence: 4 },
						{ revision: "rev-b", sequence: 0 },
					],
					[1, 1],
				),
			),
		).rejects.toMatchObject({ code: "stale_cursor", retryable: true });
	});

	test("checks the disk fallback and model metadata in the same transaction", async () => {
		let calls = 0;
		const context = {
			supervisor: {
				get: () => ({
					getMessages: async () => ({ messages: [], hasOlder: false, totalMessages: 0 }),
				}),
			},
			store: {
				find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
				readHistory: async () => ({ messages }),
				readHistoryPage: async () => pageFromDisk(messages, {}),
				readPersistedModel: async () => null,
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			hub: {
				position: () =>
					nextOrLast(
						[
							{ revision: "rev-a", sequence: 4 },
							{ revision: "rev-a", sequence: 5 },
						],
						calls++,
					),
				isSynchronized: () => false,
			},
		} as unknown as DispatchContext;

		await expect(
			dispatch({ command: "getMessages", sessionId: "s1" }, context),
		).rejects.toMatchObject({
			code: "stale_cursor",
			retryable: true,
		});
	});

	test("rejects sequence growth without a synchronized subscription", async () => {
		await expect(
			dispatch(
				{ command: "getMessages", sessionId: "s1" },
				contextWithPositions(
					[
						{ revision: "rev-a", sequence: 4 },
						{ revision: "rev-a", sequence: 5 },
					],
					[null, null],
				),
			),
		).rejects.toMatchObject({ code: "stale_cursor", retryable: true });
	});

	test("stamps a page with the position held before the read", async () => {
		/*
		 * Not the position after it, however exact that looks. Resolving the child's
		 * reply only schedules the awaiting continuation while the stdout reader carries
		 * on journalling, and the pager walks a page over many round trips anyway — so a
		 * later position would claim content the page does not carry, and the client
		 * would skip replaying exactly those events. Stamping early replays more than
		 * strictly necessary, which is harmless now that a delta says where it belongs.
		 */
		await expect(
			dispatch(
				{ command: "getMessages", sessionId: "s1" },
				contextWithPositions(
					[
						{ revision: "rev-a", sequence: 4 },
						{ revision: "rev-a", sequence: 7 },
						{ revision: "rev-a", sequence: 7 },
					],
					[1, 1],
				),
			),
		).resolves.toMatchObject({ revision: "rev-a", sequence: 4 });
	});

	test("a page covers the message being written, so its position is honest", async () => {
		/*
		 * omp's pager returns committed messages only. With the position now exact, a
		 * message that started during the read is in no page and above no boundary, so
		 * it has to be carried here or it is lost until the next turn.
		 */
		const inFlight = {
			role: "assistant" as const,
			id: "msg:1" as const,
			index: 1,
			timestamp: 1,
			content: [{ type: "text" as const, text: "partial" }],
		};
		const context = {
			supervisor: {
				get: () => ({
					getMessages: async () => ({ messages, hasOlder: false, totalMessages: 1 }),
					inFlightMessage: inFlight,
				}),
			},
			store: {
				find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
				readHistory: async () => ({ messages }),
				readHistoryPage: async () => pageFromDisk(messages, {}),
				readPersistedModel: async () => null,
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			socket: { send: () => undefined } as ClientSocket,
			hub: {
				position: () => ({ revision: "rev-a", sequence: 4 }),
				subscriptionGeneration: () => 1,
			},
		} as unknown as DispatchContext;

		const page = (await dispatch(
			{ command: "getMessages", sessionId: "s1" },
			context,
		)) as MessagePage;
		expect(page.messages.map((message) => message.id)).toEqual(["msg:0", "msg:1"]);
	});

	test("an older window does not graft on the message being written", async () => {
		const context = {
			supervisor: {
				get: () => ({
					getMessages: async () => ({ messages, hasOlder: false, totalMessages: 1 }),
					inFlightMessage: {
						role: "assistant" as const,
						id: "msg:9" as const,
						index: 9,
						timestamp: 1,
						content: [],
					},
				}),
			},
			store: {
				find: async () => ({ id: "s1", path: "/sessions/p/s1.jsonl", cwd: "/work" }),
				readHistory: async () => ({ messages }),
				readHistoryPage: async () => pageFromDisk(messages, {}),
				readPersistedModel: async () => null,
				readModelChanges: async () => [],
				readAgentRuns: async () => ({}),
			},
			socket: { send: () => undefined } as ClientSocket,
			hub: {
				position: () => ({ revision: "rev-a", sequence: 4 }),
				subscriptionGeneration: () => 1,
			},
		} as unknown as DispatchContext;

		const page = (await dispatch(
			{ command: "getMessages", sessionId: "s1", before: 5 },
			context,
		)) as MessagePage;
		expect(page.messages.map((message) => message.id)).toEqual(["msg:0"]);
	});

	test("rejects a subscription acquired during the history read", async () => {
		const hub = new ClientHub();
		const socket: ClientSocket = { send: () => undefined };
		hub.add(socket);
		const read = deferredHistoryRead(hub, socket);
		const result = dispatch({ command: "getMessages", sessionId: "s1" }, read.context);
		await read.started;

		hub.acquireSubscription(socket, "s1");
		hub.broadcastSessionEvent("s1", { type: "turn.start" });
		read.release();

		await expect(result).rejects.toMatchObject({ code: "stale_cursor", retryable: true });
	});

	test("rejects a subscription replaced during the history read", async () => {
		const hub = new ClientHub();
		const socket: ClientSocket = { send: () => undefined };
		hub.add(socket);
		hub.acquireSubscription(socket, "s1");
		const read = deferredHistoryRead(hub, socket);
		const result = dispatch({ command: "getMessages", sessionId: "s1" }, read.context);
		await read.started;

		hub.unsubscribe(socket, "s1");
		hub.acquireSubscription(socket, "s1");
		hub.broadcastSessionEvent("s1", { type: "turn.start" });
		read.release();

		await expect(result).rejects.toMatchObject({ code: "stale_cursor", retryable: true });
	});
});

describe("a command that finds the child gone", () => {
	function contextForDying(runner: unknown, attaches: { count: number }): DispatchContext {
		return {
			store: { find: async () => null },
			supervisor: {
				get: () => null,
				attach: async () => {
					attaches.count += 1;
					return runner;
				},
				assertCommandAllowed: () => {},
				cancelContinuation: () => false,
				withSessionOperation: <T>(_id: string, task: () => Promise<T>) => task(),
				captureBeforePrompt: async () => undefined,
				touch: () => {},
				noteWatchers: () => {},
			},
			models: new ModelCache(),
		} as unknown as DispatchContext;
	}

	test("a safe command is retried on a fresh child", async () => {
		const attaches = { count: 0 };
		let started = true;
		const runner = {
			get started() {
				return started;
			},
			abort: async () => {
				if (started) {
					// The call that discovers the child is gone, as omp reports it.
					started = false;
					throw new Error("Agent process exited with code 1. Stderr: ");
				}
			},
		};
		await expect(
			dispatch({ command: "abort", sessionId: "s1" }, contextForDying(runner, attaches)),
		).resolves.toEqual({ aborted: true });
		expect(attaches.count).toBe(2);
	});

	test("a prompt is not retried, because omp may already have taken it", async () => {
		/*
		 * A death error cannot say whether the work landed before the child went. Sending
		 * it again would risk a duplicate turn, so this one fails and is re-sent
		 * deliberately.
		 */
		const attaches = { count: 0 };
		let started = true;
		const runner = {
			get started() {
				return started;
			},
			prompt: async () => {
				started = false;
				throw new Error("Agent process exited with code 1. Stderr: ");
			},
		};
		await expect(
			dispatch(
				{ command: "prompt", sessionId: "s1", text: "hello" },
				contextForDying(runner, attaches),
			),
		).rejects.toThrow();
		expect(attaches.count).toBe(1);
	});
});

describe("socket command queue", () => {
	test("runs commands in order for one socket", async () => {
		const queue = new SocketCommandQueue();
		const socket: ClientSocket = { send: () => undefined };
		const { promise: firstGate, resolve: releaseFirst } = Promise.withResolvers<void>();
		const { promise: firstStarted, resolve: signalFirst } = Promise.withResolvers<void>();
		const started: string[] = [];
		const first = queue.run(socket, async () => {
			started.push("first");
			signalFirst();
			await firstGate;
			return "first";
		});
		await firstStarted;

		const second = queue.run(socket, async () => {
			started.push("second");
			return "second";
		});
		expect(started).toEqual(["first"]);

		releaseFirst();
		await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
		expect(started).toEqual(["first", "second"]);
		queue.clear(socket);
	});
});

describe("hub", () => {
	test("a dropped session keeps no journal or subscription", () => {
		const hub = new ClientHub();
		const socket: ClientSocket = { send: () => undefined };
		hub.add(socket);
		hub.acquireSubscription(socket, "s1");
		hub.broadcastSessionEvent("s1", { type: "agent.start" });
		const before = hub.position("s1");

		hub.dropSession("s1");

		expect(hub.isSubscribed(socket, "s1")).toBe(false);
		// A fresh journal, so nothing of the removed session is retained.
		expect(hub.position("s1").revision).not.toBe(before.revision);
		expect(hub.position("s1").sequence).toBe(0);
	});

	function socket(): { socket: ClientSocket; sent: string[] } {
		const sent: string[] = [];
		return { socket: { send: (data) => sent.push(data) }, sent };
	}

	function frame(sent: string[], index: number): Record<string, unknown> {
		const parsed = JSON.parse(sent[index] ?? "{}") as Record<string, unknown>;
		return parsed;
	}

	test("initial acquisition establishes the session cursor and position", () => {
		const hub = new ClientHub();
		const client = socket();
		hub.add(client.socket);
		hub.broadcastSessionEvent("s1", { type: "turn.start" });

		const position = hub.acquireSubscription(client.socket, "s1");
		expect(position).toMatchObject({ sequence: 1, resetRequired: false });
		expect(frame(client.sent, 0)).toMatchObject({
			kind: "session-sync",
			sessionId: "s1",
			revision: position.revision,
			sequence: 1,
			replayFromSequence: 2,
			resetRequired: false,
		});
		expect(client.sent).toHaveLength(1);
	});

	test("matching retained cursors replay only events after the cursor", () => {
		const hub = new ClientHub();
		const first = socket();
		hub.add(first.socket);
		hub.acquireSubscription(first.socket, "s1");
		hub.broadcastSessionEvent("s1", { type: "turn.start" });
		const cursor = hub.position("s1");
		hub.broadcastSessionEvent("s1", { type: "turn.end" });

		const reconnect = socket();
		hub.add(reconnect.socket);
		const position = hub.acquireSubscription(reconnect.socket, "s1", {
			revision: cursor.revision,
			afterSequence: cursor.sequence,
		});
		expect(position.resetRequired).toBe(false);
		expect(frame(reconnect.sent, 0)).toMatchObject({
			kind: "session-sync",
			sequence: 2,
			replayFromSequence: 2,
		});
		expect(frame(reconnect.sent, 1)).toMatchObject({
			kind: "session-event",
			sequence: 2,
			event: { type: "turn.end" },
		});
	});

	test("mismatched and gapped cursors reset without replay", () => {
		const hub = new ClientHub();
		const first = socket();
		hub.add(first.socket);
		hub.acquireSubscription(first.socket, "s1");
		const initial = hub.position("s1");
		hub.broadcastSessionEvent("s1", { type: "turn.start" });

		const mismatch = socket();
		hub.add(mismatch.socket);
		const mismatchResult = hub.acquireSubscription(mismatch.socket, "s1", {
			revision: "not-the-current-revision",
			afterSequence: initial.sequence,
		});
		expect(mismatchResult.resetRequired).toBe(true);
		expect(mismatch.sent).toHaveLength(1);
		expect(frame(mismatch.sent, 0)).toMatchObject({ kind: "session-sync", resetRequired: true });

		const gap = socket();
		hub.add(gap.socket);
		// One past what the journal retains, whatever that is set to.
		for (let i = 0; i <= JOURNAL_LIMIT; i += 1)
			hub.broadcastSessionEvent("s1", { type: "turn.start" });
		const gapResult = hub.acquireSubscription(gap.socket, "s1", {
			revision: initial.revision,
			afterSequence: initial.sequence,
		});
		expect(gapResult.resetRequired).toBe(true);
		expect(gap.sent).toHaveLength(1);
		expect(frame(gap.sent, 0)).toMatchObject({ kind: "session-sync", resetRequired: true });
	});

	test("unsynced subscriptions block re-entrant live delivery", () => {
		const hub = new ClientHub();
		const sent: string[] = [];
		const client: ClientSocket = {
			send: (data) => {
				sent.push(data);
				const parsed = JSON.parse(data) as { kind?: string };
				if (parsed.kind === "session-sync") {
					hub.broadcastSessionEvent("s1", { type: "turn.start" });
				}
			},
		};
		hub.add(client);
		hub.acquireSubscription(client, "s1");
		expect(sent).toHaveLength(1);
		expect(frame(sent, 0)).toMatchObject({ kind: "session-sync" });

		hub.broadcastSessionEvent("s1", { type: "turn.end" });
		expect(sent).toHaveLength(2);
		expect(frame(sent, 1)).toMatchObject({ event: { type: "turn.end" }, sequence: 2 });
	});

	test("session events reach only synchronized subscribers", () => {
		const hub = new ClientHub();
		const a = socket();
		const b = socket();
		hub.add(a.socket);
		hub.add(b.socket);
		hub.acquireSubscription(a.socket, "s1");

		hub.broadcastSessionEvent("s1", { type: "turn.start" });
		expect(a.sent).toHaveLength(2);
		expect(b.sent).toHaveLength(0);
	});

	test("global events reach everyone", () => {
		const hub = new ClientHub();
		const a = socket();
		const b = socket();
		hub.add(a.socket);
		hub.add(b.socket);

		hub.broadcastGlobalEvent({
			type: "session.attachment",
			sessionId: "s1",
			attachment: "attached",
		});
		expect(a.sent).toHaveLength(1);
		expect(b.sent).toHaveLength(1);
	});

	test("one throwing socket does not stop delivery to the rest", () => {
		const hub = new ClientHub();
		const bad: ClientSocket = {
			send: () => {
				throw new Error("socket closed");
			},
		};
		const good = socket();
		hub.add(bad);
		hub.add(good.socket);
		hub.acquireSubscription(bad, "s1");
		hub.acquireSubscription(good.socket, "s1");

		hub.broadcastSessionEvent("s1", { type: "turn.start" });
		expect(good.sent).toHaveLength(2);
	});

	test("subscriber counts drive detach-when-nobody-cares", () => {
		const hub = new ClientHub();
		const a = socket();
		hub.add(a.socket);
		hub.acquireSubscription(a.socket, "s1");
		expect(hub.subscriberCount("s1")).toBe(1);

		hub.remove(a.socket);
		expect(hub.subscriberCount("s1")).toBe(0);
	});

	test("transfer synchronizes execution before removing planning", () => {
		const hub = new ClientHub();
		const client = socket();
		hub.add(client.socket);
		hub.acquireSubscription(client.socket, "planning");

		hub.transferSubscriptions("planning", "execution");
		expect(frame(client.sent, 1)).toMatchObject({
			kind: "session-sync",
			sessionId: "execution",
			resetRequired: true,
		});
		expect(hub.isSubscribed(client.socket, "planning")).toBe(false);
		expect(hub.isSubscribed(client.socket, "execution")).toBe(true);

		hub.broadcastSessionEvent("planning", { type: "turn.start" });
		hub.broadcastSessionEvent("execution", { type: "turn.end" });
		expect(client.sent).toHaveLength(3);
		expect(frame(client.sent, 2)).toMatchObject({
			sessionId: "execution",
			event: { type: "turn.end" },
		});
	});

	test("bootstrap snapshots retain the acquisition position", () => {
		const hub = new ClientHub();
		const client = socket();
		hub.add(client.socket);
		hub.broadcastSessionEvent("s1", { type: "turn.start" });
		const position = hub.acquireSubscription(client.socket, "s1");
		hub.sendSnapshotTo(client.socket, "s1", { type: "turn.end" }, position);
		hub.broadcastSessionEvent("s1", { type: "turn.end" });

		expect(frame(client.sent, 1)).toMatchObject({
			kind: "session-event",
			snapshot: true,
			revision: position.revision,
			sequence: position.sequence,
		});
		expect(frame(client.sent, 2)).toMatchObject({ sequence: position.sequence + 1 });
	});
});

describe("websocket", () => {
	/** A script or native client upgrades without an Origin and authenticates in-band. */
	function connect(
		options: { target?: MicaServer; credential?: string; headers?: Record<string, string> } = {},
	): Promise<WebSocket> {
		const target = options.target ?? server;
		const credential = options.credential ?? serverCredential;
		const ws = new WebSocket(`ws://${target.hostname}:${target.port}/ws`, {
			headers: options.headers ?? {},
		} as unknown as string[]);
		const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
		let opened = false;
		let greeted = false;
		const cleanup = () => {
			ws.removeEventListener("open", onOpen);
			ws.removeEventListener("message", onMessage);
			ws.removeEventListener("error", onError);
		};
		const fail = (error: Error) => {
			cleanup();
			ws.close();
			reject(error);
		};
		const onOpen = () => {
			opened = true;
			if (greeted) ws.send(JSON.stringify({ kind: "authenticate", credential }));
		};
		const onMessage = (event: Event) => {
			const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
			if (frame.kind === "hello") {
				greeted = true;
				if (opened) ws.send(JSON.stringify({ kind: "authenticate", credential }));
			} else if (frame.kind === "authenticated") {
				cleanup();
				resolve(ws);
			} else if (frame.kind === "auth-error") {
				fail(new Error(String(frame.code ?? "authentication failed")));
			}
		};
		const onError = () => fail(new Error("socket failed to open"));
		ws.addEventListener("open", onOpen);
		ws.addEventListener("message", onMessage);
		ws.addEventListener("error", onError);
		return promise;
	}

	function nextFrame(ws: WebSocket): Promise<Record<string, unknown>> {
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		ws.addEventListener(
			"message",
			(event) => resolve(JSON.parse(String((event as MessageEvent).data))),
			{ once: true },
		);
		return promise;
	}

	/**
	 * Wait for the reply to a specific request.
	 *
	 * Necessary because a command can also trigger broadcasts that arrive first —
	 * a failed attach announces `attachment: failed` to every client before the
	 * requesting client gets its error. Matching on the echoed id is the only
	 * reliable way to pair a reply with its request.
	 */
	function replyTo(ws: WebSocket, requestId: string): Promise<Record<string, unknown>> {
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		const onMessage = (event: Event) => {
			const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
			if ((frame.kind === "result" || frame.kind === "error") && frame.id === requestId) {
				ws.removeEventListener("message", onMessage);
				resolve(frame);
			}
		};
		ws.addEventListener("message", onMessage);
		return promise;
	}
	test("startup discards interrupted work for an archived session without attaching it", async () => {
		const agentDir = join(root, "archived-recovery-agent");
		const sessionsRoot = join(root, "archived-recovery-sessions");
		const sessionId = "archived-code";
		const directory = join(sessionsRoot, "project");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "archived.jsonl"), sessionJsonl(sessionId, root));
		const preferences = new UiPreferencesStore(join(agentDir, "mica", "ui.json"));
		await preferences.setSessionArchived(sessionId, true);
		const path = join(agentDir, "mica", "interrupted-work.json");
		await writeFile(
			path,
			JSON.stringify({ [sessionId]: { turn: true, planning: true, helpers: [], resumes: 0 } }),
		);
		const harness = sessionTestHarness(sessionId, root);
		const target = await createMicaServer({
			port: 0,
			authDbPath: deviceAuthDbPath(agentDir),
			agentDir,
			serverStateDir: agentDir,
			sessionsRoot,
			hostPool: harness.hostPool,
			log() {},
		});
		await target.stop();
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual({});
		expect(harness.commands).toEqual([]);
	});

	test("a recovered CI watch reaches an agent before any browser connects, and links persist across views", async () => {
		const sessionId = "github-code";
		const cwd = join(root, "github-work");
		const agentDir = join(root, "github-agent");
		const sessionsRoot = join(root, "github-sessions");
		const project = join(sessionsRoot, "project");
		await mkdir(cwd, { recursive: true });
		await mkdir(project, { recursive: true });
		await writeFile(join(project, "github.jsonl"), sessionJsonl(sessionId, cwd));
		const authDbPath = deviceAuthDbPath(agentDir);
		const { credential } = await createTestDevice(authDbPath, "GitHub test");
		const runUrl = "https://github.com/acme/tools/actions/runs/53/attempts/1";
		const persisted = new GitHubWatches({
			path: join(agentDir, "mica", "github-watches.json"),
			poll: async () => ({ status: "pending" }),
			deliver: async () => "deferred",
			changed() {},
		});
		const watch = await persisted.register(sessionId, {
			target: { kind: "run", owner: "acme", repo: "tools", runId: 53, attempt: 1 },
			url: runUrl,
			label: "CI #53",
		});
		const harness = sessionTestHarness(sessionId, cwd);
		const target = await createMicaServer({
			port: 0,
			agentDir,
			serverStateDir: agentDir,
			sessionsRoot,
			authDbPath,
			hostPool: harness.hostPool,
			log() {},
			githubClient: {
				details: async () => [],
				summaries: async () => [],
				suggest: async () => null,
				inspect: async () => ({}),
				prepareWatch: async () => {
					throw new Error("Not called");
				},
				poll: async () => ({ status: "passed" }),
			},
		});
		let ws: WebSocket | undefined;
		try {
			for (
				let tries = 0;
				tries < 200 && !harness.commands.some(({ type }) => type === "session.deliverGitHubWatch");
				tries++
			)
				await Bun.sleep(10);
			expect(harness.commands.filter(({ type }) => type === "session.deliverGitHubWatch")).toEqual([
				expect.objectContaining({
					watch: expect.objectContaining({ id: watch.id, url: runUrl, status: "passed" }),
				}),
			]);
			const connected = await connect({ target, credential });
			ws = connected;
			const send = (payload: ClientCommand) => {
				const id = crypto.randomUUID();
				const reply = replyTo(connected, id);
				connected.send(JSON.stringify({ id, payload }));
				return reply;
			};
			const ref = { owner: "acme", repo: "tools", kind: "pull", number: 14 } as const;
			const changes: unknown[] = [];
			connected.addEventListener("message", ({ data }) => {
				const frame = JSON.parse(String(data));
				if (
					frame.kind === "global-event" &&
					frame.event.type === "github.session.changed" &&
					frame.event.links
				)
					changes.push(frame.event.links);
			});
			expect(
				await send({
					command: "githubAttach",
					sessionId,
					url: "https://github.com/Acme/Tools/pull/14/files",
				}),
			).toMatchObject({ data: { links: [ref] } });
			expect(await send({ command: "listSessions" })).toMatchObject({
				data: { sessions: [expect.objectContaining({ id: sessionId, githubLinks: [ref] })] },
			});
			expect(await send({ command: "githubWatches", sessionId })).toMatchObject({
				data: { watches: [expect.objectContaining({ id: watch.id, status: "passed" })] },
			});
			expect(await send({ command: "githubDetach", sessionId, ref })).toMatchObject({
				data: { links: [] },
			});
			expect(changes).toEqual([[ref], []]);
		} finally {
			ws?.close();
			await target.stop();
		}
	});

	test("the conversations of a project share its artifacts and their public links until it is deleted", async () => {
		const directory = await mkdtemp(join(root, "project-artifacts-"));
		const cwd = join(directory, "repo");
		const sessionsRoot = join(directory, "sessions");
		const serverStateDir = join(directory, "state");
		const projectDir = join(serverStateDir, "mica", "projects", "p");
		await mkdir(cwd, { recursive: true });
		await mkdir(projectDir, { recursive: true });
		await mkdir(join(sessionsRoot, "repo"), { recursive: true });
		for (const id of ["lead", "thread", "outsider"])
			await writeFile(join(sessionsRoot, "repo", `${id}.jsonl`), sessionJsonl(id, cwd));
		await writeFile(
			join(projectDir, "project.json"),
			JSON.stringify({
				id: "p",
				name: "Billing",
				instructions: "",
				repositories: [cwd],
				coordinatorSessionId: "lead",
				createdAt: 1,
				threads: [
					{
						id: "t",
						title: "Mockup",
						repoRoot: cwd,
						sessionId: "thread",
						prompts: [],
						queuedAt: 1,
						reportDue: false,
						createdAt: 1,
					},
				],
			}),
		);
		const { manifest } = await new ArtifactStore(async () => projectDir).create("p", {
			title: "Mockup",
			type: "html",
			variations: [{ name: "One", source: "one" }],
		});
		const authDbPath = deviceAuthDbPath(serverStateDir);
		const credential = (await createTestDevice(authDbPath, "project artifacts")).credential;
		const target = await createMicaServer({
			port: 0,
			sessionsRoot,
			agentDir: join(directory, "agent"),
			serverStateDir,
			authDbPath,
			hostPool: sessionTestHarness("thread", cwd).hostPool,
			log: () => undefined,
		});
		const ws = await connect({ target, credential });
		const data = async (payload: ClientCommand) => {
			const id = crypto.randomUUID();
			const result = replyTo(ws, id);
			ws.send(JSON.stringify({ id, payload }));
			const reply = await result;
			if (reply.kind === "error") throw new Error(`${payload.command} failed`);
			return reply.data;
		};
		try {
			const artifactId = manifest.id;
			for (const sessionId of ["lead", "thread"])
				expect(await data({ command: "getArtifact", sessionId, artifactId })).toMatchObject({
					artifact: { manifest },
				});
			await expect(
				data({ command: "getArtifact", sessionId: "outsider", artifactId }),
			).rejects.toThrow();
			expect(await data({ command: "listAllArtifacts" })).toEqual({
				kind: "allArtifacts",
				artifacts: [{ sessionId: "lead", sessionName: "Billing", cwd: "", artifact: manifest }],
			});
			expect(await data({ command: "listSessions" })).toMatchObject({
				projects: [{ id: "p", artifacts: [manifest] }],
			});

			for (const sessionId of ["lead", "thread"]) await data({ command: "subscribe", sessionId });
			const shared = await data({
				command: "shareArtifact",
				sessionId: "thread",
				artifactId,
				version: 1,
			});
			const { share } = ArtifactShareResultSchema.parse(shared);
			expect(await data({ command: "listArtifactShares", sessionId: "lead" })).toMatchObject({
				shares: [share],
			});
			const link = `${target.url}/s/${share.token}`;
			await data({ command: "deleteArtifact", sessionId: "outsider", artifactId });
			await data({ command: "deleteSession", sessionId: "thread" });
			expect((await fetch(link)).status).toBe(200);
			await data({ command: "deleteProject", projectId: "p" });
			expect((await fetch(link)).status).toBe(404);
			expect(await data({ command: "listAllArtifacts" })).toMatchObject({ artifacts: [] });
		} finally {
			ws.close();
			await target.stop();
		}
	});

	test("deleting an artifact starts no agent, takes its links along and reaches every client", async () => {
		const directory = await mkdtemp(join(root, "delete-artifact-"));
		const cwd = join(directory, "repo");
		const sessionsRoot = join(directory, "sessions");
		const serverStateDir = join(directory, "state");
		const projectDir = join(serverStateDir, "mica", "projects", "p");
		await mkdir(cwd, { recursive: true });
		await mkdir(projectDir, { recursive: true });
		await mkdir(join(sessionsRoot, "repo"), { recursive: true });
		for (const id of ["lead", "alone", "other"])
			await writeFile(join(sessionsRoot, "repo", `${id}.jsonl`), sessionJsonl(id, cwd));
		await writeFile(
			join(projectDir, "project.json"),
			JSON.stringify({
				id: "p",
				name: "Billing",
				instructions: "",
				repositories: [cwd],
				coordinatorSessionId: "lead",
				createdAt: 1,
				threads: [],
			}),
		);
		const sessions = new SessionStore({ sessionsRoot });
		const artifacts = new ArtifactStore(async (owner) =>
			owner === "p" ? projectDir : sessions.sessionLocalDir(owner),
		);
		const shares = new ArtifactShares(join(serverStateDir, "mica", "artifact-shares"), artifacts);
		const make = async (owner: string) =>
			(
				await artifacts.create(owner, {
					title: "Mockup",
					type: "html",
					variations: [{ name: "One", source: "one" }],
				})
			).manifest.id;
		const own = await make("alone");
		const kept = await make("alone");
		const shared = await make("p");
		const ownShare = await shares.create("alone", own, 1);
		const keptShare = await shares.create("alone", kept, 1);
		const authDbPath = deviceAuthDbPath(serverStateDir);
		const credential = (await createTestDevice(authDbPath, "delete artifact")).credential;
		const harness = sessionTestHarness("alone", cwd);
		const target = await createMicaServer({
			port: 0,
			sessionsRoot,
			agentDir: join(directory, "agent"),
			serverStateDir,
			authDbPath,
			hostPool: harness.hostPool,
			log: () => undefined,
		});
		const ws = await connect({ target, credential });
		const watching = await connect({ target, credential });
		const events: GlobalEvent[] = [];
		watching.addEventListener("message", ({ data }) => {
			const frame = JSON.parse(String(data));
			if (frame.kind === "global-event") events.push(frame.event);
		});
		const command = async (payload: ClientCommand) => {
			const id = crypto.randomUUID();
			const result = replyTo(ws, id);
			ws.send(JSON.stringify({ id, payload }));
			return result;
		};
		const remove = (sessionId: string, artifactId: string) =>
			command({ command: "deleteArtifact", sessionId, artifactId });
		const link = (token: string) => fetch(`${target.url}/s/${token}`).then(({ status }) => status);
		try {
			expect(await command({ command: "listArtifactShares", sessionId: "alone" })).toMatchObject({
				data: { shares: [{ token: ownShare.token }, { token: keptShare.token }] },
			});
			expect(await remove("nobody", own)).toMatchObject({
				kind: "error",
				error: { code: "session_not_found" },
			});
			for (const sessionId of ["other", "lead", "p"]) await remove(sessionId, own);
			await remove("alone", shared);
			expect(await link(ownShare.token)).toBe(200);
			expect(await artifacts.list("p")).toHaveLength(1);

			const openPage = (sessionId: string) =>
				command({ command: "openArtifactPage", sessionId, artifactId: own, version: 1 });
			for (const sessionId of ["nobody", "other", "lead", "p"])
				expect(await openPage(sessionId)).toMatchObject({ kind: "error" });
			const { token: page } = ArtifactPageResultSchema.parse((await openPage("alone")).data);
			expect(await link(page)).toBe(200);
			expect(await command({ command: "listArtifactShares", sessionId: "alone" })).toMatchObject({
				data: { shares: [{ token: ownShare.token }, { token: keptShare.token }] },
			});

			events.length = 0;
			for (const reply of await Promise.all([remove("alone", own), remove("alone", own)]))
				expect(reply).toMatchObject({ kind: "result", data: { kind: "ok" } });
			expect(await link(ownShare.token)).toBe(404);
			expect(await link(page)).toBe(404);
			expect(await link(keptShare.token)).toBe(200);
			expect((await artifacts.list("alone")).map(({ id }) => id)).toEqual([kept]);
			expect(
				await command({ command: "getArtifact", sessionId: "alone", artifactId: own }),
			).toMatchObject({ kind: "error", error: { code: "artifact_not_found" } });

			expect(await remove("lead", shared)).toMatchObject({ kind: "result" });
			expect(await artifacts.list("p")).toEqual([]);
			for (let tries = 0; tries < 100 && events.length < 4; tries++) await Bun.sleep(10);
			expect(events).toContainEqual({
				type: "artifact.removed",
				ownerId: "alone",
				artifactId: own,
			});
			expect(events).toContainEqual({ type: "artifact.removed", ownerId: "p", artifactId: shared });
			expect(events).toContainEqual({
				type: "project.changed",
				project: expect.objectContaining({ id: "p", artifacts: [] }),
			});
			expect(harness.commands).toEqual([]);
		} finally {
			ws.close();
			watching.close();
			await target.stop();
			sessions.close();
		}
	});

	test("a Chat project answers by its own id, and a chat moves in with its artifacts and links", async () => {
		const directory = await mkdtemp(join(root, "chat-project-"));
		const cwd = join(directory, "agent", ".mica", "chat");
		const sessionsRoot = join(directory, "sessions");
		const serverStateDir = join(directory, "state");
		await mkdir(cwd, { recursive: true });
		await mkdir(join(sessionsRoot, "chat"), { recursive: true });
		const marker = `${JSON.stringify({ type: "custom", id: "x", parentId: null, customType: "mica-experience", data: { experience: "chat" } })}\n`;
		await writeFile(
			join(sessionsRoot, "chat", "hotels.jsonl"),
			`${sessionJsonl("hotels", cwd).trimEnd()}\n${marker}`,
		);
		await writeFile(join(sessionsRoot, "chat", "work.jsonl"), sessionJsonl("work", cwd));
		const sessions = new SessionStore({ sessionsRoot });
		const { manifest } = await new ArtifactStore((id, path) =>
			sessions.sessionLocalDir(id, path),
		).create("hotels", {
			title: "Shortlist",
			type: "html",
			variations: [{ name: "One", source: "one" }],
		});
		sessions.close();
		const authDbPath = deviceAuthDbPath(serverStateDir);
		const credential = (await createTestDevice(authDbPath, "chat project")).credential;
		const target = await createMicaServer({
			port: 0,
			sessionsRoot,
			agentDir: join(directory, "agent"),
			serverStateDir,
			authDbPath,
			hostPool: sessionTestHarness("hotels", cwd).hostPool,
			log: () => undefined,
		});
		const ws = await connect({ target, credential });
		const data = async (payload: ClientCommand) => {
			const id = crypto.randomUUID();
			const result = replyTo(ws, id);
			ws.send(JSON.stringify({ id, payload }));
			const reply = await result;
			if (reply.kind === "error") throw new Error(`${payload.command} failed`);
			return reply.data;
		};
		try {
			const created = await data({
				command: "createChatProject",
				name: "Japan",
				instructions: "",
			});
			const project = ProjectSchema.parse((created as { project: unknown }).project);
			const sessionId = project.id;
			expect(await data({ command: "listMemory", sessionId })).toMatchObject({ found: false });
			await expect(
				data({ command: "setSessionProject", sessionId: "work", projectId: project.id }),
			).rejects.toThrow();
			await data({ command: "setSessionProject", sessionId: "hotels", projectId: project.id });
			await data({ command: "updateProject", projectId: project.id, name: "Japan 2027" });
			const moved = { ...manifest, sessionId: "hotels" };
			expect(await data({ command: "listAllArtifacts" })).toEqual({
				kind: "allArtifacts",
				artifacts: [{ sessionId, sessionName: "Japan 2027", cwd: "", artifact: moved }],
			});
			const { share } = ArtifactShareResultSchema.parse(
				await data({ command: "shareArtifact", sessionId, artifactId: manifest.id, version: 1 }),
			);
			await data({ command: "setSessionProject", sessionId: "hotels", projectId: null });
			expect((await fetch(`${target.url}/s/${share.token}`)).status).toBe(200);
			expect(await data({ command: "listArtifacts", sessionId })).toMatchObject({ artifacts: [] });
			expect(await data({ command: "listArtifacts", sessionId: "hotels" })).toMatchObject({
				artifacts: [moved],
			});
		} finally {
			ws.close();
			await target.stop();
		}
	});

	test("artifact commands are subscription checked and public snapshots survive restart and session deletion", async () => {
		const directory = await mkdtemp(join(root, "artifact-server-"));
		const sessionId = "artifact-root";
		const cwd = join(directory, "project");
		const sessionsRoot = join(directory, "sessions");
		await mkdir(cwd, { recursive: true });
		await mkdir(join(sessionsRoot, "project"), { recursive: true });
		await writeFile(join(sessionsRoot, "project", "root.jsonl"), sessionJsonl(sessionId, cwd));
		await writeFile(
			join(sessionsRoot, "project", "other.jsonl"),
			sessionJsonl("artifact-other", cwd),
		);
		const agentDir = join(directory, "agent");
		const serverStateDir = join(directory, "state");
		const authDbPath = deviceAuthDbPath(serverStateDir);
		const credential = (await createTestDevice(authDbPath, "artifact test")).credential;
		const store = new SessionStore({ sessionsRoot, agentDir });
		const artifacts = new ArtifactStore((id) => store.sessionLocalDir(id));
		const artifact = await artifacts.create(sessionId, {
			title: "Snapshot",
			type: "html",
			variations: [
				{ name: "One", source: "<h1>Frozen one</h1>" },
				{ name: "Two", source: "<h1>Frozen two</h1>" },
			],
		});
		let harness = sessionTestHarness(sessionId, cwd);
		const start = () => {
			harness = sessionTestHarness(sessionId, cwd);
			return createMicaServer({
				port: 0,
				sessionsRoot,
				agentDir,
				serverStateDir,
				authDbPath,
				hostPool: harness.hostPool,
				log: () => undefined,
			});
		};
		let target = await start();
		let ws = await connect({ target, credential });
		const command = async (payload: ClientCommand) => {
			const id = crypto.randomUUID();
			const result = replyTo(ws, id);
			ws.send(JSON.stringify({ id, payload }));
			return result;
		};
		try {
			expect(await command({ command: "listAllArtifacts" })).toMatchObject({
				kind: "result",
				data: {
					kind: "allArtifacts",
					artifacts: [{ sessionId, cwd, artifact: artifact.manifest }],
				},
			});
			// Reading needs no agent; changing links still needs the session subscribed.
			const unwatched = await command({
				command: "getArtifact",
				sessionId,
				artifactId: artifact.manifest.id,
			});
			expect(ArtifactResultSchema.parse(unwatched.data).artifact.manifest).toEqual(
				artifact.manifest,
			);
			const commands: ClientCommand[] = [
				{ command: "shareArtifact", sessionId, artifactId: artifact.manifest.id, version: 1 },
				{ command: "revokeArtifactShare", sessionId, token: "A".repeat(43) },
			];
			for (const payload of commands)
				expect(await command(payload)).toMatchObject({
					kind: "error",
					error: { code: "invalid_request" },
				});
			expect(await command({ command: "subscribe", sessionId })).toMatchObject({ kind: "result" });
			expect(
				await command({ command: "setSessionArchived", sessionId, archived: true }),
			).toMatchObject({ kind: "result" });
			expect(await command({ command: "listAllArtifacts" })).toMatchObject({
				kind: "result",
				data: { artifacts: [{ sessionId }] },
			});
			const listed = await command({ command: "listArtifacts", sessionId });
			expect(ArtifactListResultSchema.parse(listed.data).artifacts).toEqual([artifact.manifest]);
			const fetched = await command({
				command: "getArtifact",
				sessionId,
				artifactId: artifact.manifest.id,
				version: 1,
			});
			expect(ArtifactResultSchema.parse(fetched.data).artifact).toEqual(artifact);
			expect(
				await command({
					command: "getArtifact",
					sessionId: "artifact-other",
					artifactId: artifact.manifest.id,
				}),
			).toMatchObject({ kind: "error" });
			const shared = await command({
				command: "shareArtifact",
				sessionId,
				artifactId: artifact.manifest.id,
				version: 1,
			});
			const share = ArtifactShareResultSchema.parse(shared.data).share;
			const shares = await command({ command: "listArtifactShares", sessionId });
			expect(ArtifactSharesResultSchema.parse(shares.data).shares).toEqual([share]);
			const publicUrl = () => `${target.url}/s/${share.token}`;
			const index = await fetch(publicUrl());
			expect(index.status).toBe(200);
			expect(await index.text()).toContain(`/s/${share.token}?v=1`);
			expect(await (await fetch(`${publicUrl()}?v=1`)).text()).toContain(
				`src="/s/${share.token}/1"`,
			);
			for (const v of ["2", "-1", "01", "x"])
				expect((await fetch(`${publicUrl()}?v=${v}`)).status).toBe(404);
			const frozen = await fetch(`${publicUrl()}/1`);
			expect(await frozen.text()).toBe(at(artifact.variations, 1).document);
			expect(frozen.headers.get("content-security-policy")).toContain(
				"sandbox allow-scripts allow-popups allow-forms allow-modals",
			);
			expect(frozen.headers.get("x-content-type-options")).toBe("nosniff");
			expect(frozen.headers.get("cache-control")).toBe("no-store");
			expect(frozen.headers.get("referrer-policy")).toBe("no-referrer");
			await artifacts.rewrite(sessionId, artifact.manifest.id, [
				{ name: "One", source: "changed" },
			]);
			expect(await (await fetch(`${publicUrl()}/1`)).text()).toBe(
				at(artifact.variations, 1).document,
			);
			for (const path of [
				"/s",
				"/s/",
				"/s/bad",
				`/s/${"A".repeat(43)}`,
				`/s/${share.token}/-1`,
				`/s/${share.token}/01`,
				`/s/${share.token}/2`,
				`/s/${share.token}/1/extra`,
				`/s/${share.token}/%2e%2e%2findex.json`,
				`/s/${share.token}/9007199254740992`,
			])
				expect((await fetch(`${target.url}${path}`)).status).toBe(404);
			for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"])
				expect((await fetch(publicUrl(), { method })).status).toBe(405);
			ws.close();
			await target.stop();
			target = await start();
			expect(await (await fetch(`${publicUrl()}/1`)).text()).toBe(
				at(artifact.variations, 1).document,
			);
			ws = await connect({ target, credential });
			expect(await command({ command: "subscribe", sessionId })).toMatchObject({ kind: "result" });
			const revoked = await command({
				command: "revokeArtifactShare",
				sessionId,
				token: share.token,
			});
			expect(ArtifactRevokeResultSchema.parse(revoked.data)).toEqual({ kind: "ok" });
			expect((await fetch(publicUrl())).status).toBe(404);
			const another = ArtifactShareResultSchema.parse(
				(
					await command({
						command: "shareArtifact",
						sessionId,
						artifactId: artifact.manifest.id,
						version: 1,
					})
				).data,
			).share;
			harness.emit({ type: "agent.start" });
			expect(await command({ command: "deleteSession", sessionId })).toMatchObject({
				kind: "error",
				error: { code: "invalid_state" },
			});
			expect((await fetch(`${target.url}/s/${another.token}`)).status).toBe(200);
			harness.emit({ type: "agent.end" });
			expect(await command({ command: "deleteSession", sessionId })).toMatchObject({
				kind: "result",
			});
			expect((await fetch(`${target.url}/s/${another.token}`)).status).toBe(404);
			expect(await command({ command: "listAllArtifacts" })).toMatchObject({
				kind: "result",
				data: { kind: "allArtifacts", artifacts: [] },
			});
			const saved = JSON.parse(
				await readFile(join(serverStateDir, "mica", "artifact-shares", "index.json"), "utf8"),
			);
			expect(saved).toEqual({});
		} finally {
			ws.close();
			await target.stop();
			store.close();
		}
	}, 20_000);

	/**
	 * Pair a second device with a code the first one minted.
	 *
	 * The pairing handshake is its own frame, so this cannot reuse `connect`. The server
	 * closes the socket once it has answered, which is why nothing is returned but the
	 * new credential and identity.
	 */
	function pairDevice(target: MicaServer, code: string, deviceName: string): Promise<TestDevice> {
		const ws = new WebSocket(`ws://${target.hostname}:${target.port}/ws`);
		const { promise, resolve, reject } = Promise.withResolvers<TestDevice>();
		ws.addEventListener("message", (event) => {
			const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
			if (frame.kind === "hello") {
				ws.send(JSON.stringify({ kind: "pair", code, deviceName }));
			} else if (frame.kind === "paired") {
				resolve({
					device: frame.device as DeviceIdentity,
					credential: String(frame.credential),
				});
			} else if (frame.kind === "auth-error") {
				reject(new Error(String(frame.code ?? "pairing failed")));
			}
		});
		ws.addEventListener("error", () => reject(new Error("socket failed to open")));
		return promise;
	}

	describe("a device that limits itself to its machine", () => {
		const runner = { origin: "http://tauri.localhost" };
		const host = {
			command: "registerPcHost",
			account: "VM\\u",
			settings: { allowed: true, home: "C:\\Users\\u", roots: [] },
			grants: [],
		};
		const ask = (ws: WebSocket, payload: unknown) => {
			const id = crypto.randomUUID();
			const reply = replyTo(ws, id);
			ws.send(JSON.stringify({ id, payload }));
			return reply;
		};
		const limited = async (credential: string) => {
			const ws = await connect({ credential, headers: runner });
			expect(await ask(ws, { command: "limitToPc" })).toMatchObject({ data: { limited: true } });
			return ws;
		};
		const device = () => createTestDevice(deviceAuthDbPath(join(root, "agent")), "VM");

		/** Every command there is, so a new one has to be put in the list on purpose. */
		test("may send nothing but what a runner needs", async () => {
			const allowed = ClientCommandSchema.options
				.map((option) => ({ command: option.shape.command.value }) as ClientCommand)
				.filter(isPcCommand)
				.map(({ command }) => command);
			expect(allowed.sort()).toEqual([
				"endPcGrant",
				"limitToPc",
				"pcRunOutput",
				"ping",
				"registerPcCopy",
				"registerPcHost",
				"registerPcScreen",
				"resolvePcGrant",
				"resolvePcRun",
			]);

			const { credential } = await device();
			const first = await limited(credential);
			const second = await connect({ credential });
			for (const ws of [first, second])
				for (const payload of [
					{ command: "listSessions" },
					{ command: "createPairingCode" },
					{ command: "listDevices" },
					{ command: "listPcHosts" },
					{ command: "getGitIdentity" },
					{ command: "setGitIdentity", name: "", email: "" },
					{ command: "getGitHubLogin" },
					{ command: "startGitHubSignIn" },
					{ command: "cancelGitHubSignIn" },
					{ command: "signOutOfGitHub" },
					{ command: "subscribe", sessionId: "any" },
					{ command: "prompt", sessionId: "any", text: "/trust" },
				])
					expect(await ask(ws, payload)).toMatchObject({ error: { code: "unauthorized" } });
			for (const command of ["ping", "registerPcCopy", "registerPcScreen"])
				expect(await ask(first, { command })).toMatchObject({ kind: "result" });
			expect(await ask(first, host)).toMatchObject({ kind: "result" });
			first.close();
			second.close();
		});

		test("reaches nothing over HTTP or the preview tunnel", async () => {
			const { credential } = await device();
			const headers = { Authorization: `Bearer ${credential}` };
			expect((await fetch(`${server.url}/api/sessions`, { headers })).status).toBe(200);
			(await limited(credential)).close();
			expect((await fetch(`${server.url}/api/sessions`, { headers })).status).toBe(401);
			const upload = `${server.url}/api/sessions/any/files?name=a`;
			expect(
				(
					await fetch(upload, {
						method: "POST",
						headers: { ...headers, origin: server.url },
						body: "x",
					})
				).status,
			).toBe(401);

			const tunnel = new WebSocket(`${server.url.replace("http", "ws")}/ws/tunnel`, {
				headers: runner,
			} as unknown as string[]);
			const closed = Promise.withResolvers<number>();
			tunnel.onclose = ({ code }) => closed.resolve(code);
			tunnel.onopen = () => tunnel.send(JSON.stringify({ kind: "authenticate", credential }));
			expect(await closed.promise).toBe(1008);
		});

		test("receives no events, and loses the connections it had with full access", async () => {
			const { credential } = await device();
			const before = await connect({ credential });
			const closed = new Promise((resolve) => before.addEventListener("close", resolve));
			const ws = await limited(credential);
			await closed;
			const later = await connect({ credential, headers: runner });
			const received: string[] = [];
			for (const socket of [ws, later])
				socket.addEventListener("message", ({ data }) => received.push(String(data)));
			const browser = await connect();
			const seen = Promise.withResolvers<void>();
			browser.addEventListener("message", ({ data }) => {
				if (String(data).includes("pc.hosts.changed")) seen.resolve();
			});
			await ask(later, host);
			await seen.promise;
			await ask(ws, { command: "ping" });
			await ask(later, { command: "ping" });
			expect(received.map((data) => JSON.parse(data).kind)).toEqual(["result", "result", "result"]);
			for (const socket of [ws, later, browser]) socket.close();
		});

		test("a browser and a client that did anything else keep full access", async () => {
			const { credential } = await device();
			const browser = await connect({ credential });
			expect(await ask(browser, { command: "limitToPc" })).toMatchObject({ kind: "error" });
			const app = await connect({ credential, headers: runner });
			expect(await ask(app, { command: "listSessions" })).toMatchObject({ kind: "result" });
			expect(await ask(app, { command: "limitToPc" })).toMatchObject({ kind: "error" });
			for (const ws of [browser, app]) {
				expect(await ask(ws, { command: "listDevices" })).toMatchObject({ kind: "result" });
				ws.close();
			}
		});
	});

	test("a command result echoes the request id", async () => {
		const ws = await connect();
		const frame = replyTo(ws, "req-1");
		ws.send(JSON.stringify({ id: "req-1", payload: { command: "listSessions" } }));

		const result = await frame;
		expect(result).toMatchObject({ kind: "result", id: "req-1" });
		ws.close();
	});

	test("a ping is answered with nothing but the answer", async () => {
		const ws = await connect();
		const frame = replyTo(ws, "ping-1");
		ws.send(JSON.stringify({ id: "ping-1", payload: { command: "ping" } }));
		expect(await frame).toMatchObject({ kind: "result", id: "ping-1", data: { ok: true } });
		ws.close();
	});

	test("reads the turn usage ledger over the socket", async () => {
		// Proves the whole read path: the frame parses, dispatch finds the case, and the
		// ledger the server built at startup answers. Nothing has run a turn here, so an
		// empty answer is the correct one.
		const ws = await connect();
		const frame = replyTo(ws, "turns-1");
		ws.send(JSON.stringify({ id: "turns-1", payload: { command: "getTurnUsage", limit: 10 } }));

		expect(await frame).toMatchObject({ kind: "result", id: "turns-1", data: [] });
		ws.close();
	});

	test("invalid JSON gets a coded error and the socket stays open", async () => {
		const ws = await connect();
		// An unparseable frame carries no id, so the error echoes an empty one.
		const first = replyTo(ws, "");
		ws.send("not json");
		expect(await first).toMatchObject({ kind: "error", error: { code: "invalid_request" } });

		// Still usable afterwards.
		const second = replyTo(ws, "req-2");
		ws.send(JSON.stringify({ id: "req-2", payload: { command: "listSessions" } }));
		expect(await second).toMatchObject({ kind: "result", id: "req-2" });
		ws.close();
	});

	test("an unknown command is rejected with its request id", async () => {
		const ws = await connect();
		const frame = replyTo(ws, "req-3");
		ws.send(JSON.stringify({ id: "req-3", payload: { command: "selfDestruct" } }));

		expect(await frame).toMatchObject({
			kind: "error",
			id: "req-3",
			error: { code: "invalid_request" },
		});
		ws.close();
	});

	test("a failing command reports agent_unavailable and leaves the socket usable", async () => {
		const ws = await connect();
		// The injected host pool cannot connect or spawn, so no agent host can start.
		const failure = replyTo(ws, "req-4");
		ws.send(
			JSON.stringify({
				id: "req-4",
				payload: { command: "prompt", sessionId: "sess-one", text: "hi" },
			}),
		);
		expect(await failure).toMatchObject({
			kind: "error",
			id: "req-4",
			error: { code: "agent_unavailable" },
		});

		const after = replyTo(ws, "req-5");
		ws.send(JSON.stringify({ id: "req-5", payload: { command: "listSessions" } }));
		expect(await after).toMatchObject({ kind: "result", id: "req-5" });
		ws.close();
	});

	test("guarded subscribe does not attach an idle session", async () => {
		const ws = await connect();
		const reply = replyTo(ws, "req-guarded");
		ws.send(
			JSON.stringify({
				id: "req-guarded",
				payload: { command: "subscribe", sessionId: "sess-one", onlyIfRunning: true },
			}),
		);

		const guarded = await reply;
		try {
			expect(guarded).toMatchObject({
				kind: "result",
				id: "req-guarded",
				data: { subscribed: false },
			});
		} finally {
			const data = guarded.data;
			if (data && typeof data === "object" && "subscribed" in data && data.subscribed === true) {
				const cleanup = replyTo(ws, "req-guarded-cleanup");
				ws.send(
					JSON.stringify({
						id: "req-guarded-cleanup",
						payload: { command: "unsubscribe", sessionId: "sess-one" },
					}),
				);
				await cleanup;
			}
		}
		expect(await (await fetch(`${server.url}/api/health`)).json()).toEqual({
			ok: true,
			protocolVersion: PROTOCOL_VERSION,
		});
		ws.close();
	});

	test("passive subscribe never attaches an agent", async () => {
		const ws = await connect();
		const reply = replyTo(ws, "req-passive");
		ws.send(
			JSON.stringify({
				id: "req-passive",
				payload: { command: "subscribe", sessionId: "sess-one", passive: true },
			}),
		);
		expect(await reply).toMatchObject({
			kind: "result",
			id: "req-passive",
			data: { subscribed: false },
		});
		ws.close();
	});

	test("socket revocation rechecks do not update last seen", async () => {
		const authDbPath = deviceAuthDbPath(join(root, "agent"));
		const device = await createTestDevice(authDbPath, "last seen test");
		const ws = await connect({ credential: device.credential });
		try {
			const seen = async () => {
				const reply = replyTo(ws, "devices");
				ws.send(JSON.stringify({ id: "devices", payload: { command: "listDevices" } }));
				return JSON.stringify(await reply).match(/"lastSeenAt":\d+/g);
			};
			const before = await seen();
			expect(before).not.toBeNull();
			setSystemTime(Date.now() + 10 * 60 * 1000);
			expect(await seen()).toEqual(before);
		} finally {
			setSystemTime();
			ws.close();
		}
	});

	test("a revoked device receives auth-error and cannot issue commands", async () => {
		const authDbPath = deviceAuthDbPath(join(root, "agent"));
		const device = await createTestDevice(authDbPath, "revoked test");
		const ws = await connect({ credential: device.credential });
		const auth = new DeviceAuthStore(authDbPath);
		try {
			expect(auth.revokeDevice(device.device.id)).toBe(true);
		} finally {
			auth.close();
		}
		try {
			ws.send(JSON.stringify({ id: "revoked", payload: { command: "listSessions" } }));
			const first = await nextFrame(ws);
			const authError = first.kind === "auth-error" ? first : await nextFrame(ws);
			expect(authError).toMatchObject({
				kind: "auth-error",
				code: "invalid_credential",
			});
		} finally {
			ws.close();
		}
	});

	test("a revoked PC ends what it runs before it is refused, whichever check comes first", async () => {
		const authDbPath = deviceAuthDbPath(join(root, "agent"));
		for (const speaks of [true, false]) {
			const { device, credential } = await createTestDevice(authDbPath, "PC");
			const sessionId = `pc-revoked-${speaks}`;
			await mkdir(join(sessionsRoot, "pc"), { recursive: true });
			const target = { kind: "pc", deviceId: device.id, deviceName: "PC", cwd: "C:\\app" };
			const entry = {
				type: "custom",
				customType: "mica-target",
				id: "target-1",
				parentId: null,
				timestamp: "2026-08-05T00:00:00.000Z",
				data: target,
			};
			const [header, ...rest] = sessionJsonl(sessionId, root).split("\n");
			await writeFile(
				join(sessionsRoot, "pc", `${sessionId}.jsonl`),
				[header, JSON.stringify(entry), ...rest].join("\n"),
			);
			const ws = await connect({ credential, headers: { origin: "http://tauri.localhost" } });
			const registered = replyTo(ws, "host");
			const grants = [{ sessionId, grantId: crypto.randomUUID() }];
			const settings = { allowed: true, home: "C:\\", roots: [] };
			ws.send(
				JSON.stringify({
					id: "host",
					payload: { command: "registerPcHost", account: "PC\\u", settings, grants },
				}),
			);
			expect(await registered).toMatchObject({ kind: "result" });
			const kinds: unknown[] = [];
			const refused = Promise.withResolvers<void>();
			ws.addEventListener("message", (event) => {
				const { kind } = JSON.parse(String((event as MessageEvent).data));
				if (kind === "pc-grant-revoke" || kind === "auth-error") kinds.push(kind);
				if (kind === "auth-error") refused.resolve();
			});
			const auth = new DeviceAuthStore(authDbPath);
			auth.revokeDevice(device.id);
			auth.close();
			if (speaks) ws.send(JSON.stringify({ id: "late", payload: { command: "listSessions" } }));
			await refused.promise;
			expect(kinds).toEqual(["pc-grant-revoke", "auth-error"]);
			ws.close();
		}
	});

	/**
	 * Its own server, so the device list is exactly what this test paired.
	 *
	 * The shared server's database collects devices from every other test in this file,
	 * which would make counting them meaningless.
	 */
	test("a paired device mints a code, lists devices, and revokes one", async () => {
		const agentDir = join(root, "device-commands-agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const first = await createTestDevice(authDbPath, "first device");
		const deviceServer = await createMicaServer({
			port: 0,
			sessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
		});
		const ws = await connect({ target: deviceServer, credential: first.credential });
		try {
			const minted = replyTo(ws, "code-1");
			ws.send(JSON.stringify({ id: "code-1", payload: { command: "createPairingCode" } }));
			const pairing = (await minted).data as { code: string; expiresAt: number };
			expect(pairing.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
			expect(pairing.expiresAt).toBeGreaterThan(Date.now());

			// The code minted over the socket has to be the real thing: it pairs a device.
			const second = await pairDevice(deviceServer, pairing.code, "second device");

			const listed = replyTo(ws, "list-1");
			ws.send(JSON.stringify({ id: "list-1", payload: { command: "listDevices" } }));
			const listing = (await listed).data as {
				devices: DeviceIdentity[];
				currentDeviceId: string | null;
			};
			expect(listing.devices.map((device) => device.id)).toEqual([
				first.device.id,
				second.device.id,
			]);
			expect(listing.currentDeviceId).toBe(first.device.id);

			const revoked = replyTo(ws, "revoke-1");
			ws.send(
				JSON.stringify({
					id: "revoke-1",
					payload: { command: "revokeDevice", deviceId: second.device.id },
				}),
			);
			expect(await revoked).toMatchObject({
				kind: "result",
				id: "revoke-1",
				data: { revoked: true },
			});

			const after = replyTo(ws, "list-2");
			ws.send(JSON.stringify({ id: "list-2", payload: { command: "listDevices" } }));
			const remaining = (await after).data as { devices: DeviceIdentity[] };
			expect(remaining.devices.map((device) => device.id)).toEqual([first.device.id]);

			const unknown = replyTo(ws, "revoke-2");
			ws.send(
				JSON.stringify({
					id: "revoke-2",
					payload: { command: "revokeDevice", deviceId: "not-a-device" },
				}),
			);
			expect(await unknown).toMatchObject({
				kind: "result",
				id: "revoke-2",
				data: { revoked: false },
			});
		} finally {
			ws.close();
			await deviceServer.stop();
		}
	});

	test("a stopping server closes sockets without an auth error, so browsers reconnect", async () => {
		const agentDir = join(root, "stopping-agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const device = await createTestDevice(authDbPath, "stopping device");
		const stopping = await createMicaServer({
			port: 0,
			sessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
		});
		const ws = await connect({ target: stopping, credential: device.credential });
		const kinds: unknown[] = [];
		ws.addEventListener("message", (event) => {
			kinds.push(JSON.parse(String((event as MessageEvent).data)).kind);
		});
		const closed = new Promise((resolve) => ws.addEventListener("close", resolve));
		await stopping.stop();
		await closed;
		expect(kinds).not.toContain("auth-error");
	});

	test("a failed attach is announced to every client, not just the requester", async () => {
		const watcher = await connect();
		const actor = await connect();

		const announced = new Promise<Record<string, unknown>>((resolve) => {
			watcher.addEventListener("message", (event) => {
				const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
				if (frame.kind === "global-event") resolve(frame);
			});
		});

		actor.send(
			JSON.stringify({
				id: "req-7",
				payload: { command: "prompt", sessionId: "sess-one", text: "hi" },
			}),
		);

		expect(await announced).toMatchObject({
			kind: "global-event",
			event: { type: "session.attachment", sessionId: "sess-one", attachment: "failed" },
		});
		watcher.close();
		actor.close();
	});

	/*
	 * The whole point of a notice: it reaches a client that is reading a different chat.
	 *
	 * A session event never would. The hub sends one only to the sockets subscribed to
	 * that session, and a client subscribes to the one session it has open.
	 */
	test("a finished turn is announced to a client that is not subscribed to that session", async () => {
		const noticeSessionId = "sess-notice";
		const noticeCwd = "/work/notice";
		const noticeSessionsRoot = join(root, "notice-sessions");
		const projectDir = join(noticeSessionsRoot, "-work-notice");
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			join(projectDir, "2026-08-05T00-00-00-000Z_sess-notice.jsonl"),
			sessionJsonl(noticeSessionId, noticeCwd),
		);

		const agentDir = join(root, "notice-agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const device = await createTestDevice(authDbPath, "notice test");
		const harness = sessionTestHarness(noticeSessionId, noticeCwd);
		const noticeServer = await createMicaServer({
			port: 0,
			sessionsRoot: noticeSessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
			hostPool: harness.hostPool,
		});

		const reader = await connect({ target: noticeServer, credential: device.credential });
		const bystander = await connect({ target: noticeServer, credential: device.credential });
		const seenByBystander: Record<string, unknown>[] = [];
		const notice = new Promise<Record<string, unknown>>((resolve) => {
			bystander.addEventListener("message", (event) => {
				const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
				seenByBystander.push(frame);
				const body = frame.event as { type?: string } | undefined;
				if (frame.kind === "global-event" && body?.type === "session.notice") resolve(frame);
			});
		});

		try {
			// Only the reader subscribes. The bystander asks for nothing at all.
			const subscribed = replyTo(reader, "notice-subscribe");
			reader.send(
				JSON.stringify({
					id: "notice-subscribe",
					payload: { command: "subscribe", sessionId: noticeSessionId },
				}),
			);
			await expect(subscribed).resolves.toMatchObject({
				kind: "result",
				data: { subscribed: true },
			});

			harness.emit({ type: "agent.start" });
			harness.emit({ type: "agent.end" });

			expect(await notice).toMatchObject({
				kind: "global-event",
				event: { type: "session.notice", sessionId: noticeSessionId, kind: "turn.finished" },
			});

			const listed = await apiFetch(
				`${noticeServer.url}/api/sessions`,
				undefined,
				device.credential,
			);
			expect(
				((await listed.json()) as { unseenSessionResults: Record<string, string> })
					.unseenSessionResults,
			).toEqual({ [noticeSessionId]: "finished" });

			const viewed = new Promise<Record<string, unknown>>((resolve) => {
				bystander.addEventListener("message", (event) => {
					const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
					const body = frame.event as { type?: string } | undefined;
					if (frame.kind === "global-event" && body?.type === "session.viewed") resolve(frame);
				});
			});
			const viewedReply = replyTo(bystander, "notice-viewed");
			bystander.send(
				JSON.stringify({
					id: "notice-viewed",
					payload: { command: "markSessionViewed", sessionId: noticeSessionId },
				}),
			);
			expect(await viewedReply).toMatchObject({
				kind: "result",
				id: "notice-viewed",
				data: { viewed: true },
			});
			expect(await viewed).toMatchObject({
				kind: "global-event",
				event: { type: "session.viewed", sessionId: noticeSessionId },
			});

			const cleared = await apiFetch(
				`${noticeServer.url}/api/sessions`,
				undefined,
				device.credential,
			);
			expect(
				((await cleared.json()) as { unseenSessionResults: Record<string, string> })
					.unseenSessionResults,
			).toEqual({});

			/*
			 * And the bystander saw none of the session's own events. The notice is sent
			 * after the event it came from, so anything owed to this socket would have
			 * arrived before the notice did.
			 */
			expect(seenByBystander.filter((frame) => frame.kind === "session-event")).toEqual([]);
		} finally {
			reader.close();
			bystander.close();
			await noticeServer.stop();
		}
	});

	/*
	 * A question holds the turn open and has no clock behind it. A browser tab reconnects
	 * constantly, so without the replay the session stays held with no card on screen and
	 * no way to answer.
	 */
	test("a waiting question is replayed to a client that subscribes after it was asked", async () => {
		const askSessionId = "sess-ask";
		const askCwd = "/work/ask";
		const askSessionsRoot = join(root, "ask-sessions");
		const projectDir = join(askSessionsRoot, "-work-ask");
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			join(projectDir, "2026-08-05T00-00-00-000Z_sess-ask.jsonl"),
			sessionJsonl(askSessionId, askCwd),
		);

		const agentDir = join(root, "ask-agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const device = await createTestDevice(authDbPath, "ask test");
		const harness = sessionTestHarness(askSessionId, askCwd);
		const asks = new AskBroker({
			onSessionEvent: () => undefined,
		});
		const askServer = await createMicaServer({
			port: 0,
			sessionsRoot: askSessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
			hostPool: harness.hostPool,
			asks,
		});

		const ws = await connect({ target: askServer, credential: device.credential });
		try {
			// Asked before anybody subscribes, the way a reconnect leaves it.
			void asks.ask({
				sessionId: askSessionId,
				questions: [
					{
						id: "storage",
						question: "Which storage backend?",
						options: [{ label: "SQLite" }, { label: "PostgreSQL" }],
					},
				],
				signal: new AbortController().signal,
			});

			const replayed = new Promise<Record<string, unknown>>((resolve) => {
				ws.addEventListener("message", (event) => {
					const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
					const body = frame.event as { type?: string } | undefined;
					if (frame.kind === "session-event" && body?.type === "ask.snapshot") resolve(frame);
				});
			});

			ws.send(
				JSON.stringify({
					id: "ask-subscribe",
					payload: { command: "subscribe", sessionId: askSessionId },
				}),
			);

			expect(await replayed).toMatchObject({
				kind: "session-event",
				sessionId: askSessionId,
				event: {
					type: "ask.snapshot",
					asks: [{ questions: [{ id: "storage", question: "Which storage backend?" }] }],
				},
			});
			asks.cancelAllFor(askSessionId, "test ended");
			const empty = new Promise<Record<string, unknown>>((resolve) => {
				ws.addEventListener("message", (event) => {
					const frame = JSON.parse(String((event as MessageEvent).data));
					if (frame.event?.type === "ask.snapshot") resolve(frame);
				});
			});
			ws.send(
				JSON.stringify({
					id: "ask-resubscribe",
					payload: { command: "subscribe", sessionId: askSessionId },
				}),
			);
			expect(await empty).toMatchObject({ event: { type: "ask.snapshot", asks: [] } });
		} finally {
			ws.close();
			await askServer.stop();
		}
	});

	test("newSession rejects a relative cwd before spawning anything", async () => {
		// A relative path would resolve against whatever the server's cwd happens to
		// be, which is never what the caller meant.
		const ws = await connect();
		const frame = replyTo(ws, "req-6");
		ws.send(JSON.stringify({ id: "req-6", payload: { command: "newSession", cwd: "work/a" } }));

		expect(await frame).toMatchObject({ kind: "error", error: { code: "invalid_request" } });
		ws.close();
	});

	test("newSession surfaces a spawn failure rather than a phantom session", async () => {
		// The injected host pool cannot connect or spawn, so no agent host can start.
		const ws = await connect();
		const frame = replyTo(ws, "req-7");
		ws.send(JSON.stringify({ id: "req-7", payload: { command: "newSession", cwd: "/work/a" } }));

		expect(await frame).toMatchObject({ kind: "error", error: { code: "agent_unavailable" } });

		// Nothing was left attached by the failed attempt.
		expect(await (await fetch(`${server.url}/api/health`)).json()).toEqual({
			ok: true,
			protocolVersion: PROTOCOL_VERSION,
		});
		ws.close();
	});

	test("listDirectories walks real directories and rejects relative paths", async () => {
		const ws = await connect();

		const ok = replyTo(ws, "dir-1");
		ws.send(
			JSON.stringify({ id: "dir-1", payload: { command: "listDirectories", path: sessionsRoot } }),
		);
		const listing = (await ok) as { kind: string; data?: { entries: Array<{ name: string }> } };
		expect(listing.kind).toBe("result");
		// The sessions root contains one project directory in these fixtures.
		expect(listing.data?.entries.some((entry) => entry.name === "-work-a")).toBe(true);

		const bad = replyTo(ws, "dir-2");
		ws.send(
			JSON.stringify({
				id: "dir-2",
				payload: { command: "listDirectories", path: "not/absolute" },
			}),
		);
		expect(await bad).toMatchObject({ kind: "error", error: { code: "invalid_request" } });

		ws.close();
	});

	test("listDirectories 404s a path that does not exist", async () => {
		const ws = await connect();
		const frame = replyTo(ws, "dir-3");
		ws.send(
			JSON.stringify({
				id: "dir-3",
				payload: { command: "listDirectories", path: join(root, "nope") },
			}),
		);
		expect(await frame).toMatchObject({ kind: "error", error: { code: "session_not_found" } });
		ws.close();
	});

	test("only a client watching a session may answer its approvals", async () => {
		/*
		 * The approval id used to be the entire authorization, so any connected socket
		 * could allow a tool call for a session it had never subscribed to — in a
		 * directory it had never seen.
		 */
		const ws = await connect();
		try {
			const reply = replyTo(ws, "r1");
			ws.send(
				JSON.stringify({
					id: "r1",
					payload: {
						command: "resolveApproval",
						sessionId: "s-not-mine",
						approvalId: "apr_whatever",
						allow: true,
					},
				}),
			);
			const frame = await reply;
			expect(frame.kind).toBe("error");
			expect(JSON.stringify(frame)).toMatch(/subscribed/);
		} finally {
			ws.close();
		}
	});
	test("only a client watching a session may trust its repository", async () => {
		const ws = await connect();
		const reply = replyTo(ws, "trust");
		ws.send(
			JSON.stringify({
				id: "trust",
				payload: { command: "setProjectTrust", sessionId: "s-not-mine", trusted: true },
			}),
		);
		expect(JSON.stringify(await reply)).toMatch(/subscribed/);
		ws.close();
	});
	test("authorizes terminal commands by subscription and routes PTY input and output", async () => {
		const terminalSessionId = "terminal-session";
		const terminalCwd = join(root, "terminal-cwd");
		const terminalSessionsRoot = join(root, "terminal-sessions");
		await mkdir(terminalCwd);
		const projectDir = join(terminalSessionsRoot, "-terminal-project");
		await mkdir(projectDir, { recursive: true });
		await writeFile(
			join(projectDir, "2026-08-05T00-00-00-000Z_terminal.jsonl"),
			sessionJsonl(terminalSessionId, terminalCwd),
		);

		const agentDir = join(root, "terminal-agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const device = await createTestDevice(authDbPath, "terminal test");
		const terminalHarness = sessionTestHarness(terminalSessionId, terminalCwd);
		const terminalServer = await createMicaServer({
			port: 0,
			sessionsRoot: terminalSessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
			hostPool: terminalHarness.hostPool,
			terminalFactory: terminalHarness.terminalFactory,
		});
		const ws = await connect({ target: terminalServer, credential: device.credential });
		const nextTerminalEvent = (): Promise<Record<string, unknown>> =>
			new Promise((resolve) => {
				const onMessage = (event: Event) => {
					const frame = JSON.parse(String((event as MessageEvent).data)) as Record<string, unknown>;
					if (frame.kind !== "terminal-event") return;
					ws.removeEventListener("message", onMessage);
					resolve(frame);
				};
				ws.addEventListener("message", onMessage);
			});

		try {
			const unauthorized = replyTo(ws, "terminal-unauthorized");
			ws.send(
				JSON.stringify({
					id: "terminal-unauthorized",
					payload: { command: "openTerminal", sessionId: terminalSessionId, cols: 80, rows: 24 },
				}),
			);
			await expect(unauthorized).resolves.toMatchObject({
				kind: "error",
				error: { code: "invalid_request" },
			});
			expect(terminalHarness.current()).toBeUndefined();

			const subscription = replyTo(ws, "terminal-subscribe");
			ws.send(
				JSON.stringify({
					id: "terminal-subscribe",
					payload: { command: "subscribe", sessionId: terminalSessionId },
				}),
			);
			await expect(subscription).resolves.toMatchObject({
				kind: "result",
				data: { subscribed: true },
			});

			const opened = replyTo(ws, "terminal-open");
			ws.send(
				JSON.stringify({
					id: "terminal-open",
					payload: { command: "openTerminal", sessionId: terminalSessionId, cols: 80, rows: 24 },
				}),
			);
			const openedFrame = await opened;
			expect(openedFrame).toMatchObject({ kind: "result", id: "terminal-open" });
			const openedData = openedFrame.data;
			if (!openedData || typeof openedData !== "object" || !("terminal" in openedData)) {
				throw new Error("openTerminal returned no terminal");
			}
			const terminalId = TerminalInfoSchema.parse(openedData.terminal).id;
			expect(terminalId).toMatch(/^[0-9a-f-]{36}$/);
			expect(terminalHarness.current()).toBeDefined();

			const output = nextTerminalEvent();
			terminalHarness.current()?.push("mica-terminal-output\\n");
			await expect(output).resolves.toMatchObject({
				kind: "terminal-event",
				terminalId,
				event: { type: "terminal.output", data: "mica-terminal-output\\n" },
			});

			const input = replyTo(ws, "terminal-input");
			ws.send(
				JSON.stringify({
					id: "terminal-input",
					payload: { command: "terminalInput", terminalId, data: "echo from test\\n" },
				}),
			);
			await expect(input).resolves.toMatchObject({
				kind: "result",
				data: { written: true },
			});
			expect(terminalHarness.current()?.writes).toEqual(["echo from test\\n"]);

			const unsubscribed = replyTo(ws, "terminal-unsubscribe");
			ws.send(
				JSON.stringify({
					id: "terminal-unsubscribe",
					payload: { command: "unsubscribe", sessionId: terminalSessionId },
				}),
			);
			await expect(unsubscribed).resolves.toMatchObject({
				kind: "result",
				data: { unsubscribed: true },
			});

			const closed = replyTo(ws, "terminal-close");
			ws.send(
				JSON.stringify({ id: "terminal-close", payload: { command: "closeTerminal", terminalId } }),
			);
			await expect(closed).resolves.toMatchObject({
				kind: "result",
				data: { closed: true, terminalId },
			});
			expect(terminalHarness.current()?.stopCount).toBe(1);
		} finally {
			ws.close();
			await terminalServer.stop();
		}
	});

	test("with terminals disabled a terminal command says so instead of failing opaquely", async () => {
		// What `--no-terminal` promises: a client can report why the pane is unavailable.
		const agentDir = join(root, "no-terminal-agent");
		const authDbPath = deviceAuthDbPath(agentDir);
		const device = await createTestDevice(authDbPath, "no terminal test");
		const disabledServer = await createMicaServer({
			port: 0,
			sessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath,
			log: () => undefined,
			terminalsEnabled: false,
		});
		const ws = await connect({ target: disabledServer, credential: device.credential });
		try {
			const reply = replyTo(ws, "no-terminal");
			ws.send(
				JSON.stringify({
					id: "no-terminal",
					payload: {
						command: "detachTerminal",
						terminalId: "00000000-0000-4000-8000-000000000000",
					},
				}),
			);
			expect(await reply).toMatchObject({
				kind: "error",
				id: "no-terminal",
				error: { code: "invalid_state", message: "terminals are not enabled" },
			});
		} finally {
			ws.close();
			await disabledServer.stop();
		}
	});
});

describe("origin and handshake guards", () => {
	/**
	 * Raw upgrade attempt, so a refusal is visible as a status rather than an opaque
	 * socket error.
	 */
	async function upgrade(headers: Record<string, string>): Promise<number> {
		const response = await fetch(`http://${server.hostname}:${server.port}/ws`, {
			headers: {
				connection: "Upgrade",
				upgrade: "websocket",
				"sec-websocket-version": "13",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
				...headers,
			},
		});
		// Bun leaves the body unread on a rejected upgrade otherwise.
		await response.text().catch(() => undefined);
		return response.status;
	}
	async function frame(ws: WebSocket): Promise<Record<string, unknown>> {
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		ws.addEventListener(
			"message",
			(event) => resolve(JSON.parse(String((event as MessageEvent).data))),
			{ once: true },
		);
		return promise;
	}

	test("a page on another origin cannot connect", async () => {
		/*
		 * The finding this exists for. WebSocket is exempt from the same-origin policy,
		 * so before this any site the user had open could reach loopback and drive the
		 * agent — including writing settings that outlive the process.
		 */
		expect(await upgrade({ origin: "https://evil.example" })).toBe(403);
	});

	test("a page on another origin cannot connect even holding a device credential", async () => {
		expect(
			await upgrade({
				origin: "https://evil.example",
				authorization: `Bearer ${serverCredential}`,
			}),
		).toBe(403);
	});

	test("a frame too large for a handshake is refused before it is read", async () => {
		const ws = new WebSocket(`ws://${server.hostname}:${server.port}/ws`);
		try {
			await frame(ws);
			// Valid otherwise, so only its size can be what is wrong.
			ws.send(
				JSON.stringify({ kind: "authenticate", credential: serverCredential }) + " ".repeat(9_000),
			);
			expect(await frame(ws)).toMatchObject({ kind: "auth-error", code: "invalid_request" });
		} finally {
			ws.close();
		}
	});

	test("an originless caller upgrades, then must complete the handshake", async () => {
		const ws = new WebSocket(`ws://${server.hostname}:${server.port}/ws`);
		try {
			expect(await frame(ws)).toEqual({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			ws.send(JSON.stringify({ id: "not-a-handshake", payload: {} }));
			expect(await frame(ws)).toMatchObject({
				kind: "auth-error",
				code: "invalid_request",
			});
		} finally {
			ws.close();
		}
	});

	test("the server's own origin connects and authenticates", async () => {
		const ws = new WebSocket(`ws://${server.hostname}:${server.port}/ws`, {
			headers: { origin: `http://${server.hostname}:${server.port}` },
		} as unknown as string[]);
		try {
			expect(await frame(ws)).toEqual({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			ws.send(JSON.stringify({ kind: "authenticate", credential: serverCredential }));
			expect(await frame(ws)).toMatchObject({ kind: "authenticated" });
		} finally {
			ws.close();
		}
	});
});

describe("the model list", () => {
	test("is cached independently for each session", () => {
		const cache = new ModelCache();
		expect(cache.get("session-a")).toBeNull();
		expect(cache.get("session-b")).toBeNull();

		cache.set("session-a", [{ provider: "anthropic", id: "claude-sonnet-5", thinkingLevels: [] }]);
		expect(cache.get("session-a")).toHaveLength(1);
	});

	test("does not share one session's filtered catalog with another", () => {
		const cache = new ModelCache();
		cache.set("session-a", [{ provider: "anthropic", id: "claude-sonnet-5", thinkingLevels: [] }]);
		cache.set("session-b", [{ provider: "openai", id: "gpt-5.6", thinkingLevels: ["high"] }]);

		expect(cache.get("session-a")).toMatchObject([{ provider: "anthropic" }]);
		expect(cache.get("session-b")).toMatchObject([{ provider: "openai" }]);
	});

	test("a settings write drops every session cache", () => {
		const cache = new ModelCache();
		cache.set("session-a", [{ provider: "anthropic", id: "claude-sonnet-5", thinkingLevels: [] }]);
		cache.clear();

		expect(cache.get("session-a")).toBeNull();
	});
});
describe("context-aware model catalog dispatch", () => {
	test("returns the initial catalog and preserves configured defaults across refresh", async () => {
		const agentDir = join(root, "directory-default-agent");
		await mkdir(agentDir, { recursive: true });
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({
				defaultProvider: "openai-codex",
				defaultModel: "gpt-5.6-sol",
				defaultThinkingLevel: "high",
			}),
		);
		const refresh = Promise.withResolvers<void>();
		const catalogModels = [fixtureModel({ provider: "openai-codex", id: "gpt-5.6-sol" })];
		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => catalogModels,
				refresh: async () => {
					await refresh.promise;
					catalogModels.push(fixtureModel({ provider: "openrouter", id: "z-ai/glm-4.7:max" }));
				},
				close: () => undefined,
			}),
		});
		const context = {
			agentDir,
			store: {},
			supervisor: {},
			hub: {},
			approvals: {},
			settings: new SettingsStore({ agentDir }),
			models: new ModelCache(),
			preferences: new UiPreferencesStore(join(agentDir, "mica", "ui.json")),
			catalog,
		} as unknown as DispatchContext;

		await expect(
			dispatch({ command: "listModelsForDirectory", cwd: "/work/default" }, context),
		).resolves.toMatchObject({
			defaultModel: { provider: "openai-codex", id: "gpt-5.6-sol" },
			defaultThinkingLevel: "high",
			status: "refreshing",
		});
		await expect(
			dispatch({ command: "listModelsForDirectory", experience: "chat" }, context),
		).resolves.toMatchObject({ status: "refreshing" });
		refresh.resolve();
		await catalog.listDetached();
		await expect(
			dispatch({ command: "listModelsForDirectory", experience: "chat" }, context),
		).resolves.toMatchObject({
			defaultModel: { provider: "openai-codex", id: "gpt-5.6-sol" },
			status: "ready",
			models: expect.arrayContaining([expect.objectContaining({ id: "z-ai/glm-4.7:max" })]),
		});
		/*
		 * A model id containing a colon, which used to need the catalog consulted to
		 * tell it apart from an effort suffix. Two fields cannot be ambiguous, so the
		 * id survives whatever it contains.
		 */
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ defaultProvider: "openrouter", defaultModel: "z-ai/glm-4.7:max" }),
		);
		await expect(
			dispatch({ command: "listModelsForDirectory", cwd: "/work/default" }, context),
		).resolves.toMatchObject({
			defaultModel: { provider: "openrouter", id: "z-ai/glm-4.7:max" },
		});

		await catalog.close();
	});

	test("persists hidden model preferences and refreshes cached model results", async () => {
		const agentDir = join(root, "hidden-model-agent");
		const preferences = new UiPreferencesStore(join(agentDir, "mica", "ui.json"));
		const model: ModelInfo = {
			provider: "anthropic",
			id: "claude-sonnet-5",
			thinkingLevels: [],
		};
		const session = {
			id: "hidden-model-session",
			path: "/sessions/hidden-model.jsonl",
			cwd: "/work/hidden-model",
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		};
		const events: unknown[] = [];
		const context = {
			store: { find: async () => session },
			supervisor: { get: () => null, liveSessions: () => [] },
			hub: { broadcastGlobalEvent: (event: unknown) => events.push(event) },
			approvals: {},
			settings: new SettingsStore({ agentDir }),
			models: new ModelCache(),
			preferences,
			catalog: {
				list: async () => ({ models: [model], status: "ready", hidden: [] }),
			},
		} as unknown as DispatchContext;

		await expect(
			dispatch({ command: "listModels", sessionId: session.id }, context),
		).resolves.toMatchObject({ hidden: [] });
		await expect(
			dispatch({ command: "setHiddenModels", hidden: ["anthropic/claude-sonnet-5"] }, context),
		).resolves.toEqual({ hidden: ["anthropic/claude-sonnet-5"] });
		expect(new UiPreferencesStore(join(agentDir, "mica", "ui.json")).hiddenModels()).toEqual([
			"anthropic/claude-sonnet-5",
		]);
		await expect(
			dispatch({ command: "listModels", sessionId: session.id }, context),
		).resolves.toMatchObject({ hidden: ["anthropic/claude-sonnet-5"] });
		expect(events).toEqual([{ type: "models.updated", sessionIds: [session.id] }]);

		await expect(dispatch({ command: "setHiddenModels", hidden: [] }, context)).resolves.toEqual({
			hidden: [],
		});
		await expect(
			dispatch({ command: "listModels", sessionId: session.id }, context),
		).resolves.toMatchObject({ hidden: [] });
	});
	test("shares archive changes through preferences, list responses, and global events", async () => {
		const agentDir = join(root, "archived-session-agent");
		const preferences = new UiPreferencesStore(join(agentDir, "mica", "ui.json"));
		const session: SessionSummary = {
			id: "archived-session",
			path: "/sessions/archived-session.jsonl",
			cwd: "/work/archived",
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		};
		const events: unknown[] = [];
		const removedSearchSessions: string[] = [];
		const context = {
			agentDir,
			store: {
				list: async () => ({ sessions: [session], skippedProjects: 0 }),
				find: async () => null,
				removeSearchSession: async (sessionId: string) => {
					removedSearchSessions.push(sessionId);
				},
			},
			supervisor: {
				streamingSessionIds: () => [],
				liveSessions: () => [session],
				cleanupArchivedWorkspace: async () => undefined,
				deleteSession: async () => undefined,
			},
			hub: { broadcastGlobalEvent: (event: unknown) => events.push(event) },
			approvals: {},
			settings: new SettingsStore({ agentDir }),
			models: new ModelCache(),
			preferences,
		} as unknown as DispatchContext;
		await expect(
			dispatch(
				{ command: "setSessionArchived", sessionId: "missing-session", archived: true },
				context,
			),
		).rejects.toMatchObject({ code: "session_not_found" });

		await expect(
			dispatch({ command: "setSessionArchived", sessionId: session.id, archived: true }, context),
		).resolves.toEqual({ sessionId: session.id, archived: true });
		await expect(dispatch({ command: "listSessions" }, context)).resolves.toMatchObject({
			archivedSessionIds: [session.id],
		});
		expect(events).toEqual([
			{ type: "session.archive.changed", sessionId: session.id, archived: true },
		]);
		const folder = { id: "f1", name: "Plans", experience: "code" } as const;
		const folders = [{ ...folder, sessionIds: [session.id] }];
		await expect(dispatch({ command: "setSessionFolders", folders }, context)).resolves.toEqual(
			folders,
		);
		expect(events.at(-1)).toEqual({ type: "session.folders.changed", folders });
		await expect(dispatch({ command: "listSessions" }, context)).resolves.toMatchObject({
			sessionFolders: folders,
		});
		await expect(
			dispatch({ command: "deleteSession", sessionId: session.id }, context),
		).resolves.toEqual({ deleted: true });
		expect(removedSearchSessions).toEqual([session.id]);
		expect(preferences.archivedSessionIds()).toEqual([]);
		expect(events).toContainEqual({
			type: "session.folders.changed",
			folders: [{ ...folder, sessionIds: [] }],
		});
	});

	test("uses a detached snapshot, coalesces it, invalidates it, and prefers a live runner", async () => {
		const detached: SessionSummary = {
			id: "detached",
			path: "/sessions/detached.jsonl",
			cwd: "/work/detached",
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		};
		/*
		 * Expectations come from the real mapper, because this test is about
		 * caching, refresh, and failure, not about how a model is mapped. Writing
		 * the mapped shape out by hand is what let the catalog and the host drift.
		 */
		const initialRaw = fixtureModel({ provider: "openai", id: "gpt-5.5" });
		const initial: ModelInfo = toModelInfo(initialRaw);
		const refreshedRaw = fixtureModel({
			provider: "anthropic",
			id: "claude-sonnet-5",
			reasoning: true,
		});
		const refreshed: ModelInfo = toModelInfo(refreshedRaw);
		let factoryCalls = 0;
		let attachCalls = 0;
		let refreshGate = Promise.withResolvers<void>();
		let refreshStarted = Promise.withResolvers<void>();
		let notifyUpdate!: (result: ModelCatalogResult) => void;
		let cache!: ModelCache;
		let catalogModels: Model<Api>[] = [initialRaw];
		const catalog = new ModelCatalog({
			factory: async () => {
				factoryCalls += 1;
				return {
					getAvailable: async () => catalogModels,
					refresh: async () => {
						refreshStarted.resolve();
						await refreshGate.promise;
						catalogModels = [initialRaw, refreshedRaw];
					},
					close: () => undefined,
				};
			},
			onUpdate: (sessionIds, result) => {
				for (const sessionId of sessionIds) cache.setResult(sessionId, result, "shared");
				notifyUpdate(result);
			},
		});
		cache = new ModelCache();
		const settings = new SettingsStore({ agentDir: join(root, "catalog-agent") });
		const context: DispatchContext = {
			store: { find: async (id: string) => (id === detached.id ? detached : null) },
			supervisor: {
				get: () => null,
				liveSessions: () => [],
				attach: async () => {
					attachCalls += 1;
					throw new Error("detached catalog must not attach");
				},
			},
			hub: {} as never,
			approvals: {} as never,
			settings,
			models: cache,
			preferences: new UiPreferencesStore(join(root, "catalog-agent", "mica", "ui.json")),
			catalog,
		} as unknown as DispatchContext;
		const first = (await dispatch(
			{ command: "listModels", sessionId: detached.id },
			context,
		)) as ModelCatalogResult;
		expect(first).toEqual({ models: [initial], status: "refreshing", hidden: [] });
		expect(attachCalls).toBe(0);
		expect(factoryCalls).toBe(1);

		const second = (await dispatch(
			{ command: "listModels", sessionId: detached.id },
			context,
		)) as ModelCatalogResult;
		expect(second.status).toBe("refreshing");
		expect(second.models).toEqual([initial]);
		expect(factoryCalls).toBe(1);

		const updated = new Promise<ModelCatalogResult>((resolve) => {
			notifyUpdate = resolve;
		});
		refreshGate.resolve();
		await updated;

		cache.setResult(detached.id, first, "shared");
		const ready = (await dispatch(
			{ command: "listModels", sessionId: detached.id },
			context,
		)) as ModelCatalogResult;
		expect(ready).toEqual({ models: [initial, refreshed], status: "ready", hidden: [] });
		expect(attachCalls).toBe(0);

		await dispatch(
			{
				command: "setSetting",
				sessionId: detached.id,
				scope: "global",
				key: "steeringMode",
				value: "all",
			},
			context,
		);
		expect(cache.getResult(detached.id)).toBeNull();

		const liveModel: ModelInfo = { provider: "openai", id: "gpt-5.6", thinkingLevels: ["high"] };
		const liveCache = new ModelCache();
		let liveListCalls = 0;
		let attached = true;
		const liveRunner = {
			listModels: async () => {
				liveListCalls += 1;
				return [liveModel];
			},
		};
		refreshGate = Promise.withResolvers<void>();
		refreshStarted = Promise.withResolvers<void>();
		const liveContext = {
			...context,
			models: liveCache,
			supervisor: {
				get: (id: string) => (id === "live" && attached ? liveRunner : null),
				liveSessions: () => [{ ...detached, id: "live" }],
				attach: async () => {
					attachCalls += 1;
					throw new Error("live catalog test should not attach");
				},
				assertCommandAllowed: () => {},
				touch: () => {},
				noteWatchers: () => {},
			},
		} as unknown as DispatchContext;
		const liveRequest = dispatch({ command: "listModels", sessionId: "live" }, liveContext);
		await refreshStarted.promise;
		expect(liveListCalls).toBe(0);
		refreshGate.resolve();
		const live = (await liveRequest) as ModelCatalogResult;
		expect(live).toEqual({ models: [liveModel], status: "ready", hidden: [] });
		expect(liveCache.getResult("live")).toEqual(live);

		attached = false;
		liveCache.setResult("live", ready, "shared");
		expect(await dispatch({ command: "listModels", sessionId: "live" }, liveContext)).toEqual(live);
		expect(liveListCalls).toBe(1);
		expect(attachCalls).toBe(0);

		await catalog.close();
	});
	test("retries a failed detached catalog instead of serving the cached failure", async () => {
		const detached: SessionSummary = {
			id: "failed-detached",
			path: "/sessions/failed-detached.jsonl",
			cwd: "/work/failed-detached",
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		};
		const rawModel = fixtureModel({ provider: "openai", id: "gpt-5.5" });
		const model: ModelInfo = toModelInfo(rawModel);
		const refreshGate = Promise.withResolvers<void>();
		let refreshCalls = 0;
		const updates: ModelCatalogResult[] = [];
		const waiters = new Map<
			ModelCatalogResult["status"],
			Array<(result: ModelCatalogResult) => void>
		>();
		const waitForUpdate = (status: ModelCatalogResult["status"]): Promise<ModelCatalogResult> => {
			const update = updates.find((candidate) => candidate.status === status);
			if (update) return Promise.resolve(update);
			const waiter = Promise.withResolvers<ModelCatalogResult>();
			const current = waiters.get(status) ?? [];
			current.push(waiter.resolve);
			waiters.set(status, current);
			return waiter.promise;
		};
		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => [rawModel],
				refresh: async () => {
					refreshCalls += 1;
					if (refreshCalls === 1) await refreshGate.promise;
				},
				close: () => undefined,
			}),
			onUpdate: (_sessionIds, result) => {
				cache.setResult(detached.id, result, "shared");
				updates.push(result);
				for (const resolve of waiters.get(result.status) ?? []) resolve(result);
				waiters.delete(result.status);
			},
		});
		const cache = new ModelCache();
		const context = {
			store: { find: async (id: string) => (id === detached.id ? detached : null) },
			supervisor: { get: () => null, liveSessions: () => [] },
			hub: {} as never,
			approvals: {} as never,
			settings: {} as never,
			models: cache,
			preferences: new UiPreferencesStore(join(root, "failed-catalog-agent", "mica", "ui.json")),
			catalog,
		} as unknown as DispatchContext;

		const first = (await dispatch(
			{ command: "listModels", sessionId: detached.id },
			context,
		)) as ModelCatalogResult;
		expect(first).toEqual({ models: [model], status: "refreshing", hidden: [] });
		const failedUpdate = waitForUpdate("failed");
		refreshGate.reject(new Error("provider unavailable"));
		expect(await failedUpdate).toEqual({ models: [model], status: "failed", hidden: [] });
		expect(cache.getResult(detached.id)?.status).toBe("failed");

		const retry = (await dispatch(
			{ command: "listModels", sessionId: detached.id },
			context,
		)) as ModelCatalogResult;
		expect(retry).toEqual({ models: [model], status: "refreshing", hidden: [] });
		expect(refreshCalls).toBe(2);
		expect(await waitForUpdate("ready")).toEqual({ models: [model], status: "ready", hidden: [] });

		await catalog.close();
	});
});
