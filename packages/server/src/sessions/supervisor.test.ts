import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createHostRuntime, serveHost } from "@mica/agent-host";
import { connectHost, type HostClient, type HostSessionClient } from "@mica/agent-host/client";
import {
	type ChatMessage,
	type ExecutionTarget,
	type GlobalEvent,
	type ModelRole,
	type PcOperation,
	projectMachines,
	type SessionEvent,
	type SessionState,
	type SessionStats,
	type SessionSummary,
} from "@mica/protocol";
import { grantAdmission } from "../../../agent-host/src/admission-fixture.ts";
import { PC_TOOL_NAMES } from "../../../agent-host/src/chat.ts";
import { ApprovalBroker } from "../approvals/broker.ts";
import { ArtifactStore } from "../artifacts/store.ts";
import { AskBroker } from "../asks/broker.ts";
import type { BrowserTabRegistry } from "../browser/registry.ts";
import { type DispatchContext, dispatch } from "../dispatch.ts";
import { GitHubClient } from "../github/client.ts";
import { GitHubWatches } from "../github/watches.ts";
import type { PcAccessService, PcSubject } from "../pc/access.ts";
import { PlanCoordinator } from "../plan/coordinator.ts";
import { ServiceManager } from "../services/manager.ts";
import { HostPool, type HostPoolOptions, socketPathFor } from "./host-pool.ts";
import { InterruptedWork } from "./interrupted-work.ts";
import { ProjectTrust } from "./project-trust.ts";
import { SessionStore } from "./store.ts";
import { SessionSupervisor, type SupervisorOptions } from "./supervisor.ts";

const roots: string[] = [];

/** For a project without a PC. */
const noPcs = {
	machines: () => [],
	machine: () => undefined,
	otherPcSubject: () => {
		throw new Error("no PC");
	},
	workFolder: async () => "",
};

afterEach(async () => {
	// Taking the whole list at once, so nothing has to assert the pop found something.
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function state(
	sessionId: string,
	sessionPath: string,
	overrides: Partial<SessionState> = {},
): SessionState {
	return {
		sessionId,
		sessionPath,
		model: { provider: "faux", id: "faux-1" },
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
		...overrides,
	};
}

const stats: SessionStats = {
	sessionId: "s1",
	sessionPath: "/tmp/s1.jsonl",
	userMessages: 0,
	assistantMessages: 0,
	toolCalls: 0,
	toolResults: 0,
	totalMessages: 0,
	tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	premiumRequests: 0,
	cost: 0,
};

type ToolCall = {
	callId: string;
	name: string;
	arguments: unknown;
	rootSessionId?: string;
	agentId?: string;
	cwd?: string;
};
type FakeSession = {
	key: string;
	opened: Array<Record<string, unknown>>;
	/** Every command the runner sent, so a test can see what reached the host. */
	sent: Array<Record<string, unknown>>;
	closed: boolean;
	closeCalls: number;
	state: SessionState;
	open: (
		options: Record<string, unknown>,
	) => Promise<{ state: SessionState; sessionPath?: string }>;
	send: (command: Record<string, unknown>) => Promise<unknown>;
	emit: (event: SessionEvent) => void;
	emitGone: (reason: string) => void;
	onEvent: (listener: (event: SessionEvent, seq: number) => void) => () => void;
	callTool: (call: ToolCall) => Promise<{ output: string; isError?: boolean; handoff?: boolean }>;
	emitHandoff: (handoff: { callId: string; leafId: string }) => void;
	onHandoff: (listener: FakeSession["emitHandoff"]) => () => void;
	onToolCall: (listener: (call: ToolCall) => void) => () => void;
	onApproval: (
		listener: (request: { requestId: string; toolName: string; input: unknown }) => void,
	) => () => void;
	onGone: (listener: (reason: string) => void) => () => void;
	onGap: (listener: (gap: unknown) => void) => () => void;
	resolveToolCall: HostSessionClient["resolveToolCall"];
	resolveApproval: (requestId: string, allow: boolean, reason?: string) => Promise<void>;
	close: () => Promise<void>;
};
type FakeClient = {
	/** Entry ids the supervisor asked this host to move to. */
	branchCalls: string[];
	/** Branches the supervisor asked this host to read from, when reopening. */
	setLeafCalls: Array<string | null>;
	cwd: string;
	client: HostClient;
	sessions: Map<string, FakeSession>;
	closeCalls: number;
};

type HarnessOptions = {
	interruptedWork?: InterruptedWork;
	resumeState?: "resumed" | "running" | "finished";
	restartWindowMs?: number;
	archived?: string[];
	sessions?: Array<Pick<SessionSummary, "id" | "path" | "cwd" | "experience" | "target">>;
	pc?: SupervisorOptions["pc"];
	projectTrust?: ProjectTrust;
	artifacts?: ArtifactStore;
	projects?: SupervisorOptions["projects"];
	github?: SupervisorOptions["github"];
	services?: SupervisorOptions["services"];
	browser?: BrowserTabRegistry;
	maxHosts?: number;
	maxSessionsPerHost?: number;
	idleTimeoutMs?: number;
	viewerGraceMs?: number;
	deletionRoot?: string;
	holdOpen?: Promise<void>;
	/** Roles the supervisor can resolve, as `readModelRoles` would return them. */
	modelRoles?: ModelRole[];
	/** The server-configured model, as `mica-server` embedders may set it. */
	model?: string;
	/** Leaves already stored when the supervisor starts, as a restart would find them. */
	sessionLeaves?: Record<string, string>;
	/** Whether the host agrees to move to the stored leaf. */
	branchCancelled?: boolean;
	/** Entry ids the session file no longer holds. */
	missingEntries?: string[];
	/** The host fails to restore the branch for a reason other than a missing entry. */
	setLeafFails?: boolean;
	/** Held before a connect to this directory returns, so one host can be slow. */
	connectGate?: (cwd: string) => Promise<void> | undefined;
	worktree?: { cwd: string; repoRoot: string };
	worktreeBranch?: string;
};

function makeClient(cwd: string, options: HarnessOptions): FakeClient {
	const sessions = new Map<string, FakeSession>();
	const branchCalls: string[] = [];
	const setLeafCalls: Array<string | null> = [];
	const closeListeners = new Set<(reason: string) => void>();
	let closeCalls = 0;
	let sequence = 0;

	function getSession(key: string): FakeSession {
		const existing = sessions.get(key);
		if (existing) return existing;
		const eventListeners = new Set<(event: SessionEvent, seq: number) => void>();
		const toolListeners = new Set<(call: ToolCall) => void>();
		const handoffListeners = new Set<FakeSession["emitHandoff"]>();
		const approvalListeners = new Set<
			(request: { requestId: string; toolName: string; input: unknown }) => void
		>();
		const goneListeners = new Set<(reason: string) => void>();
		const gapListeners = new Set<(gap: unknown) => void>();
		const toolResults = new Map<
			string,
			(result: Awaited<ReturnType<FakeSession["callTool"]>>) => void
		>();
		const fake: FakeSession = {
			key,
			opened: [],
			sent: [],
			closed: false,
			closeCalls: 0,
			state: state(key, `/sessions/${key}.jsonl`),
			open: async (openOptions) => {
				if (fake.opened.length === 0 && options.holdOpen) await options.holdOpen;
				fake.closed = false;
				fake.opened.push(openOptions);
				if (typeof openOptions.sessionPath === "string") {
					fake.state = state(key, openOptions.sessionPath);
				} else {
					const freshId = `created-${fake.opened.length}`;
					const directory = dirname(fake.state.sessionPath ?? "/tmp");
					fake.state = state(freshId, join(directory, `${freshId}.jsonl`));
				}
				return { state: fake.state, sessionPath: fake.state.sessionPath };
			},
			send: async (command) => {
				fake.sent.push(command);
				switch (command.type) {
					case "session.state":
						return { kind: "state", state: fake.state };
					case "session.stats":
						return {
							kind: "stats",
							stats: {
								...stats,
								sessionId: fake.state.sessionId,
								sessionPath: fake.state.sessionPath,
							},
						};
					case "session.messages":
						return { kind: "messages", messages: [], totalMessages: 0 };
					case "session.setHostTools":
						return { kind: "toolNames", names: [] };
					case "session.rename":
						fake.state = state(fake.state.sessionId, fake.state.sessionPath ?? "", {
							sessionName: String(command.title),
						});
						return { kind: "rename", applied: true, title: String(command.title) };
					case "session.branch":
						branchCalls.push(String(command.entryId));
						return {
							kind: "branch",
							cancelled: options.branchCancelled === true,
							text: "",
						};
					case "session.setLeaf": {
						const target = command.leafId as string | null;
						if (target !== null && (options.missingEntries ?? []).includes(target)) {
							const gone = new Error(`entry ${target} is not in this session`);
							(gone as { code?: string }).code = "bad_request";
							throw gone;
						}
						if (options.setLeafFails === true) throw new Error("host is not answering");
						setLeafCalls.push(target);
						return { kind: "ok", leafId: target };
					}
					case "session.resumeInterrupted":
						return { kind: "interruptedResume", state: options.resumeState };
					case "session.prompt":
						fake.emit({ type: "agent.start" });
						fake.emit({ type: "agent.end" });
						return { kind: "ok" };
					default:
						return { kind: "ok" };
				}
			},
			emit: (event) => {
				sequence += 1;
				for (const listener of eventListeners) listener(event, sequence);
			},
			callTool: (call) => {
				const result = Promise.withResolvers<Awaited<ReturnType<FakeSession["callTool"]>>>();
				toolResults.set(call.callId, result.resolve);
				for (const listener of toolListeners) listener(call);
				return result.promise;
			},
			emitHandoff: (handoff) => {
				for (const listener of handoffListeners) listener(handoff);
			},
			onHandoff: (listener) => {
				handoffListeners.add(listener);
				return () => handoffListeners.delete(listener);
			},
			emitGone: (reason) => {
				for (const listener of goneListeners) listener(reason);
			},
			onEvent: (listener) => {
				eventListeners.add(listener);
				return () => eventListeners.delete(listener);
			},
			onToolCall: (listener) => {
				toolListeners.add(listener);
				return () => toolListeners.delete(listener);
			},
			onApproval: (listener) => {
				approvalListeners.add(listener);
				return () => approvalListeners.delete(listener);
			},
			onGone: (listener) => {
				goneListeners.add(listener);
				return () => goneListeners.delete(listener);
			},
			onGap: (listener) => {
				gapListeners.add(listener);
				return () => gapListeners.delete(listener);
			},
			resolveToolCall: async (callId, output, isError, _details, _images, _terminate, handoff) => {
				toolResults.get(callId)?.({ output, isError, ...(handoff ? { handoff } : {}) });
				toolResults.delete(callId);
			},
			resolveApproval: async () => undefined,
			close: async () => {
				fake.closed = true;
				fake.closeCalls += 1;
			},
		};
		sessions.set(key, fake);
		return fake;
	}

	const host = {
		connect: async () => ({
			protocolVersion: 1,
			pid: 1,
			cwd,
			sessions: [...sessions.values()]
				.filter((session) => !session.closed)
				.map((session) => session.key),
		}),
		session: (key: string) => getSession(key) as unknown as HostSessionClient,
		close: async () => {
			closeCalls += 1;
		},
		onClosed: (listener: (reason: string) => void) => {
			closeListeners.add(listener);
			return () => closeListeners.delete(listener);
		},
	} as unknown as HostClient;
	return {
		cwd,
		client: host,
		sessions,
		branchCalls,
		setLeafCalls,
		get closeCalls() {
			return closeCalls;
		},
	};
}
function makeHarness(options: HarnessOptions = {}) {
	const sessions = options.sessions ?? [
		{ id: "s1", path: "/sessions/s1.jsonl", cwd: "/work/a" },
		{ id: "s2", path: "/sessions/s2.jsonl", cwd: "/work/b" },
		{ id: "s3", path: "/sessions/s3.jsonl", cwd: "/work/c" },
	];
	const byId = new Map(sessions.map((session) => [session.id, session]));
	const agentDir = options.deletionRoot ?? "/tmp/mica-supervisor-agent";
	const byPath = new Map(sessions.map((session) => [session.path, session]));
	const runDir = "/tmp/mica-supervisor-run/hosts";
	const clients = new Map<string, FakeClient>();
	const leaves: Record<string, string> = { ...(options.sessionLeaves ?? {}) };
	const preferences = {
		sessionLeaf: (sessionId: string) => leaves[sessionId],
		setSessionLeaf: async (sessionId: string, entryId: string | undefined) => {
			if (entryId === undefined) delete leaves[sessionId];
			else leaves[sessionId] = entryId;
		},
	};
	const sessionEvents: Array<{ sessionId: string; event: SessionEvent }> = [];
	const globalEvents: GlobalEvent[] = [];
	const store = {
		deletionRoots: [options.deletionRoot ?? "/tmp/mica-supervisor-sessions"],
		helperTranscriptsOf: async () => [],
		sessionsRoot: "/tmp/mica-supervisor-sessions",
		validateActiveCwd: async (_summary: SessionSummary, cwd: string) => {
			if (options.worktree?.cwd !== cwd) throw new Error(`unknown worktree ${cwd}`);
			return options.worktree;
		},
		prepareActiveCwd: async (_summary: SessionSummary, branch: string) => {
			if (options.worktreeBranch !== branch) throw new Error(`unknown branch ${branch}`);
			return options.worktree;
		},
		rememberActiveWorkspace: async () => undefined,
		readOwnedWorkspace: async () => undefined,
		setActiveCwd: async (path: string, target: { cwd: string }) => {
			const session = byPath.get(path);
			if (!session) throw new Error(`unknown transcript ${path}`);
			session.cwd = target.cwd;
		},
		find: async (id: string) => {
			const found = byId.get(id);
			return found
				? ({
						...found,
						createdAt: 0,
						modifiedAt: 0,
						messageCount: 0,
						sizeBytes: 0,
					} as SessionSummary)
				: null;
		},
		findByPath: async (path: string) => {
			const found = byPath.get(path);
			return found
				? ({
						...found,
						createdAt: 0,
						modifiedAt: 0,
						messageCount: 0,
						sizeBytes: 0,
					} as SessionSummary)
				: null;
		},
		readHistory: async () => ({ messages: [] as ChatMessage[], skipped: 0 }),
		hasEntry: async (_path: string, entryId: string) =>
			(options.missingEntries ?? []).includes(entryId) === false,
		list: async () => ({ sessions: [], skippedProjects: 0 }),
		/*
		 * The real store answers this, so the fake must too. A session in a
		 * read-only root cannot be attached, and these tests are about attaching
		 * writable ones.
		 */
		isWritable: () => true,
	} as unknown as SessionStore;
	const plan = new PlanCoordinator({
		onSessionEvent: (sessionId, event) => sessionEvents.push({ sessionId, event }),
	});
	const asks = new AskBroker({
		onSessionEvent: (sessionId, event) => sessionEvents.push({ sessionId, event }),
	});
	const approvals = new ApprovalBroker({
		onSessionEvent: (sessionId, event) => sessionEvents.push({ sessionId, event }),
		hasWatchers: () => true,
	});
	let now = 0;
	const pool = new HostPool({
		agentDir,
		runDir,
		maxHosts: options.maxHosts ?? 4,
		maxSessionsPerHost: options.maxSessionsPerHost ?? 16,
		connect: async (socketPath) => {
			const cwd = [...sessions.map((session) => session.cwd), options.worktree?.cwd].find(
				(cwd) => cwd !== undefined && socketPath === socketPathFor(cwd, agentDir, runDir),
			);
			if (!cwd) throw new Error(`unknown socket ${socketPath}`);
			await options.connectGate?.(cwd);
			let client = clients.get(cwd);
			if (!client) {
				client = makeClient(cwd, options);
				clients.set(cwd, client);
			}
			return client.client;
		},
		spawn: async () => ({ kill: () => undefined, exited: new Promise<number>(() => undefined) }),
		// Fake spawner and fake directories, so nothing here is on disk.
		directoryExists: async () => true,
		clock: () => now,
		...(options.restartWindowMs === undefined ? {} : { restartWindowMs: options.restartWindowMs }),
	});
	const supervisor = new SessionSupervisor(
		{
			store,
			agentDir,
			runDir,
			plan,
			browser: options.browser,
			interruptedWork: options.interruptedWork,
			archivedSessionIds: () => options.archived ?? [],
			asks,
			approvals,
			artifacts: options.artifacts,
			pc: options.pc,
			projectTrust: options.projectTrust,
			projects: options.projects,
			github: options.github,
			services: options.services,
			hostPool: pool,
			idleTimeoutMs: options.idleTimeoutMs,
			viewerGraceMs: options.viewerGraceMs,
			...(options.model !== undefined ? { model: options.model } : {}),
			getModelRoles: async () => options.modelRoles ?? [],
			preferences,
			onSessionEvent: (sessionId, event) => sessionEvents.push({ sessionId, event }),
			onGlobalEvent: (event) => globalEvents.push(event),
		},
		() => now,
	);
	return {
		supervisor,
		pool,
		plan,
		clients,
		branchCalls: () => [...clients.values()].flatMap((client) => client.branchCalls),
		setLeafCalls: () => [...clients.values()].flatMap((client) => client.setLeafCalls),
		leaves,
		sessionEvents,
		globalEvents,
		setNow: (value: number) => {
			now = value;
		},
	};
}

afterEach(() => {
	// The in-memory supervisors have no timers unless a test explicitly starts one.
});

describe("trusting a repository", () => {
	async function repositories() {
		const root = await realpath(await mkdtemp(join(tmpdir(), "supervisor-trust-")));
		roots.push(root);
		for (const name of ["one", "two"]) {
			await mkdir(join(root, name, ".git"), { recursive: true });
			await mkdir(join(root, name, "sub"));
			await mkdir(join(root, name, ".pi", "extensions"), { recursive: true });
			await writeFile(join(root, name, ".pi", "extensions", "own.ts"), "");
		}
		const harness = makeHarness({
			sessions: [
				{ id: "a", path: "/sessions/a.jsonl", cwd: join(root, "one") },
				{ id: "b", path: "/sessions/b.jsonl", cwd: join(root, "one") },
				{ id: "other", path: "/sessions/other.jsonl", cwd: join(root, "two") },
				{ id: "chat", path: "/sessions/chat.jsonl", cwd: "/work/chat", experience: "chat" },
			],
			projectTrust: new ProjectTrust({
				agentDir: join(root, "agent"),
				adoptedPath: join(root, "adopted"),
				inUse: async () => ({ folders: [], complete: true }),
			}),
		});
		const session = (id: string) => {
			for (const client of harness.clients.values()) {
				const found = client.sessions.get(id);
				if (found) return found;
			}
			throw new Error(`no session ${id}`);
		};
		const reloads = (id: string) =>
			session(id).sent.filter(({ type }) => type === "session.reloadTools");
		const asked = async (id: string) =>
			(await harness.supervisor.get(id)?.getState())?.projectTrust !== undefined;
		return { ...harness, session, reloads, asked };
	}

	test("it works without an answer, and a yes reaches every conversation in it", async () => {
		const { supervisor, session, reloads, asked } = await repositories();
		for (const id of ["a", "b", "other"]) await supervisor.attach(id);
		expect(session("a").opened[0]).toMatchObject({ projectTrusted: false });
		await supervisor.get("a")?.prompt("Hello");
		expect(await asked("a")).toBe(true);

		await supervisor.setProjectTrust("a", true);
		await Bun.sleep(20);
		for (const id of ["a", "b"]) {
			expect(reloads(id)).toEqual([{ type: "session.reloadTools", projectTrusted: true }]);
			expect(await asked(id)).toBe(false);
		}
		expect(reloads("other")).toEqual([]);
		expect(await asked("other")).toBe(true);
	});

	test("an answer during a turn or a helper's work applies once it is quiet", async () => {
		const { supervisor, session, reloads, asked } = await repositories();
		await supervisor.attach("a");
		session("a").emit({ type: "agent.start" });
		await supervisor.setProjectTrust("a", true);
		await Bun.sleep(20);
		expect(await asked("a")).toBe(false);
		expect(reloads("a")).toEqual([]);

		const quiet = session("a").state;
		session("a").state = { ...quiet, backgroundAgentIds: ["helper"] };
		session("a").emit({ type: "state", state: session("a").state });
		session("a").emit({ type: "agent.end" });
		await Bun.sleep(20);
		expect(reloads("a")).toEqual([]);
		session("a").state = { ...quiet, backgroundAgentIds: [] };
		session("a").emit({ type: "state", state: session("a").state });
		await Bun.sleep(20);
		expect(reloads("a")).toHaveLength(1);
	});

	test("a no stays, and can be changed later", async () => {
		const { supervisor, session, reloads, asked } = await repositories();
		await supervisor.attach("a");
		await supervisor.setProjectTrust("a", false);
		await supervisor.attach("b");
		expect(session("b").opened[0]).toMatchObject({ projectTrusted: false });
		expect(await asked("b")).toBe(false);
		await supervisor.askProjectTrust("b");
		expect(await asked("b")).toBe(true);
		await supervisor.setProjectTrust("b", true);
		await Bun.sleep(20);
		expect(reloads("b")).toHaveLength(1);
	});

	test("a chat has nothing to ask", async () => {
		const { supervisor, session, asked } = await repositories();
		await supervisor.attach("chat");
		expect(session("chat").opened[0]).toMatchObject({ projectTrusted: true });
		expect(await asked("chat")).toBe(false);
		expect(supervisor.setProjectTrust("chat", true)).rejects.toThrow("no repository to trust");
	});
});

describe("SessionSupervisor host integration", () => {
	test("switches a persisted session between real Git worktrees and hosts", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "supervisor-workspace-")));
		roots.push(root);
		const repo = join(root, "repo");
		const worktree = join(root, "worktree");
		const unrelated = join(root, "unrelated");
		const agentDir = join(root, "agent");
		const sessionsRoot = join(root, "sessions");
		const runDir = join(root, "run");
		const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
		git("init", "-b", "main", repo);
		await writeFile(join(repo, "tracked.txt"), "source\n");
		git("-C", repo, "add", "tracked.txt");
		git(
			"-C",
			repo,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"-m",
			"initial",
		);
		git("-C", repo, "worktree", "add", "--detach", worktree);
		git("init", unrelated);

		const id = crypto.randomUUID();
		const path = join(sessionsRoot, "repo", "session.jsonl");
		const timestamp = new Date().toISOString();
		await mkdir(dirname(path), { recursive: true });
		const header = { type: "session", version: 3, id, timestamp, cwd: repo };
		const entry = {
			type: "message",
			id: "00000001",
			parentId: null,
			timestamp,
			message: {
				role: "user",
				content: [{ type: "text", text: "Keep this history" }],
				timestamp: 1,
			},
		};
		await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);

		const store = new SessionStore({ sessionsRoot, agentDir });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const faux = fauxProvider({
			provider: "faux",
			api: "faux",
			models: [
				{
					id: "faux-1",
					name: "Faux",
					contextWindow: 200_000,
					maxTokens: 8192,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		modelRuntime.registerNativeProvider(faux.provider);
		const runtimes = new Map<string, Awaited<ReturnType<typeof createHostRuntime>>>();
		const startHost = async (cwd: string) => {
			const runtime = await createHostRuntime({
				cwd,
				agentDir,
				sessionsRoot,
				modelRuntime,
				settingsManager: SettingsManager.inMemory({
					defaultProvider: "faux",
					defaultModel: "faux-1",
					defaultThinkingLevel: "off",
				}),
			});
			runtimes.set(cwd, runtime);
			const socket = await serveHost({
				runtime,
				socketPath: socketPathFor(cwd, agentDir, runDir),
			});
			const exit = Promise.withResolvers<number>();
			return {
				kill: () => {
					void socket.shutdown().then(() => exit.resolve(0), exit.reject);
				},
				exited: exit.promise,
			};
		};
		const poolOptions: HostPoolOptions = {
			agentDir,
			sessionsRoot,
			runDir,
			admissionConnection: () => ({ onAdmission: grantAdmission }),
			spawn: (_command, { cwd }) => startHost(cwd),
		};
		const pool = new HostPool(poolOptions);
		let survivingProcess: Awaited<ReturnType<typeof startHost>> | undefined;
		const onSessionEvent = () => undefined;
		const archivedIds: string[] = [];
		const supervisor = new SessionSupervisor({
			store,
			agentDir,
			hostPool: pool,
			archivedSessionIds: () => archivedIds,
			onSessionEvent,
			onGlobalEvent: () => undefined,
			plan: new PlanCoordinator({ onSessionEvent }),
			asks: new AskBroker({ onSessionEvent }),
			approvals: new ApprovalBroker({ onSessionEvent, hasWatchers: () => true }),
		});
		try {
			const original = await supervisor.attach(id);
			const history = await original.getMessages();
			expect(JSON.stringify(history)).toContain("Keep this history");
			const context = { supervisor, store } as DispatchContext;
			expect(
				await dispatch(
					{ command: "switchSessionWorkspace", sessionId: id, cwd: worktree },
					context,
				),
			).toMatchObject({ session: { id, path, cwd: worktree, repoRoot: repo } });
			const switched = await supervisor.attach(id);
			expect(switched).not.toBe(original);
			expect(switched.cwd).toBe(worktree);
			expect(await switched.getMessages()).toEqual(history);
			await expect(supervisor.switchSessionWorkspace(id, { cwd: unrelated })).rejects.toMatchObject(
				{ code: "invalid_request" },
			);

			await supervisor.detach(id);
			const freshStore = new SessionStore({ sessionsRoot, agentDir });
			expect(await freshStore.find(id)).toMatchObject({ id, path, cwd: worktree, repoRoot: repo });
			const reopened = await supervisor.attach(id);
			expect(reopened).not.toBe(switched);
			expect(reopened.cwd).toBe(worktree);
			expect(await reopened.getState()).toMatchObject({ sessionId: id, sessionPath: path });
			expect(await reopened.getMessages()).toEqual(history);

			await supervisor.detach(id);
			const survivingKey = "create_original";
			survivingProcess = await startHost(worktree);
			const survivingHost = await connectHost(socketPathFor(worktree, agentDir, runDir));
			await survivingHost.session(survivingKey).open({ cwd: worktree, sessionPath: path });
			git("-C", repo, "worktree", "remove", worktree);
			const survivingRuntime = runtimes.get(worktree);
			if (!survivingRuntime) throw new Error("expected a surviving host");
			expect(
				await survivingHost.session(survivingKey).send<"state">({ type: "session.state" }),
			).toMatchObject({
				state: { sessionId: id, isStreaming: false },
			});
			await survivingHost.close();
			expect(await supervisor.switchSessionWorkspace(id, { cwd: repo })).toMatchObject({
				id,
				path,
				cwd: repo,
				repoRoot: repo,
			});
			expect(pool.isHeld(id, worktree)).toBe(false);
			expect(pool.isHeld(survivingKey, worktree)).toBe(false);
			expect(survivingRuntime.sessions()).toEqual([]);
			const recovered = await supervisor.attach(id);
			expect(recovered.cwd).toBe(repo);
			expect(await recovered.getMessages()).toEqual(history);

			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"switch_worktree",
							{ branch: "feature", baseBranch: "main" },
							{ id: "switch" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxToolCall("read", { path: "tracked.txt" }, { id: "read" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(
					[
						fauxToolCall(
							"edit",
							{ path: "tracked.txt", edits: [{ oldText: "source", newText: "target" }] },
							{ id: "edit" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Edited in feature")], { stopReason: "stop" }),
			]);
			await recovered.prompt("Switch to feature and change tracked.txt");
			for (let waited = 0; waited < 250; waited++) {
				const target = supervisor.get(id);
				const messages = target !== recovered ? await target?.getMessages() : undefined;
				if (JSON.stringify(messages)?.includes("Edited in feature")) break;
				await Bun.sleep(20);
			}
			expect(JSON.stringify(await supervisor.get(id)?.getMessages())).toContain(
				"Edited in feature",
			);
			const summary = await store.find(id);
			if (!summary) throw new Error("switched session was not found");
			const targetCwd = summary.cwd;
			expect(targetCwd).not.toBe(repo);
			expect(git("-C", targetCwd, "branch", "--show-current").toString().trim()).toBe("feature");
			expect(await supervisor.get(id)?.getState()).toMatchObject({
				sessionId: id,
				sessionPath: path,
			});
			expect(await readFile(join(repo, "tracked.txt"), "utf8")).toBe("source\n");
			expect(await readFile(join(targetCwd, "tracked.txt"), "utf8")).toBe("target\n");
			expect(await dispatch({ command: "listFiles", sessionId: id }, context)).toMatchObject({
				roots: [{ label: "repo", path: targetCwd }],
			});
			expect(
				await dispatch(
					{ command: "gitFileDiff", cwd: targetCwd, path: "tracked.txt", side: "unstaged" },
					context,
				),
			).toMatchObject({ diff: expect.stringContaining("+target") });
			const terminalCwds: string[] = [];
			const terminalContext = {
				...context,
				socket: {},
				hub: { isSubscribed: () => true },
				terminals: {
					open: async ({ cwd }: { cwd: string }) => {
						terminalCwds.push(cwd);
						return { id: "terminal" };
					},
					attach: () => undefined,
				},
			} as unknown as DispatchContext;
			await dispatch(
				{ command: "openTerminal", sessionId: id, cols: 80, rows: 24 },
				terminalContext,
			);
			expect(terminalCwds).toEqual([targetCwd]);
			await supervisor.switchSessionWorkspace(id, { cwd: repo });
			expect(
				await dispatch(
					{ command: "switchSessionWorkspace", sessionId: id, branch: "feature" },
					context,
				),
			).toMatchObject({ session: { id, path, cwd: targetCwd } });

			const archived = await supervisor.switchSessionWorkspace(id, { branch: "archive-me" });
			expect(await store.readOwnedWorkspace(path)).toMatchObject({ cwd: archived.cwd });
			await supervisor.cleanupArchivedWorkspace(id);
			expect(await Bun.file(join(archived.cwd, "tracked.txt")).exists()).toBe(true);
			archivedIds.push(id);
			await supervisor.cleanupArchivedWorkspace(id);
			expect(await Bun.file(join(archived.cwd, "tracked.txt")).exists()).toBe(false);
			expect(await store.readOwnedWorkspace(path)).toBeUndefined();
			git("-C", repo, "worktree", "add", "-b", "replacement", archived.cwd);
			await supervisor.deleteSession(id);
			expect(await Bun.file(join(archived.cwd, "tracked.txt")).exists()).toBe(true);
		} finally {
			await supervisor.stopAll();
			await pool.shutdown();
			survivingProcess?.kill();
			await survivingProcess?.exited;
		}
	}, 30_000);

	test.each([false, true])("agent-driven worktree handoff, cancelled: %s", async (cancelled) => {
		const repo = "/work/a";
		const cwd = "/work/target";
		const path = "/sessions/s1.jsonl";
		const { supervisor, clients, globalEvents, sessionEvents } = makeHarness({
			sessions: [{ id: "s1", path, cwd: repo }],
			worktree: { cwd, repoRoot: repo },
			worktreeBranch: "target",
		});
		const runner = await supervisor.attach("s1");
		try {
			const source = clients.get(repo)?.sessions.get("s1");
			if (!source) throw new Error("source host session was not opened");
			const close = source.close;
			let lostCloseReply = false;
			source.close = async () => {
				await close();
				if (!lostCloseReply) {
					lostCloseReply = true;
					throw new Error("lost close reply");
				}
			};
			expect(source.opened[0]).toMatchObject({
				hostTools: expect.arrayContaining([expect.objectContaining({ name: "switch_worktree" })]),
			});
			await runner.prompt("Implement the change in the target checkout");
			const callId = "switch-1";
			expect(
				await source.callTool({ callId, name: "switch_worktree", arguments: { branch: "target" } }),
			).toMatchObject({
				output: expect.stringContaining(cwd),
				handoff: true,
			});
			const leafId = "tool-result-leaf";
			source.emitHandoff({ callId, leafId });
			if (cancelled) expect(supervisor.cancelContinuation("s1")).toBe(true);
			await supervisor.withSessionOperation("s1", async () => undefined);
			expect(sessionEvents.filter(({ event }) => event.type === "session.error")).toEqual([]);
			if (cancelled) {
				expect(source.sent).toContainEqual({ type: "session.abort" });
				expect(clients.get(cwd)).toBeUndefined();
				expect(supervisor.get("s1")).toBe(runner);
				return;
			}

			expect(lostCloseReply).toBe(true);
			const target = clients.get(cwd)?.sessions.get("s1");
			if (!target) throw new Error("target host session was not opened");
			expect(target.opened[0]).toMatchObject({ cwd, sessionPath: path });
			const turns = (session: FakeSession) =>
				session.sent.filter(({ type }) => type === "session.prompt" || type === "session.continue");
			expect(turns(source)).toEqual([
				expect.objectContaining({
					type: "session.prompt",
					text: "Implement the change in the target checkout",
				}),
			]);
			expect(
				target.sent.filter(
					({ type }) =>
						type === "session.setLeaf" || type === "session.continue" || type === "session.prompt",
				),
			).toEqual([
				expect.objectContaining({ type: "session.setLeaf", leafId }),
				{ type: "session.continue" },
			]);
			expect(globalEvents).toContainEqual(
				expect.objectContaining({
					type: "session.upsert",
					session: expect.objectContaining({ id: "s1", path, cwd }),
				}),
			);
		} finally {
			await supervisor.stopAll();
		}
	});

	test("Chat creation uses a managed cwd and branching inherits the persisted profile", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-chat-"));
		roots.push(root);
		const cwd = join(root, ".mica", "chat");
		const harness = makeHarness({
			deletionRoot: root,
			sessions: [{ id: "chat", path: "/sessions/chat.jsonl", cwd, experience: "chat" }],
		});
		try {
			await harness.supervisor.createSession("/untrusted/repo", undefined, "chat");
			await harness.supervisor.createSession("/untrusted/repo", "/sessions/chat.jsonl", "code");
			const opened = [...(harness.clients.get(cwd)?.sessions.values() ?? [])].flatMap(
				(session) => session.opened,
			);
			expect(opened).toHaveLength(2);
			for (const options of opened) {
				expect(options.cwd).toBe(cwd);
				expect(options.experience).toBe("chat");
			}
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("branching a legacy Code parent ignores a supplied Chat flag", async () => {
		const harness = makeHarness();
		try {
			await harness.supervisor.createSession("", "/sessions/s1.jsonl", "chat");
			const opened = [...(harness.clients.get("/work/a")?.sessions.values() ?? [])].flatMap(
				(session) => session.opened,
			);
			expect(opened[0]?.experience).toBe("code");
			expect(opened[0]?.cwd).toBe("/work/a");
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("Code forks preserve explicit destinations and reject relative destinations", async () => {
		const harness = makeHarness();
		try {
			await harness.supervisor.createSession("/work/b", "/sessions/s1.jsonl");
			const opened = [...(harness.clients.get("/work/b")?.sessions.values() ?? [])].flatMap(
				(session) => session.opened,
			);
			expect(opened[0]?.cwd).toBe("/work/b");
			expect(opened[0]?.experience).toBe("code");
			await expect(
				harness.supervisor.createSession("relative", "/sessions/s1.jsonl", "chat"),
			).rejects.toMatchObject({ code: "invalid_request" });
			await expect(
				dispatch(
					{ command: "newSession", cwd: "relative", parentSessionPath: "/sessions/s1.jsonl" },
					{} as DispatchContext,
				),
			).rejects.toMatchObject({ code: "invalid_request" });
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("a live Chat session remains Chat when disk listing has no result", async () => {
		const harness = makeHarness({
			sessions: [{ id: "chat", path: "/sessions/chat.jsonl", cwd: "/work/a", experience: "chat" }],
		});
		try {
			await harness.supervisor.attach("chat");
			const context = {
				supervisor: harness.supervisor,
				store: { list: async () => ({ sessions: [], skippedProjects: 0 }) },
				preferences: {
					unseenSessionResults: () => ({}),
					archivedSessionIds: () => [],
					sessionFolders: () => [],
				},
			} as unknown as DispatchContext;
			expect(await dispatch({ command: "listSessions" }, context)).toMatchObject({
				sessions: [{ id: "chat", experience: "chat" }],
			});
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("cold Chat attach preserves its profile through tool resynchronization", async () => {
		const harness = makeHarness({
			sessions: [{ id: "chat", path: "/sessions/chat.jsonl", cwd: "/work/a", experience: "chat" }],
		});
		try {
			const runner = await harness.supervisor.attach("chat");
			expect(runner.experience).toBe("chat");
			const session = harness.clients.get("/work/a")?.sessions.get("chat");
			expect(session?.opened[0]?.experience).toBe("chat");
			expect(
				(session?.opened[0]?.hostTools as Array<{ name: string }> | undefined)
					?.map((tool) => tool.name)
					.sort(),
			).toEqual(["ask_user", "read"]);
			await harness.supervisor.syncHostTools("chat");
			const latest = session?.sent
				.filter((command) => command.type === "session.setHostTools")
				.at(-1);
			expect(
				(latest?.hostTools as Array<{ name: string }> | undefined)?.map((tool) => tool.name).sort(),
			).toEqual(["ask_user", "read"]);
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("a coordinator hands out work and cannot edit, a thread is an ordinary session", async () => {
		const tool = (name: string) => ({
			name,
			label: name,
			description: name,
			parameters: {},
			execute: () => "",
		});
		const harness = makeHarness({
			projects: {
				contextFor: (id) =>
					id === "s3"
						? undefined
						: { id: "p", dir: "/p", role: id === "s1" ? "coordinator" : "thread" },
				artifactOwner: () => "p",
				pcSubject: () => undefined,
				restorePcWorktree: async () => {},
				...noPcs,
				coordinatorTools: (_id, registering) => [
					tool("start_thread"),
					...(registering ? [tool("powershell")] : []),
				],
			},
		});
		const names = (tools: unknown) => (tools as Array<{ name: string }>).map(({ name }) => name);
		try {
			await harness.supervisor.attach("s1");
			await harness.supervisor.attach("s2");
			const coordinator = harness.clients.get("/work/a")?.sessions.get("s1");
			const thread = harness.clients.get("/work/b")?.sessions.get("s2");
			const active = () =>
				names(
					coordinator?.sent.filter((command) => command.type === "session.setHostTools").at(-1)
						?.hostTools,
				);
			expect(coordinator?.opened[0]).toMatchObject({
				project: { id: "p", dir: "/p", role: "coordinator" },
				excludeTools: ["edit", "write", "switch_worktree"],
			});
			expect(active()).toContain("start_thread");
			// A PC folder can join the project while its conversation is open.
			expect(names(coordinator?.opened[0]?.hostTools)).toContain("powershell");
			expect(active()).not.toContain("powershell");
			for (const name of ["edit", "write", "switch_worktree"]) expect(active()).not.toContain(name);
			const normal = active();
			await harness.supervisor.setPlanMode("s1", "plan");
			expect(active().sort()).toEqual([...normal, "propose_plan"].sort());

			expect(thread?.opened[0]).toMatchObject({ project: { role: "thread" } });
			expect(thread?.opened[0]).not.toHaveProperty("excludeTools");
			expect(names(thread?.opened[0]?.hostTools)).toContain("edit");
			expect(names(thread?.opened[0]?.hostTools)).not.toContain("start_thread");
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("a session on a PC gets no tool that acts on the server, and its jobs run on the PC", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-pc-jobs-"));
		roots.push(root);
		const target = { kind: "pc", deviceId: "desk", deviceName: "DESK", cwd: "C:\\app" } as const;
		const ran: unknown[] = [];
		const services = new ServiceManager({ stateDir: root });
		const web = { sessionId: "other", name: "web", command: "sleep 60", cwd: root, boundCwd: root };
		const harness = makeHarness({
			sessions: [{ id: "s1", path: "/sessions/s1.jsonl", cwd: root, target }],
			services,
			pc: {
				host: () => undefined,
				offersScreen: () => false,
				ensureGrant: async () => {},
				run: async ({ id }: PcSubject, _target: ExecutionTarget, operation: PcOperation) => {
					ran.push([id, operation]);
					return { status: "ok", op: "shell", exitCode: 0 };
				},
			} as unknown as PcAccessService,
			github: {
				client: new GitHubClient(async () => {
					throw new Error("must not call gh");
				}),
				watches: { register: async () => ({}) } as unknown as GitHubWatches,
				setLink: async () => [],
			},
		});
		try {
			const { id: serviceId } = await services.start(web);
			await harness.supervisor.attach("s1");
			const session = harness.clients.get(root)?.sessions.get("s1");
			const active = session?.sent.findLast(({ type }) => type === "session.setHostTools");
			const specs = (active?.hostTools ?? []) as { name: string }[];
			const names = specs.map(({ name }) => name);
			expect(names.sort()).toEqual([
				"ask_user",
				"cancel_watch",
				"edit",
				"github_watch",
				"powershell",
				"read",
				"service_logs",
				"start_job",
				"stop_service",
				"write",
			]);
			// The host drops what its own list does not name.
			for (const name of names) expect([...PC_TOOL_NAMES]).toContain(name);
			const call = (name: string, input: Record<string, unknown>) =>
				session?.callTool({ callId: crypto.randomUUID(), name, arguments: input });
			expect(await call("start_job", { name: "build", command: "npm test" })).toMatchObject({
				isError: false,
			});
			expect(ran).toEqual([
				["s1", { op: "shell", command: "npm test", cwd: "C:\\app", timeoutMs: 3_600_000 }],
			]);
			for (const name of ["stop_service", "service_logs"])
				expect(await call(name, { serviceId })).toMatchObject({ isError: true });
			expect(await call("powershell", { command: "Start-Sleep 60" })).toMatchObject({
				isError: true,
				output: expect.stringContaining("start_job"),
			});
			expect(ran).toHaveLength(1);
		} finally {
			await harness.supervisor.stopAll();
			await services.stopAll();
		}
	});
	test("a thread runs commands and jobs on the machine it names, and at home without a name", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-machines-"));
		roots.push(root);
		const pc = (deviceId: string, cwd: string) =>
			({ kind: "pc", deviceId, deviceName: deviceId.toUpperCase(), cwd }) as const;
		const [desk, vm] = [pc("desk", "C:\\app"), pc("vm", "C:\\Repos\\app")];
		let folders: ExecutionTarget[] = [desk, vm];
		let isForAgents = false;
		const ran: unknown[] = [];
		const services = new ServiceManager({ stateDir: root });
		const harness = makeHarness({
			sessions: [
				{ id: "s1", path: "/sessions/s1.jsonl", cwd: root, target: desk },
				{ id: "s2", path: "/sessions/s2.jsonl", cwd: "/work/b" },
				{ id: "s3", path: "/sessions/s3.jsonl", cwd: "/work/c" },
			],
			services,
			pc: {
				host: () => undefined,
				offersScreen: (deviceId: string) => deviceId === "vm" && isForAgents,
				connection: () => services,
				access: () => "granted",
				ensureGrant: async (_: PcSubject, { deviceId }: ExecutionTarget) => {
					if (deviceId === "vm" && folders.length === 3) throw new Error("VM is not connected");
				},
				run: async (
					{ id }: PcSubject,
					{ deviceId }: ExecutionTarget,
					operation: Extract<PcOperation, { op: "shell" }>,
				) => {
					ran.push([id, deviceId, operation.command, operation.cwd]);
					return { status: "ok", op: "shell", exitCode: 0, output: "", durationMs: 1 };
				},
			} as unknown as PcAccessService,
			github: {
				client: new GitHubClient(async () => {
					throw new Error("must not call gh");
				}),
				watches: { register: async () => ({}) } as unknown as GitHubWatches,
				setLink: async () => [],
			},
			projects: {
				contextFor: (id) => (id === "s3" ? undefined : { id: "p", dir: root, role: "thread" }),
				artifactOwner: () => "p",
				pcSubject: () => ({ id: "project", title: "Billing", project: true }),
				restorePcWorktree: async () => {},
				machines: () => projectMachines(folders),
				machine: (_id, home, name) => {
					const found = projectMachines(folders, home).find((machine) => machine.name === name);
					if (!found) throw new Error(`no ${name}`);
					return found.target;
				},
				otherPcSubject: () => ({ id: "project", title: "Billing", project: true }),
				workFolder: async (id, { cwd }) => `${cwd}\\${id}`,
				coordinatorTools: () => [],
			},
		});
		try {
			for (const id of ["s1", "s2", "s3"]) await harness.supervisor.attach(id);
			const session = (id: string) =>
				[...harness.clients.values()].find(({ sessions }) => sessions.has(id))?.sessions.get(id);
			const names = (id: string) =>
				(
					(session(id)?.sent.findLast(({ type }) => type === "session.setHostTools")?.hostTools ??
						[]) as { name: string }[]
				).map(({ name }) => name);
			const call = (id: string, name: string, input: Record<string, unknown>) =>
				session(id)?.callTool({ callId: crypto.randomUUID(), name, arguments: input });

			await call("s1", "powershell", { command: "a" });
			await call("s1", "powershell", { command: "b", machine: "DESK" });
			await call("s1", "powershell", { command: "c", machine: "VM" });
			await call("s1", "powershell", { command: "d", machine: "VM", cwd: "out" });
			await call("s1", "start_job", { name: "x", command: "e", machine: "VM" });
			await call("s1", "start_job", { name: "x", command: "f" });
			await call("s2", "powershell", { command: "g", machine: "VM" });
			await call("s2", "start_job", { name: "x", command: "h", machine: "DESK" });
			expect(ran.splice(0)).toEqual([
				["project", "desk", "a", "C:\\app"],
				["project", "desk", "b", "C:\\app"],
				["project", "vm", "c", "C:\\Repos\\app\\s1"],
				["project", "vm", "d", "C:\\Repos\\app\\s1\\out"],
				["project", "vm", "e", "C:\\Repos\\app\\s1"],
				["project", "desk", "f", "C:\\app"],
				["project", "vm", "g", "C:\\Repos\\app\\s2"],
				["project", "desk", "h", "C:\\app\\s2"],
			]);

			for (const machine of ["server", "LAPTOP", "", 3])
				expect(await call("s1", "powershell", { command: "x", machine })).toMatchObject({
					isError: true,
				});
			expect(await call("s2", "powershell", { command: "x" })).toMatchObject({ isError: true });
			folders = [desk, vm, vm];
			expect(await call("s1", "powershell", { command: "x", machine: "VM" })).toMatchObject({
				isError: true,
				output: expect.stringContaining("VM is not connected"),
			});
			expect(ran).toEqual([]);
			await call("s1", "powershell", { command: "home" });
			expect(ran).toHaveLength(1);

			expect(names("s1")).toContain("copy_file");
			for (const name of names("s1")) expect([...PC_TOOL_NAMES]).toContain(name);
			expect(names("s1")).not.toContain("bash");
			for (const name of ["powershell", "copy_file", "start_job"])
				expect(names("s2")).toContain(name);
			for (const name of ["powershell", "copy_file"]) expect(names("s3")).not.toContain(name);
			for (const id of ["s1", "s2", "s3"]) expect(names(id)).not.toContain("screen");
			// A machine that comes to offer its screen brings the tool with the next message.
			isForAgents = true;
			harness.supervisor.screenOffered();
			for (const id of ["s1", "s2", "s3"]) await harness.supervisor.captureBeforePrompt(id);
			for (const id of ["s1", "s2"]) expect(names(id)).toContain("screen");
			expect(names("s3")).not.toContain("screen");
			for (const name of names("s1")) expect([...PC_TOOL_NAMES]).toContain(name);
			expect(await call("s1", "screen", { machine: "DESK" })).toMatchObject({
				isError: true,
				output: "Name one of these machines: VM.",
			});
			folders = [];
			for (const id of ["s1", "s2"]) await harness.supervisor.syncHostTools(id);
			for (const id of ["s1", "s2"]) expect(names(id)).not.toContain("screen");
			expect(names("s1")).toContain("powershell");
			expect(names("s1")).not.toContain("copy_file");
			expect(names("s2")).not.toContain("powershell");
			// The agent still knows the parameter from when the session was opened.
			for (const id of ["s1", "s2"])
				expect(
					await call(id, "start_job", { name: "x", command: "x", machine: "VM" }),
				).toMatchObject({ isError: true });
			expect(await call("s1", "powershell", { command: "x", machine: "VM" })).toMatchObject({
				isError: true,
			});
			expect(ran).toHaveLength(1);
			expect(services.list("s2").filter(({ pc }) => !pc)).toEqual([]);
		} finally {
			await harness.supervisor.stopAll();
			await services.stopAll();
		}
	});
	test("nothing runs on a PC until the worktree there is back, whoever started the turn", async () => {
		const target = { kind: "pc", deviceId: "desk", deviceName: "DESK", cwd: "C:\\app" } as const;
		const ran: string[] = [];
		let restore = async () => {};
		const harness = makeHarness({
			sessions: [{ id: "s1", path: "/sessions/s1.jsonl", cwd: "/work/a", target }],
			pc: {
				host: () => undefined,
				offersScreen: () => false,
				ensureGrant: async ({ id }: PcSubject) => void ran.push(`${id} allowed`),
				run: async ({ id }: PcSubject, _target: ExecutionTarget, operation: PcOperation) => {
					ran.push(`${id} ${operation.op}`);
					return { status: "ok", op: "write", bytes: 1 };
				},
			} as unknown as PcAccessService,
			projects: {
				contextFor: () => undefined,
				artifactOwner: (id) => id,
				pcSubject: () => ({ id: "project", title: "Billing", project: true }),
				restorePcWorktree: async (place, run) => {
					await restore();
					await run({ op: "read", path: place.cwd });
				},
				...noPcs,
				coordinatorTools: () => [],
			},
		});
		try {
			await harness.supervisor.attach("s1");
			const write = () =>
				harness.clients
					.get("/work/a")
					?.sessions.get("s1")
					?.callTool({
						callId: crypto.randomUUID(),
						name: "write",
						arguments: { path: "a.txt", content: "x" },
					});
			await write();
			expect(ran.splice(0)).toEqual(["project allowed", "project read", "project write"]);
			restore = () => Promise.reject(new Error("fatal: invalid reference"));
			expect(await write()).toMatchObject({
				isError: true,
				output: expect.stringContaining("fatal: invalid reference"),
			});
			expect(ran).toEqual(["project allowed"]);
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("the artifact tool of a project's conversations works on the project's artifacts", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-project-artifacts-"));
		roots.push(root);
		const artifacts = new ArtifactStore(async (owner) => join(root, owner));
		let deleted = false;
		const harness = makeHarness({
			artifacts,
			projects: {
				contextFor: (id) => ({
					id: "p",
					dir: "/p",
					role: id === "s1" ? "coordinator" : "thread",
				}),
				artifactOwner: (id) => (deleted ? id : "p"),
				pcSubject: () => undefined,
				restorePcWorktree: async () => {},
				...noPcs,
				coordinatorTools: () => [],
			},
		});
		try {
			await harness.supervisor.attach("s1");
			await harness.supervisor.attach("s2");
			const call = (cwd: string, sessionId: string, input: object) =>
				harness.clients.get(cwd)?.sessions.get(sessionId)?.callTool({
					callId: crypto.randomUUID(),
					name: "artifact",
					arguments: input,
				});
			const create = {
				action: "create",
				title: "Mockup",
				type: "html",
				variations: [{ name: "One", content: "first" }],
			};
			await call("/work/a", "s1", create);
			const id = (await artifacts.list("p"))[0]?.id;
			await call("/work/b", "s2", {
				action: "update",
				id,
				edits: [{ old: "first", new: "second" }],
			});
			expect((await artifacts.list("p"))[0]?.versions).toHaveLength(2);

			deleted = true;
			await call("/work/b", "s2", create);
			expect(await artifacts.list("s2")).toHaveLength(1);
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("registers artifact in normal and plan modes", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-artifacts-"));
		roots.push(root);
		const artifacts = new ArtifactStore(async (sessionId) => join(root, sessionId));
		const harness = makeHarness({ artifacts });
		try {
			await harness.supervisor.attach("s1");
			const session = harness.clients.get("/work/a")?.sessions.get("s1");
			if (!session) throw new Error("session was not attached");
			const registered = session.opened[0]?.hostTools as Array<{ name: string }>;
			expect(registered.map((tool) => tool.name)).toContain("artifact");
			const toolNames = () => {
				const command = session.sent
					.filter((command) => command.type === "session.setHostTools")
					.at(-1);
				if (!command) throw new Error("host tools were not configured");
				return (command.hostTools as Array<{ name: string }>).map((tool) => tool.name);
			};
			expect(toolNames()).toContain("artifact");
			const normal = await session.callTool({
				callId: "normal",
				name: "artifact",
				arguments: {
					action: "create",
					title: "Normal",
					type: "html",
					variations: [{ name: "One", content: "normal" }],
				},
			});
			expect(normal.isError).not.toBe(true);
			await harness.supervisor.setPlanMode("s1", "plan");
			expect(toolNames()).toContain("artifact");
			expect(toolNames()).toContain("propose_plan");
			expect(toolNames()).toContain("write");
			const planned = await session.callTool({
				callId: "planned",
				name: "artifact",
				arguments: {
					action: "create",
					title: "Plan",
					type: "html",
					variations: [{ name: "One", content: "planned" }],
				},
			});
			expect(planned.isError).not.toBe(true);
			expect(await artifacts.list("s1")).toHaveLength(2);
			expect(
				harness.sessionEvents.filter(({ event }) => event.type === "artifact.updated"),
			).toHaveLength(0);
			session.emit({
				type: "execution.child",
				agentId: "helper",
				rootSessionId: "s1",
				cwd: "/work/a",
				active: true,
				allowedTools: ["artifact"],
				deniedTools: [],
			});
			const childCall = {
				name: "artifact",
				agentId: "helper",
				rootSessionId: "s1",
				cwd: "/work/a",
			};
			const helper = await session.callTool({
				...childCall,
				callId: "helper",
				arguments: {
					action: "create",
					title: "Helper",
					type: "html",
					variations: [{ name: "One", content: "helper" }],
				},
			});
			expect(helper.isError).not.toBe(true);
			const artifactEvents = harness.sessionEvents.filter(
				({ event }) => event.type === "artifact.updated",
			);
			expect(artifactEvents).toHaveLength(1);
			expect(artifactEvents[0]).toMatchObject({
				sessionId: "s1",
				event: { type: "artifact.updated", details: { title: "Helper", created: true } },
			});
			const helperArtifact = (await artifacts.list("s1")).find(
				(manifest) => manifest.title === "Helper",
			);
			if (!helperArtifact) throw new Error("helper artifact was not created");
			await session.callTool({
				...childCall,
				callId: "helper-read",
				arguments: { action: "read", id: helperArtifact.id },
			});
			await session.callTool({
				...childCall,
				callId: "helper-error",
				arguments: {
					action: "update",
					id: helperArtifact.id,
					edits: [{ old: "not present", new: "x" }],
				},
			});
			expect(
				harness.sessionEvents.filter(({ event }) => event.type === "artifact.updated"),
			).toHaveLength(1);
			const denied = await session.callTool({
				...childCall,
				rootSessionId: "s2",
				callId: "wrong-root",
				arguments: {
					action: "create",
					title: "Denied",
					type: "html",
					variations: [{ name: "One", content: "denied" }],
				},
			});
			expect(denied.isError).toBe(true);
			expect(await artifacts.list("s2")).toEqual([]);
			await harness.supervisor.setPlanMode("s1", "none");
			expect(toolNames()).toContain("artifact");
		} finally {
			await harness.supervisor.stopAll();
		}
	});
	test("cancelled helper calls do not emit artifact notifications", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-artifact-cancel-"));
		roots.push(root);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const artifacts = new ArtifactStore(async (sessionId) => {
			entered.resolve();
			await release.promise;
			return join(root, sessionId);
		});
		const harness = makeHarness({ artifacts });
		try {
			const runner = await harness.supervisor.attach("s1");
			const session = harness.clients.get("/work/a")?.sessions.get("s1");
			if (!session) throw new Error("session was not attached");
			session.emit({
				type: "execution.child",
				agentId: "helper",
				rootSessionId: "s1",
				cwd: "/work/a",
				active: true,
				allowedTools: ["artifact"],
				deniedTools: [],
			});
			const result = session.callTool({
				callId: "cancelled",
				name: "artifact",
				agentId: "helper",
				rootSessionId: "s1",
				cwd: "/work/a",
				arguments: {
					action: "create",
					title: "Cancelled",
					type: "html",
					variations: [{ name: "One", content: "cancelled" }],
				},
			});
			await entered.promise;
			await runner.abort();
			release.resolve();
			await result;
			expect(
				harness.sessionEvents.filter(({ event }) => event.type === "artifact.updated"),
			).toEqual([]);
		} finally {
			release.resolve();
			await harness.supervisor.stopAll();
		}
	});
	test("serializes concurrent attaches through the attach queue", async () => {
		const gate = Promise.withResolvers<void>();
		const harness = makeHarness({ holdOpen: gate.promise });
		const first = harness.supervisor.attach("s1");
		const second = harness.supervisor.attach("s2");
		await Promise.resolve();
		expect(harness.supervisor.get("s1")).toBeNull();
		gate.resolve();
		await first;
		await second;
		expect(harness.supervisor.attachedCount).toBe(2);
	});

	/*
	 * Every conversation opened from the sidebar comes through `attach`, and that
	 * path built its runner before the entry existed. The working directory was
	 * looked up from that entry, came back undefined, and our `read` was dropped in
	 * silence, so base Pi's answered and a directory threw `EISDIR` again.
	 */
	test("an attached session is given our read, grep and glob, not base Pi's", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		const opened = harness.clients.get("/work/a")?.sessions.get("s1")?.opened ?? [];
		expect(opened.length).toBeGreaterThan(0);
		const hostTools = (opened[0]?.hostTools ?? []) as Array<{ name?: string }>;
		const names = hostTools.map((tool) => tool.name);
		expect(names).toContain("read");
		expect(names).toContain("grep");
		expect(names).toContain("glob");
	});

	/*
	 * Our `glob` answers both questions `find` and `ls` were used for, and skips what
	 * git ignores. Leaving those two offered would leave the choice to habit, which is
	 * what sent searches into the dependency directory in the first place.
	 */
	test("no longer offers base Pi's find and ls", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		const opened = harness.clients.get("/work/a")?.sessions.get("s1")?.opened ?? [];
		const tools = (opened[0]?.tools ?? []) as string[];
		expect(tools).toContain("glob");
		expect(tools).toContain("read");
		expect(tools).not.toContain("find");
		expect(tools).not.toContain("ls");
	});

	/*
	 * A server-configured model picks the model for new conversations. Sent on
	 * attach as well, it stopped base Pi from restoring the model the session was
	 * last using, so reopening one switched it to the server's model in silence.
	 */
	test("an attached session keeps its own model", async () => {
		const harness = makeHarness({ model: "openai-codex/gpt-6-luna" });
		await harness.supervisor.attach("s1");
		const opened = harness.clients.get("/work/a")?.sessions.get("s1")?.opened ?? [];
		expect(opened.length).toBeGreaterThan(0);
		expect(opened[0]).not.toHaveProperty("model");
	});

	test("plan mode adds only propose_plan to ordinary Code tools", async () => {
		const root = await mkdtemp(join(tmpdir(), "supervisor-plan-tools-"));
		roots.push(root);
		const harness = makeHarness({
			services: new ServiceManager({ portSweepMs: 0 }),
			github: {
				client: new GitHubClient(),
				watches: new GitHubWatches({
					path: join(root, "watches.json"),
					poll: async () => {
						throw new Error("unexpected poll");
					},
					changed: () => undefined,
					deliver: async () => "settled",
				}),
				setLink: async () => [],
			},
		});
		await harness.supervisor.attach("s1");
		const session = harness.clients.get("/work/a")?.sessions.get("s1");

		const registered = (session?.opened[0]?.hostTools ?? []) as Array<{ name?: string }>;
		expect(registered.map((tool) => tool.name)).toContain("edit");
		expect(registered.map((tool) => tool.name)).toContain("write");
		expect(registered.map((tool) => tool.name)).toContain("propose_plan");

		const initialUpdates = (session?.sent ?? []).filter(
			(command) => command.type === "session.setHostTools",
		);
		expect(initialUpdates).toHaveLength(1);
		const initiallyActive = ((initialUpdates[0]?.hostTools ?? []) as Array<{ name: string }>).map(
			(tool) => tool.name,
		);
		for (const name of ["edit", "start_job", "watch", "cancel_watch", "switch_worktree"])
			expect(initiallyActive).toContain(name);
		expect(initiallyActive).not.toContain("propose_plan");
		expect(session?.opened[0]?.planning).toBe(false);

		await harness.supervisor.setPlanMode("s1", "plan");
		const updates = (session?.sent ?? []).filter(
			(command) => command.type === "session.setHostTools",
		);
		expect(updates.length).toBeGreaterThan(0);
		const active = ((updates.at(-1)?.hostTools ?? []) as Array<{ name: string }>).map(
			(tool) => tool.name,
		);
		expect(active.sort()).toEqual([...initiallyActive, "propose_plan"].sort());
		expect(session?.sent).toContainEqual({ type: "session.setPlanning", planning: true });
	});

	test("refuses a new host while an existing host has a busy session", async () => {
		const harness = makeHarness({ maxHosts: 1 });
		await harness.supervisor.attach("s1");
		harness.clients.get("/work/a")?.sessions.get("s1")?.emit({ type: "agent.start" });
		expect(harness.supervisor.isBusy("s1")).toBe(true);
		await expect(harness.supervisor.attach("s2")).rejects.toMatchObject({
			code: "capacity_exhausted",
		});
		harness.clients.get("/work/a")?.sessions.get("s1")?.emit({ type: "agent.end" });
	});

	test("background children keep a session busy and block deletion after the parent ends", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		if (!session) throw new Error("missing session");

		expect(harness.supervisor.isBusy("s1")).toBe(false);
		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: ["child"] } });
		session.emit({ type: "agent.end" });
		expect(harness.supervisor.isBusy("s1")).toBe(true);
		await expect(harness.supervisor.deleteSession("s1")).rejects.toMatchObject({
			code: "invalid_state",
		});
		expect(session.closeCalls).toBe(0);

		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: [] } });
		expect(harness.supervisor.isBusy("s1")).toBe(false);
	});

	test("does not attach a detached service owner to deliver a notice", async () => {
		const { supervisor, clients } = makeHarness();
		await supervisor.noticeOwner("s1", "Service exited.");
		expect(supervisor.get("s1")).toBeNull();
		expect(clients.size).toBe(0);
	});

	test("persists main work through shutdown but clears it on settlement", async () => {
		const root = await mkdtemp(join(tmpdir(), "restart-tracking-"));
		roots.push(root);
		const path = join(root, "work.json");
		const store = new InterruptedWork(path);
		const { supervisor, clients } = makeHarness({
			interruptedWork: store,
			sessions: [
				{ id: "s1", path: "/sessions/s1.jsonl", cwd: "/work/a" },
				{ id: "chat", path: "/sessions/chat.jsonl", cwd: "/work/b", experience: "chat" },
			],
		});
		await supervisor.attach("s1");
		await supervisor.attach("chat");
		const session = clients.get("/work/a")?.sessions.get("s1");
		const chat = clients.get("/work/b")?.sessions.get("chat");
		if (!session || !chat) throw new Error("missing sessions");
		chat.emit({ type: "agent.start" });
		expect(store.get("chat")).toBeUndefined();
		session.emit({ type: "agent.start" });
		const working = {
			turn: true,
			queueParked: false,
			planning: false,
			resumes: 0,
			helpers: [],
		};
		expect(store.get("s1")).toEqual(working);
		session.emit({
			type: "state",
			state: {
				...session.state,
				backgroundAgentIds: ["child", "flow"],
				workflowRuns: {
					flow: {
						id: "flow",
						name: "CI",
						status: "running",
						recovery: "live",
						childAgentIds: [],
						startedAt: 0,
					},
				},
			},
		});
		session.emit({ type: "agent.end" });
		expect(store.get("s1")).toMatchObject({
			turn: false,
			helpers: [{ id: "child" }, { id: "flow", description: "CI" }],
		});
		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: [] } });
		expect(store.get("s1")).toBeUndefined();
		const waiting = { ...session.state, queuedMessageCount: 1 };
		session.emit({ type: "state", state: { ...waiting, queueParked: true } });
		expect(store.get("s1")).toBeUndefined();
		session.emit({ type: "state", state: waiting });
		expect(store.get("s1")).toMatchObject({ turn: false, queueParked: false });
		session.emit({ type: "state", state: session.state });
		expect(store.get("s1")).toBeUndefined();
		session.emit({ type: "agent.start" });
		await supervisor.get("s1")?.abort();
		expect(store.get("s1")).toBeUndefined();
		session.emit({ type: "agent.start" });
		await supervisor.stopAll();
		await store.flush();
		const reloaded = new InterruptedWork(path);
		await reloaded.load();
		expect(reloaded.entries()).toEqual([["s1", working]]);
	});

	describe("a host that dies", () => {
		async function dying(options: Partial<HarnessOptions> = {}) {
			const root = await mkdtemp(join(tmpdir(), "host-death-"));
			roots.push(root);
			const store = new InterruptedWork(join(root, "work.json"));
			const harness = makeHarness({
				interruptedWork: store,
				resumeState: "resumed",
				restartWindowMs: 40,
				sessions: [
					{ id: "s1", path: "/sessions/s1.jsonl", cwd: "/work/a" },
					{ id: "s2", path: "/sessions/s2.jsonl", cwd: "/work/a" },
				],
				...options,
			});
			const session = (id: string) => {
				const found = harness.clients.get("/work/a")?.sessions.get(id);
				if (!found) throw new Error(`no session ${id}`);
				return found;
			};
			const resumes = (id: string) =>
				session(id).sent.filter(({ type }) => type === "session.resumeInterrupted");
			const told = (id: string) =>
				harness.sessionEvents.filter(({ sessionId }) => sessionId === id).map(({ event }) => event);
			const settled = async (id: string) => {
				for (let i = 0; i < 100 && harness.supervisor.isRecovering(id); i++) await Bun.sleep(5);
				expect(harness.supervisor.isRecovering(id)).toBe(false);
			};
			return { ...harness, store, session, resumes, told, settled };
		}

		test("goes on with every session that was working, and says nothing ended", async () => {
			const h = await dying();
			await h.supervisor.attach("s1");
			await h.supervisor.attach("s2");
			h.session("s1").emit({ type: "agent.start" });
			h.session("s1").emitGone("host exited with signal SIGKILL");
			h.session("s2").emitGone("host exited with signal SIGKILL");
			expect(h.supervisor.isBusy("s1")).toBe(true);
			await h.settled("s1");
			expect(h.resumes("s1")).toEqual([
				expect.objectContaining({
					turnNote: expect.stringContaining("signal SIGKILL"),
					continueQueue: true,
					crashed: true,
				}),
			]);
			expect(h.told("s1").map(({ type }) => type)).not.toContain("agent.end");
			expect(h.told("s1").map(({ type }) => type)).not.toContain("session.error");
			expect(h.store.get("s1")?.resumes).toBe(1);
			expect(h.resumes("s2")).toEqual([]);
			expect(h.told("s2")).toContainEqual(
				expect.objectContaining({
					type: "session.error",
					error: expect.objectContaining({
						message: expect.stringContaining("Sending a message starts a fresh agent"),
					}),
				}),
			);
		});

		test("waits before the second attempt and then gives up with a message", async () => {
			const h = await dying();
			await h.supervisor.attach("s1");
			h.session("s1").emit({ type: "agent.start" });
			h.session("s1").emitGone("out of memory");
			await h.settled("s1");
			h.session("s1").emit({ type: "agent.start" });
			h.session("s1").emitGone("out of memory");
			await expect(h.supervisor.attach("s1")).rejects.toThrow("continues by itself");
			expect(h.supervisor.streamingSessionIds()).toEqual(["s1"]);
			expect(h.resumes("s1")).toHaveLength(1);
			expect(h.told("s1")).toContainEqual(
				expect.objectContaining({
					type: "extension.notice",
					message: expect.stringContaining("continues by itself"),
				}),
			);
			await h.settled("s1");
			expect(h.resumes("s1")).toHaveLength(2);
			h.session("s1").emit({ type: "agent.start" });
			h.session("s1").emitGone("out of memory");
			await h.settled("s1");
			expect(h.resumes("s1")).toHaveLength(2);
			expect(h.store.get("s1")).toBeUndefined();
			expect(h.told("s1")).toContainEqual(
				expect.objectContaining({
					type: "session.error",
					error: expect.objectContaining({ message: expect.stringContaining("out of memory") }),
				}),
			);
			expect(h.globalEvents.at(-1)).toMatchObject({ attachment: "failed" });
			expect(await h.supervisor.attach("s1").then((runner) => runner.started)).toBe(true);
		});

		test.each(["stopped", "archived", "shut down"] as const)("stays down when %s", async (how) => {
			const h = await dying(how === "archived" ? { archived: ["s1"] } : {});
			await h.supervisor.attach("s1");
			const session = h.session("s1");
			session.emit({ type: "agent.start" });
			if (how === "stopped") await h.supervisor.get("s1")?.abort({ continueQueue: true });
			if (how === "shut down") await h.supervisor.stopAll();
			session.emitGone("host died");
			await h.settled("s1");
			expect(h.resumes("s1")).toEqual([]);
			if (how === "shut down") expect(h.store.get("s1")).toBeDefined();
			else {
				expect(h.store.get("s1")).toBeUndefined();
				expect(h.told("s1").map(({ type }) => type)).toContain("agent.end");
			}
		});

		test("is held back by a Stop during the wait", async () => {
			const h = await dying();
			await h.supervisor.attach("s1");
			h.session("s1").emit({ type: "agent.start" });
			h.session("s1").emitGone("first");
			await h.settled("s1");
			h.session("s1").emit({ type: "agent.start" });
			h.session("s1").emitGone("second");
			expect(h.supervisor.cancelContinuation("s1")).toBe(true);
			expect(h.supervisor.isBusy("s1")).toBe(false);
			expect(h.supervisor.streamingSessionIds()).toEqual([]);
			await Bun.sleep(60);
			expect(h.resumes("s1")).toHaveLength(1);
			expect(h.store.get("s1")).toBeUndefined();
			expect(h.told("s1")).toContainEqual({ type: "turn.end" });
		});
	});

	test.each(["finished", "resumed", "running", "limit", "missing"] as const)(
		"restart recovery handles %s",
		async (scenario) => {
			const root = await mkdtemp(join(tmpdir(), "restart-recovery-"));
			roots.push(root);
			const store = new InterruptedWork(join(root, "work.json"));
			const sessionId = scenario === "missing" ? "missing" : "s1";
			await store.set(sessionId, {
				turn: scenario !== "resumed",
				queueParked: false,
				planning: true,
				helpers: [{ id: "child", description: "Check CI" }],
			});
			if (scenario === "limit") {
				await store.noteResume(sessionId);
				await store.noteResume(sessionId);
			}
			const snapshot = store.get(sessionId);
			if (!snapshot) throw new Error("missing record");
			const { supervisor, plan, globalEvents } = makeHarness({
				interruptedWork: store,
				resumeState: scenario === "resumed" || scenario === "running" ? scenario : "finished",
			});
			try {
				await supervisor.resumeInterrupted(sessionId, snapshot);
				if (scenario === "resumed" || scenario === "running") {
					expect(store.get(sessionId)).toEqual({ ...snapshot, resumes: 1 });
					expect(plan.isPlanning(sessionId)).toBe(true);
				} else {
					expect(store.get(sessionId)).toBeUndefined();
					// A browser that connected meanwhile was told that it is working.
					if (scenario !== "missing")
						expect(globalEvents).toContainEqual({
							type: "session.activity",
							sessionId,
							streaming: false,
						});
				}
			} finally {
				await supervisor.stopAll();
			}
		},
	);

	test("announces background completion once after the parent turn ends", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		if (!session) throw new Error("missing session");
		const activity = () =>
			harness.globalEvents.filter((event) => event.type === "session.activity");

		session.emit({ type: "agent.start" });
		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: ["child"] } });
		session.emit({ type: "agent.end" });
		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: [] } });
		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: [] } });

		expect(activity()).toEqual([
			{ type: "session.activity", sessionId: "s1", streaming: true },
			{ type: "session.activity", sessionId: "s1", streaming: false },
			{ type: "session.activity", sessionId: "s1", streaming: false },
		]);
	});

	test("does not announce background completion while the parent is foregrounding", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		if (!session) throw new Error("missing session");
		const activity = () =>
			harness.globalEvents.filter((event) => event.type === "session.activity");

		session.emit({ type: "agent.start" });
		session.emit({
			type: "state",
			state: { ...session.state, backgroundAgentIds: ["child"] },
		});
		session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: [] } });
		expect(activity()).toEqual([{ type: "session.activity", sessionId: "s1", streaming: true }]);

		session.emit({ type: "agent.end" });
		session.emit({
			type: "state",
			state: { ...session.state, isStreaming: true, backgroundAgentIds: ["child"] },
		});
		session.emit({
			type: "state",
			state: { ...session.state, isStreaming: true, backgroundAgentIds: [] },
		});
		expect(activity()).toEqual([
			{ type: "session.activity", sessionId: "s1", streaming: true },
			{ type: "session.activity", sessionId: "s1", streaming: false },
		]);
	});

	for (const policy of ["idle", "unwatched", "capacity"] as const) {
		test(`background children prevent ${policy} eviction until they settle`, async () => {
			const harness = makeHarness({
				maxHosts: 1,
				idleTimeoutMs: policy === "idle" ? 5 : 0,
				viewerGraceMs: policy === "unwatched" ? 5 : 0,
			});
			await harness.supervisor.attach("s1");
			const session = harness.clients.get("/work/a")?.sessions.get("s1");
			if (!session) throw new Error("missing session");
			session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: ["child"] } });
			session.emit({ type: "agent.end" });
			harness.supervisor.noteWatchers("s1", 0);
			harness.setNow(10);
			await harness.supervisor.sweepIdle();
			await harness.supervisor.detach("s1", "manual detach");
			expect(session.closeCalls).toBe(0);
			if (policy === "capacity")
				await expect(harness.supervisor.attach("s2")).rejects.toMatchObject({
					code: "capacity_exhausted",
				});
			session.emit({ type: "state", state: { ...session.state, backgroundAgentIds: [] } });
			harness.setNow(20);
			if (policy === "capacity") await harness.supervisor.attach("s2");
			else await harness.supervisor.sweepIdle();
			expect(session.closeCalls).toBeGreaterThan(0);
		});
	}

	test("messages that wait after a stop keep a quiet session until they are gone", async () => {
		const harness = makeHarness({ maxHosts: 1, idleTimeoutMs: 5, viewerGraceMs: 5 });
		await harness.supervisor.attach("s1");
		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		if (!session) throw new Error("missing session");
		const waiting = (queuedMessageCount: number) =>
			session.emit({
				type: "state",
				state: { ...session.state, backgroundAgentIds: [], queuedMessageCount },
			});
		waiting(1);
		harness.supervisor.noteWatchers("s1", 0);
		harness.setNow(10);
		await harness.supervisor.sweepIdle();
		expect(session.closeCalls).toBe(0);
		expect(harness.supervisor.isBusy("s1")).toBe(false);
		await expect(harness.supervisor.attach("s2")).rejects.toMatchObject({
			code: "capacity_exhausted",
		});
		waiting(0);
		harness.setNow(20);
		await harness.supervisor.sweepIdle();
		expect(session.closeCalls).toBeGreaterThan(0);
	});

	test("work queued behind an operation that detaches finds no old agent", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		const moving = harness.supervisor.withSessionOperation("s1", () =>
			harness.supervisor.detachInOperation("s1", "moved"),
		);
		const queued = harness.supervisor.withSessionOperation("s1", async () =>
			harness.supervisor.get("s1"),
		);
		await moving;
		expect(await queued).toBeNull();
	});

	test("a disconnected viewer cannot evict work while its session runs", async () => {
		const harness = makeHarness({ idleTimeoutMs: 5, viewerGraceMs: 5 });
		await harness.supervisor.attach("s1");
		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		if (!session) throw new Error("missing session");
		session.emit({ type: "agent.start" });
		harness.supervisor.noteWatchers("s1", 0);
		harness.setNow(100);
		await harness.supervisor.sweepIdle();
		expect(session.closeCalls).toBe(0);
		expect(harness.supervisor.get("s1")).not.toBeNull();
	});

	test("watcher grace releases a quiet session and its host session", async () => {
		const harness = makeHarness({ idleTimeoutMs: 0, viewerGraceMs: 5 });
		await harness.supervisor.attach("s1");
		harness.supervisor.noteWatchers("s1", 0);
		harness.setNow(5);
		await harness.supervisor.sweepIdle();
		expect(harness.supervisor.get("s1")).toBeNull();
		expect(harness.clients.get("/work/a")?.sessions.get("s1")?.closeCalls).toBeGreaterThan(0);
	});

	test("idle reaping releases only a quiet session", async () => {
		const harness = makeHarness({ idleTimeoutMs: 5, viewerGraceMs: 0 });
		await harness.supervisor.attach("s1");
		harness.setNow(5);
		await harness.supervisor.sweepIdle();
		expect(harness.supervisor.attachedCount).toBe(0);
	});

	test("host eviction skips the host containing a busy session", async () => {
		const harness = makeHarness({ maxHosts: 2 });
		await harness.supervisor.attach("s1");
		await harness.supervisor.attach("s2");
		harness.clients.get("/work/a")?.sessions.get("s1")?.emit({ type: "agent.start" });
		await harness.supervisor.attach("s3");
		expect(harness.supervisor.get("s1")).not.toBeNull();
		expect(harness.supervisor.get("s2")).toBeNull();
		expect(harness.supervisor.get("s3")).not.toBeNull();
		expect(harness.globalEvents).toContainEqual({
			type: "session.attachment",
			sessionId: "s2",
			attachment: "evicted",
			reason: "made room for another host",
		});
	});

	test("a created session that is idle makes room for another host", async () => {
		const harness = makeHarness({ maxHosts: 1 });
		const { sessionId } = await harness.supervisor.createSession("/work/a");
		await harness.supervisor.attach("s2");
		expect(harness.supervisor.get(sessionId)).toBeNull();
		expect(harness.supervisor.get("s2")).not.toBeNull();
	});

	test("announces a failed attachment when a host session goes away", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		harness.clients.get("/work/a")?.sessions.get("s1")?.emitGone("host crashed");
		await Bun.sleep(0);
		await Bun.sleep(0);
		expect(harness.supervisor.get("s1")).toBeNull();
		expect(harness.globalEvents).toContainEqual(
			expect.objectContaining({
				type: "session.attachment",
				sessionId: "s1",
				attachment: "failed",
			}),
		);
	});

	for (const busy of ["streaming", "queued", "background", "compacting"] as const) {
		test(`Start refuses ${busy} work without aborting or consuming the draft`, async () => {
			const harness = makeHarness();
			await harness.supervisor.attach("s1");
			const session = harness.clients.get("/work/a")?.sessions.get("s1");
			const draft = harness.plan.publishDraft({
				sessionId: "s1",
				title: "Draft",
				planContent: "Work",
			});
			if (!session || !draft) throw new Error("missing session or draft");
			session.state = {
				...session.state,
				...(busy === "streaming" ? { isStreaming: true } : {}),
				...(busy === "queued" ? { queuedMessageCount: 1 } : {}),
				...(busy === "background" ? { backgroundAgentIds: ["child"] } : {}),
				...(busy === "compacting" ? { isCompacting: true } : {}),
			};
			session.emit({ type: "state", state: session.state });
			await expect(
				harness.supervisor.resolvePlanApproval("s1", draft.approvalId, { decision: "approve" }),
			).rejects.toMatchObject({ code: "invalid_state" });
			expect(harness.plan.getPendingApproval("s1")).toEqual(draft);
			expect(session.sent.some((command) => command.type === "session.abort")).toBe(false);
			expect(session.sent.some((command) => command.type === "session.prompt")).toBe(false);
		});
	}

	test("Start requires the latest revision and cannot execute twice", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-plan-revision-"));
		roots.push(root);
		const harness = makeHarness({
			sessions: [{ id: "s1", path: join(root, "s1.jsonl"), cwd: root }],
		});
		await harness.supervisor.attach("s1");
		const first = harness.plan.publishDraft({ sessionId: "s1", title: "Old", planContent: "Old" });
		const latest = harness.plan.publishDraft({ sessionId: "s1", title: "New", planContent: "New" });
		if (!first || !latest) throw new Error("missing draft");
		await expect(
			harness.supervisor.resolvePlanApproval("s1", first.approvalId, { decision: "approve" }),
		).rejects.toMatchObject({ code: "invalid_state" });
		expect(harness.plan.getPendingApproval("s1")).toEqual(latest);
		await harness.supervisor.resolvePlanApproval("s1", latest.approvalId, { decision: "approve" });
		await expect(
			harness.supervisor.resolvePlanApproval("s1", latest.approvalId, { decision: "approve" }),
		).rejects.toMatchObject({ code: "invalid_state" });
		const session = harness.clients.get(root)?.sessions.get("s1");
		if (!session) throw new Error("missing session");
		expect(session.sent.filter((command) => command.type === "session.prompt")).toHaveLength(1);
	});

	for (const lifecycle of ["detach", "sweep", "eviction", "death"] as const) {
		test(`${lifecycle} retains draft and intent for reattachment and Start`, async () => {
			const root = await mkdtemp(join(tmpdir(), "mica-plan-retention-"));
			roots.push(root);
			const harness = makeHarness({
				sessions: [
					{ id: "s1", path: join(root, "s1.jsonl"), cwd: "/work/a" },
					{ id: "s2", path: join(root, "s2.jsonl"), cwd: "/work/b" },
				],
				maxHosts: 1,
				idleTimeoutMs: 5,
				viewerGraceMs: 0,
			});
			await harness.supervisor.attach("s1");
			await harness.supervisor.setPlanMode("s1", "plan");
			const draft = harness.plan.publishDraft({
				sessionId: "s1",
				title: "Retained",
				planContent: "Work",
			});
			if (!draft) throw new Error("missing draft");
			if (lifecycle === "detach") await harness.supervisor.detach("s1");
			if (lifecycle === "sweep") {
				harness.setNow(5);
				await harness.supervisor.sweepIdle();
			}
			if (lifecycle === "eviction") await harness.supervisor.attach("s2");
			if (lifecycle === "death") {
				const session = harness.clients.get("/work/a")?.sessions.get("s1");
				if (!session) throw new Error("missing session");
				session.emitGone("host crashed");
				await Bun.sleep(0);
				await Bun.sleep(0);
			}
			expect(harness.supervisor.get("s1")).toBeNull();
			expect(harness.plan.getPendingApproval("s1")).toEqual(draft);
			expect(harness.plan.stateFor("s1", true).content).toBe("Work");
			expect(harness.plan.isPlanning("s1")).toBe(true);
			await harness.supervisor.attach("s1");
			const session = harness.clients.get("/work/a")?.sessions.get("s1");
			if (!session) throw new Error("missing session");
			expect(session.opened.at(-1)?.planning).toBe(true);
			await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, { decision: "approve" });
			expect(harness.plan.getPendingApproval("s1")).toBeUndefined();
			expect(harness.supervisor.get("s1")).not.toBeNull();
		});
	}

	test("deleting a detached session clears its draft and planning intent", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-plan-delete-"));
		roots.push(root);
		const harness = makeHarness({
			deletionRoot: root,
			sessions: [{ id: "s1", path: join(root, "s1.jsonl"), cwd: root }],
		});
		harness.plan.setMode("s1", "plan");
		harness.plan.publishDraft({ sessionId: "s1", title: "Draft", planContent: "Work" });
		await harness.supervisor.deleteSession("s1");
		expect(harness.plan.stateFor("s1", true)).toEqual({ mode: "none" });
	});

	for (const preserveContext of [true, false]) {
		test(`installed read tool reads exact edited execution plan with preserveContext=${preserveContext}`, async () => {
			const root = await mkdtemp(join(tmpdir(), "mica-plan-read-"));
			roots.push(root);
			const harness = makeHarness({
				sessions: [{ id: "s1", path: join(root, "s1.jsonl"), cwd: root }],
			});
			const runner = await harness.supervisor.attach("s1");
			await harness.supervisor.setPlanMode("s1", "plan");
			const draft = harness.plan.publishDraft({
				sessionId: "s1",
				title: "Read",
				planContent: "Original",
			});
			if (!draft) throw new Error("missing draft");
			const editedContent = "## Approved direction\nUse the edited document, not the original.";
			await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
				decision: "approve",
				...(preserveContext ? {} : { preserveContext: false }),
				editedContent,
			});
			const session = harness.clients.get(root)?.sessions.get("s1");
			if (!session) throw new Error("missing session");
			const prompt = session.sent.find((command) => command.type === "session.prompt");
			if (!prompt) throw new Error("missing execution prompt");
			const text = String(prompt.text);
			expect(text).toContain(editedContent);
			const path = text.match(/absolute filesystem path `([^`]+)`/)?.[1];
			expect(path?.startsWith("/")).toBe(true);
			const result = await session.callTool({
				callId: "read-plan",
				name: "read",
				arguments: { path },
			});
			expect(result.isError).not.toBe(true);
			expect(result.output).toContain("Approved direction");
			expect(result.output).toContain("Use the edited document, not the original.");
			expect(session.sent.some((command) => command.type === "session.setModel")).toBe(false);
			expect(session.sent.some((command) => command.type === "session.compact")).toBe(false);
			expect(harness.supervisor.get(preserveContext ? "s1" : "created-2")).toBe(runner);
		});
	}

	test("explicit summary compacts before same-session execution", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-plan-summary-"));
		roots.push(root);
		const harness = makeHarness({
			sessions: [{ id: "s1", path: join(root, "s1.jsonl"), cwd: root }],
		});
		const runner = await harness.supervisor.attach("s1");
		const order: string[] = [];
		const prompt = runner.prompt.bind(runner);
		runner.compact = async () => {
			order.push("compact");
		};
		runner.prompt = async (...args) => {
			order.push("prompt");
			return prompt(...args);
		};
		const draft = harness.plan.publishDraft({
			sessionId: "s1",
			title: "Summary",
			planContent: "Work",
		});
		if (!draft) throw new Error("missing draft");
		await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
			decision: "approve",
			compactBeforeExecute: true,
		});
		expect(order).toEqual(["compact", "prompt"]);
		expect(harness.supervisor.get("s1")).toBe(runner);
	});

	test("plan execution rekeys the live runner without spawning another host", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-supervisor-plan-"));
		roots.push(root);
		const sessionPath = join(root, "s1.jsonl");
		const harness = makeHarness({ sessions: [{ id: "s1", path: sessionPath, cwd: "/work/a" }] });
		const runner = await harness.supervisor.attach("s1");
		harness.plan.setMode("s1", "plan");
		const draft = harness.plan.publishDraft({
			sessionId: "s1",
			title: "Ship it",
			planContent: "- do it",
		});
		if (!draft) throw new Error("missing draft");
		await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
			decision: "approve",
			preserveContext: false,
		});
		expect(harness.supervisor.get("s1")).toBeNull();
		expect(harness.supervisor.get("created-2")).toBe(runner);
		expect(harness.pool.hostCount).toBe(1);
		expect(harness.globalEvents).toContainEqual(
			expect.objectContaining({
				type: "plan.execution.started",
				planningSessionId: "s1",
				executionSessionId: "created-2",
			}),
		);
	});

	for (const failure of ["release", "rekey", "tools", "persistence", "prompt"] as const) {
		test(`plan execution recovers ownership after ${failure} fails`, async () => {
			const root = await mkdtemp(join(tmpdir(), "mica-plan-failure-"));
			roots.push(root);
			const injected = new Error(`${failure} failed`);
			let failRelease = failure === "release";
			const browser = {
				releaseSession: async () => {
					if (failRelease) {
						failRelease = false;
						throw injected;
					}
				},
			} as unknown as BrowserTabRegistry;
			const harness = makeHarness({
				sessions: [{ id: "s1", path: join(root, "s1.jsonl"), cwd: "/work/a" }],
				browser,
			});
			const runner = await harness.supervisor.attach("s1");
			harness.plan.setMode("s1", "plan");
			harness.plan.setMode("created-2", "plan");
			const decision = { decision: "approve", preserveContext: false } as const;
			const approval = harness.plan.publishDraft({
				sessionId: "s1",
				title: "Ship it",
				planContent: "- do it",
				signal: new AbortController().signal,
			});
			const approvalId = harness.plan.stateFor("s1").awaitingApproval?.approvalId;
			if (!approvalId) throw new Error("missing plan approval");
			if (failure === "rekey") {
				const rekey = harness.pool.rekeySession.bind(harness.pool);
				harness.pool.rekeySession = () => {
					harness.pool.rekeySession = rekey;
					throw injected;
				};
			}
			if (failure === "tools") {
				const install = runner.setCustomTools.bind(runner);
				runner.setCustomTools = async () => {
					runner.setCustomTools = install;
					throw injected;
				};
			}
			if (failure === "persistence") await writeFile(join(root, "created-2"), "blocked");
			if (failure === "prompt")
				runner.prompt = async () => {
					throw injected;
				};
			await expect(
				harness.supervisor.resolvePlanApproval("s1", approvalId, decision),
			).rejects.toThrow(failure === "persistence" ? undefined : injected.message);
			expect(harness.supervisor.get("s1")).toBeNull();
			expect(harness.supervisor.get("created-2")).toBe(runner);
			expect(harness.plan.getPendingApproval("s1")).toEqual(approval);
			expect(harness.plan.stateFor("s1", true).content).toBe("- do it");
			expect(
				harness.sessionEvents.filter(({ event }) => event.type === "session.error"),
			).toContainEqual(
				expect.objectContaining({
					sessionId: "created-2",
					event: expect.objectContaining({ type: "session.error" }),
				}),
			);
			expect(harness.globalEvents.some((event) => event.type === "plan.execution.started")).toBe(
				failure === "prompt",
			);
			await harness.supervisor.detach("created-2");
			expect(harness.supervisor.attachedCount).toBe(0);
			expect(await harness.supervisor.attach("s1")).not.toBe(runner);
		});
	}

	for (const failure of ["persistence", "prompt"] as const) {
		test(`failed fresh-session ${failure} releases host capacity after rekey`, async () => {
			const root = await mkdtemp(join(tmpdir(), "mica-plan-capacity-"));
			roots.push(root);
			const harness = makeHarness({
				maxHosts: 1,
				sessions: [
					{ id: "s1", path: join(root, "s1.jsonl"), cwd: "/work/a" },
					{ id: "s2", path: join(root, "s2.jsonl"), cwd: "/work/b" },
				],
			});
			const runner = await harness.supervisor.attach("s1");
			await harness.supervisor.setPlanMode("s1", "plan");
			const draft = harness.plan.publishDraft({
				sessionId: "s1",
				title: "Ship",
				planContent: "Work",
			});
			if (!draft) throw new Error("missing draft");
			if (failure === "persistence") await writeFile(join(root, "created-2"), "blocked");
			else
				runner.prompt = async () => {
					throw new Error("prompt failed");
				};
			await expect(
				harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
					decision: "approve",
					preserveContext: false,
				}),
			).rejects.toThrow();
			expect(harness.plan.getPendingApproval("s1")).toEqual(draft);
			await harness.supervisor.attach("s2");
			expect(harness.supervisor.get("created-2")).toBeNull();
			expect(harness.supervisor.get("s2")).not.toBeNull();
		});
	}

	test("a delayed handoff failure preserves a newer approval on the original session", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-plan-delayed-failure-"));
		roots.push(root);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const browser = {
			releaseSession: async (sessionId: string) => {
				if (sessionId === "s1") {
					entered.resolve();
					await release.promise;
				}
			},
		} as unknown as BrowserTabRegistry;
		const harness = makeHarness({
			sessions: [{ id: "s1", path: join(root, "s1.jsonl"), cwd: "/work/a" }],
			browser,
		});
		const runner = await harness.supervisor.attach("s1");
		harness.plan.setMode("s1", "plan");
		const old = harness.plan.publishDraft({
			sessionId: "s1",
			title: "Old plan",
			planContent: "- old work",
		});
		if (!old) throw new Error("missing draft");
		const execution = harness.supervisor.resolvePlanApproval("s1", old.approvalId, {
			decision: "approve",
			preserveContext: false,
		});
		const failed = execution.catch((error: unknown) => error);
		await entered.promise;
		expect(harness.supervisor.get("s1")).toBeNull();
		expect(harness.supervisor.get("created-2")).toBe(runner);
		harness.plan.setMode("s1", "plan");
		harness.plan.publishDraft({
			sessionId: "s1",
			title: "New plan",
			planContent: "- new work",
			signal: new AbortController().signal,
		});
		const newer = harness.plan.stateFor("s1", true);
		expect(newer.awaitingApproval).toBeDefined();
		release.reject(new Error("delayed release failed"));
		expect(await failed).toEqual(new Error("delayed release failed"));
		expect(harness.plan.stateFor("s1", true)).toEqual(newer);
		expect(harness.plan.stateFor("created-2")).toEqual({ mode: "none" });
		expect(harness.sessionEvents).toContainEqual({
			sessionId: "created-2",
			event: expect.objectContaining({ type: "session.error" }),
		});
		await harness.supervisor.detach("created-2");
		expect(harness.supervisor.attachedCount).toBe(0);
	});

	test("handing execution to a role applies its model and its effort", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-supervisor-role-"));
		roots.push(root);
		const sessionPath = join(root, "s1.jsonl");
		const harness = makeHarness({
			sessions: [{ id: "s1", path: sessionPath, cwd: "/work/a" }],
			modelRoles: [
				{
					role: "cheap",
					model: "openai-codex/gpt-5.4-mini",
					thinking: "low",
					scope: "global",
				},
			],
		});
		await harness.supervisor.attach("s1");
		harness.plan.setMode("s1", "plan");
		const draft = harness.plan.publishDraft({
			sessionId: "s1",
			title: "Ship it",
			planContent: "- do it",
		});
		if (!draft) throw new Error("missing draft");
		await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
			decision: "approve",
			executionModelRole: "cheap",
		});

		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		const setModel = session?.sent.find((command) => command.type === "session.setModel");
		/*
		 * The effort travels with the model. A role can pin one, the panel writes it, and
		 * for a while nothing read it back out again.
		 */
		expect(setModel).toEqual({
			type: "session.setModel",
			provider: "openai-codex",
			modelId: "gpt-5.4-mini",
			thinkingLevel: "low",
		});
	});

	test("a role that pins no effort leaves the effort alone", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-supervisor-role-plain-"));
		roots.push(root);
		const sessionPath = join(root, "s1.jsonl");
		const harness = makeHarness({
			sessions: [{ id: "s1", path: sessionPath, cwd: "/work/a" }],
			modelRoles: [{ role: "cheap", model: "openai-codex/gpt-5.4-mini", scope: "project" }],
		});
		await harness.supervisor.attach("s1");
		harness.plan.setMode("s1", "plan");
		const draft = harness.plan.publishDraft({
			sessionId: "s1",
			title: "Ship it",
			planContent: "- do it",
		});
		if (!draft) throw new Error("missing draft");
		await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
			decision: "approve",
			executionModelRole: "cheap",
		});

		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		const setModel = session?.sent.find((command) => command.type === "session.setModel");
		expect(setModel).toEqual({
			type: "session.setModel",
			provider: "openai-codex",
			modelId: "gpt-5.4-mini",
		});
	});

	test("an unknown role changes nothing rather than losing the plan", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-supervisor-role-unknown-"));
		roots.push(root);
		const sessionPath = join(root, "s1.jsonl");
		const harness = makeHarness({ sessions: [{ id: "s1", path: sessionPath, cwd: "/work/a" }] });
		await harness.supervisor.attach("s1");
		harness.plan.setMode("s1", "plan");
		const draft = harness.plan.publishDraft({
			sessionId: "s1",
			title: "Ship it",
			planContent: "- do it",
		});
		if (!draft) throw new Error("missing draft");
		await harness.supervisor.resolvePlanApproval("s1", draft.approvalId, {
			decision: "approve",
			executionModelRole: "gone",
		});

		const session = harness.clients.get("/work/a")?.sessions.get("s1");
		expect(session?.sent.some((command) => command.type === "session.setModel")).toBe(false);
		// The plan still started, which is the point of ignoring the stale name.
		expect(harness.globalEvents).toContainEqual(
			expect.objectContaining({ type: "plan.execution.started", planningSessionId: "s1" }),
		);
	});

	test("ownership check refuses a cold write while a host holds the session", async () => {
		const harness = makeHarness();
		await harness.supervisor.attach("s1");
		expect(harness.supervisor.isSessionHeld("s1")).toBe(true);
		expect(() => harness.supervisor.assertColdWriteAllowed("s1")).toThrow(
			/held by a live agent host/,
		);
		await harness.supervisor.detach("s1");
		expect(() => harness.supervisor.assertColdWriteAllowed("s1")).not.toThrow();
	});

	/*
	 * What makes a revert last. Moving through the tree appends nothing to the session
	 * file, so a fresh child always opens on the newest entry written. Without this the
	 * files stay as the revert put them back and the conversation returns.
	 */
	test("puts a reopened session back on the branch it was reading", async () => {
		const harness = makeHarness({ sessionLeaves: { s1: "entry-7" } });

		await harness.supervisor.attach("s1");

		/*
		 * Set, not branched to. Branching to an entry replaces it, so restoring that way
		 * would step past the entry and walk one turn further back on every reopen.
		 */
		expect(harness.setLeafCalls()).toEqual(["entry-7"]);
		expect(harness.branchCalls()).toEqual([]);
	});

	test("asks for no move when the newest entry is the one being read", async () => {
		const harness = makeHarness();

		await harness.supervisor.attach("s1");

		expect(harness.setLeafCalls()).toEqual([]);
	});

	test("forgets a branch the session file no longer holds, and still opens", async () => {
		// The child refuses an entry that is not there, which is how a session file that
		// has been rewritten is noticed. Opening on the newest entry is a fair landing.
		const harness = makeHarness({
			sessionLeaves: { s1: "entry-gone" },
			missingEntries: ["entry-gone"],
		});

		const runner = await harness.supervisor.attach("s1");

		expect(runner.started).toBe(true);
		expect(harness.leaves.s1).toBeUndefined();
	});

	/*
	 * A refusal means a turn is running, which passes. Dropping the branch there would
	 * quietly undo a revert that was asked for once and meant.
	 */
	/*
	 * A host that cannot answer right now has not proved the branch is gone. Forgetting
	 * it there would undo a revert at the next restart, quietly and for good.
	 */
	test("keeps a branch when restoring fails for any other reason", async () => {
		const harness = makeHarness({ sessionLeaves: { s1: "entry-7" }, setLeafFails: true });

		const runner = await harness.supervisor.attach("s1");

		expect(runner.started).toBe(true);
		expect(harness.leaves.s1).toBe("entry-7");
	});

	test("keeps a branch that was restored", async () => {
		const harness = makeHarness({ sessionLeaves: { s1: "entry-7" } });

		await harness.supervisor.attach("s1");

		expect(harness.leaves.s1).toBe("entry-7");
	});

	test("keeps a leaf the host did move to", async () => {
		const harness = makeHarness({ sessionLeaves: { s1: "entry-7" } });

		await harness.supervisor.attach("s1");

		expect(harness.leaves.s1).toBe("entry-7");
	});
});

/*
 * One conversation must not be able to hold up the others.
 *
 * Attach, create and delete shared one queue across every session, so the cap on
 * how many hosts may run could be checked without two callers racing. The cap is
 * the pool's, and is kept there now; what this queue is for is that a session is
 * attached one at a time.
 *
 * As a global lock it made every conversation wait on the slowest one. A host
 * that took sixty-one seconds to answer, and then failed, left another session
 * showing "Connecting to agent..." for the whole minute — a session that attached
 * in under two seconds the moment the queue in front of it cleared.
 */
describe("attaching two sessions at once", () => {
	test("a slow host does not hold up a session in another directory", async () => {
		const held = Promise.withResolvers<void>();
		const harness = makeHarness({
			connectGate: (cwd) => (cwd === "/work/a" ? held.promise : undefined),
		});

		const slow = harness.supervisor.attach("s1");
		// The one behind it must not need the slow one to finish.
		const quick = await harness.supervisor.attach("s2");

		expect(quick.cwd).toBe("/work/b");
		held.resolve();
		await slow;
	});

	test("a host that never answers does not strand the rest", async () => {
		const harness = makeHarness({
			connectGate: (cwd) => (cwd === "/work/a" ? new Promise<void>(() => undefined) : undefined),
		});

		void harness.supervisor.attach("s1").catch(() => undefined);

		expect((await harness.supervisor.attach("s2")).cwd).toBe("/work/b");
		expect((await harness.supervisor.attach("s3")).cwd).toBe("/work/c");
	});

	test("two callers for one session still get one attach", async () => {
		const harness = makeHarness();

		const [first, second] = await Promise.all([
			harness.supervisor.attach("s1"),
			harness.supervisor.attach("s1"),
		]);

		// The invariant the queue is actually for.
		expect(first).toBe(second);
		expect(harness.supervisor.attachedCount).toBe(1);
	});
});
