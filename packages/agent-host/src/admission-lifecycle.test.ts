import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createEventBus,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { AdmissionCoordinator } from "../../server/src/usage/admission.ts";
import { admissionConnection } from "../../server/src/usage/admission-connection.ts";
import { RequestUsageStore } from "../../server/src/usage/requests.ts";
import { AdmissionClient, admissionGate, setAdmissionClient } from "./admission.ts";
import type { RuntimePolicy } from "./runtime-policy.ts";
import type { AdmissionInfo } from "./wire.ts";

const vendor = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
const { AgentManager } = await import(new URL("src/agent-manager.ts", vendor).href);
const { forgetRoot } = await import(new URL("src/runtime-policy.ts", vendor).href);
const { registerAgents } = await import(new URL("src/agent-types.ts", vendor).href);
const { DEFAULT_AGENTS } = await import(new URL("src/default-agents.ts", vendor).href);

test("parent tool waits, nested children and resumed children share root admission without deadlock", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "admission-lifecycle-"));
	const usage = new RequestUsageStore({ agentDir: cwd });
	const coordinator = new AdmissionCoordinator(usage, { maxConcurrentRequests: 1 });
	const connection = admissionConnection(coordinator, usage, async () => ({
		maxConcurrentRequests: 1,
	}));
	const acquired: AdmissionInfo[] = [];
	const client = new AdmissionClient((frame) => {
		registerAgents(
			new Map([
				[
					"admission-child",
					{
						...DEFAULT_AGENTS.get("general-purpose"),
						name: "admission-child",
						allowedSubagents: ["*"],
						extensions: false,
					},
				],
			]),
		);
		if (frame.type === "admission.acquire") acquired.push(frame);
		connection.onAdmission(frame, (reply) => client.receive(reply));
	});
	setAdmissionClient(client);
	const manager = new AgentManager();
	const rootManager = SessionManager.inMemory(cwd);
	const rootSessionId = rootManager.getSessionId();
	const policy: RuntimePolicy = {
		rootSessionId,
		cwd,
		mode: "normal",
		allowedTools: null,
		canSpawn: true,
		canSchedule: true,
		canRunGates: true,
		canCreateWorktrees: true,
	};
	const events = createEventBus();
	events.on("mica:subagent-policy", (value) =>
		(
			value as {
				register(
					p: RuntimePolicy,
					resolver: () => RuntimePolicy,
					reporter: undefined,
					factory: typeof admissionGate,
				): void;
			}
		).register(policy, () => policy, undefined, admissionGate),
	);
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "admission-faux",
		api: "admission-faux",
		models: [
			{
				id: "one",
				name: "One",
				contextWindow: 200000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	runtime.registerNativeProvider(faux.provider);
	const registry = new ModelRegistry(runtime);
	const model = registry.find("admission-faux", "one");
	if (!model) throw new Error("Missing faux model");
	const ctx = {
		cwd,
		model,
		modelRegistry: registry,
		getSystemPrompt: () => "",
		sessionManager: rootManager,
		ui: { notify() {} },
		hasUI: false,
	};
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
	});
	await resourceLoader.reload();
	let childId = "";
	const { session } = await createAgentSession({
		cwd,
		agentDir: cwd,
		sessionManager: rootManager,
		modelRuntime: runtime,
		model,
		settingsManager,
		resourceLoader,
		requestGate: admissionGate(rootSessionId),
		customTools: [
			{
				name: "nested",
				label: "nested",
				description: "nested",
				parameters: { type: "object", properties: {} } as never,
				execute: async () => {
					childId = manager.spawn({ events } as never, ctx as never, "admission-child", "child", {
						description: "child",
					});
					await manager.awaitStartup(childId);
					await manager.getRecord(childId).promise;
					const nestedId = manager.spawn(
						{ events } as never,
						ctx as never,
						"admission-child",
						"nested",
						{ parentAgentId: childId, isolated: true, description: "nested" },
					);
					await manager.awaitStartup(nestedId);
					await manager.getRecord(nestedId).promise;
					expect(manager.getRecord(nestedId).status).toBe("completed");
					return { content: [{ type: "text", text: "done" }], details: {} };
				},
			},
		],
	});
	try {
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("nested", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("child")]),
			fauxAssistantMessage([fauxText("nested")]),
			fauxAssistantMessage([fauxText("parent")]),
		]);
		await session.prompt("delegate");
		expect(session.state.messages.filter((message) => message.role === "toolResult")).toEqual(
			expect.arrayContaining([expect.objectContaining({ isError: false })]),
		);
		expect(manager.getRecord(childId).status).toBe("completed");
		faux.setResponses([fauxAssistantMessage([fauxText("resumed")])]);
		await manager.resume(childId, "resume");
		expect(acquired).toHaveLength(5);
		expect(
			acquired.every(
				(info) => info.rootSessionId === rootSessionId && info.maxOutputTokens === 8192,
			),
		).toBe(true);
		expect(acquired.filter((info) => info.agentId === childId)).toHaveLength(2);
		faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" }),
			fauxAssistantMessage([fauxText("retry succeeded")]),
		]);
		await session.prompt("retry");
		expect(acquired.slice(-2).map((info) => info.kind)).toEqual(["turn", "retry"]);
		const held = await admissionGate(rootSessionId)({
			provider: model.provider,
			modelId: model.id,
			kind: "turn",
			sessionId: rootSessionId,
			maxOutputTokens: 8192,
		});
		const abort = new AbortController();
		const waiting = admissionGate(
			rootSessionId,
			"waiting",
		)({
			provider: model.provider,
			modelId: model.id,
			kind: "turn",
			sessionId: rootSessionId,
			maxOutputTokens: 8192,
			signal: abort.signal,
		});
		abort.abort();
		await expect(waiting).rejects.toThrow("cancelled");
		held.release();
	} finally {
		await session.dispose();
		registerAgents(new Map());
		manager.dispose();
		forgetRoot(rootSessionId);
		client.disconnect();
		connection.onAdmissionDisconnect();
		await rm(cwd, { recursive: true, force: true });
	}
}, 30000);

test("admission reserves the provider output bound without a separate cap", async () => {
	let reservation: number | undefined;
	const client = new AdmissionClient((frame) => {
		if (frame.type !== "admission.acquire") return;
		reservation = frame.maxOutputTokens;
		client.receive({ type: "admission.granted", requestId: frame.requestId });
	});
	setAdmissionClient(client);
	try {
		const permit = await admissionGate("root")({
			provider: "test",
			modelId: "test",
			kind: "turn",
			sessionId: "root",
			maxOutputTokens: 65536,
		});
		expect(reservation).toBe(65536);
		permit.release();
	} finally {
		client.disconnect();
	}
});
