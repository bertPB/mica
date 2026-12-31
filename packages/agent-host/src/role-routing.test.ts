import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
	createEventBus,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { resolveAgentInvocationConfig } from "@tintinweb/pi-subagents/src/invocation-config.ts";

test("configured roles preserve model and effort precedence and fail explicitly", () => {
	const cwd = mkdtempSync(join(tmpdir(), "role-routing-"));
	const key = Symbol.for("mica:model-roles");
	const shared = globalThis as Record<symbol, unknown>;
	const hosted = shared[key];
	delete shared[key];
	try {
		mkdirSync(join(cwd, ".pi"));
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				modelRoles: {
					economy: { provider: "test", modelId: "small", thinkingLevel: "low" },
				},
			}),
		);
		const role = resolveAgentInvocationConfig(undefined, { role: "economy" }, { cwd });
		expect(role.modelInput).toBe("test/small");
		expect(role.thinking).toBe("low");
		const explicit = resolveAgentInvocationConfig(
			undefined,
			{ role: "economy", model: "test/explicit" },
			{ cwd },
		);
		expect(explicit.modelInput).toBe("test/explicit");
		expect(explicit.thinking).toBeUndefined();
		const pin = resolveAgentInvocationConfig(
			{ model: "test/pin", thinking: "high" } as never,
			{ role: "economy", model: "test/explicit", thinking: "low" },
			{ cwd },
		);
		expect(pin.modelInput).toBe("test/pin");
		expect(pin.thinking).toBe("high");
		expect(() =>
			resolveAgentInvocationConfig(undefined, { role: "missing-stage-six-role" }, { cwd }),
		).toThrow("Unknown or unconfigured model role");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
		if (hosted !== undefined) shared[key] = hosted;
	}
});

test("host roles are authoritative for Agent, workflow and scheduled precedence", async () => {
	const vendor = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
	const { createWorkflowHost } = await import(new URL("src/workflow/host.ts", vendor).href);
	const { SubagentScheduler } = await import(new URL("src/schedule.ts", vendor).href);
	const { registerAgents } = await import(new URL("src/agent-types.ts", vendor).href);
	const key = Symbol.for("mica:model-roles");
	const shared = globalThis as Record<symbol, unknown>;
	const previous = shared[key];
	const cwd = mkdtempSync(join(tmpdir(), "host-role-routing-"));
	const models = ["parent", "small", "explicit", "pin"].map((id) => ({
		provider: "test",
		id,
		name: id,
	}));
	const ctx = {
		cwd,
		model: models[0],
		hasUI: false,
		ui: { notify() {} },
		modelRegistry: {
			getAll: () => models,
			getAvailable: () => models,
			find: (_provider: string, id: string) => models.find((model) => model.id === id),
		},
		sessionManager: { getSessionId: () => "role-root" },
	};
	const events: unknown[] = [];
	let currentRoles: unknown = [{ role: "economy", model: "test/small", thinking: "low" }];
	const pi = {
		events: {
			emit: (name: string, value: unknown) => {
				if (name === "mica:refresh-model-roles")
					(value as { register(refresh: () => Promise<unknown>): void }).register(
						async () => currentRoles,
					);
				else events.push(value);
			},
		},
	};
	const captured: Array<{
		model: { id: string };
		thinkingLevel?: string;
		invocation: { routing: { source: string } };
	}> = [];
	const manager = {
		spawnAndWait: async (
			_pi: unknown,
			_ctx: unknown,
			_type: string,
			_prompt: string,
			options: (typeof captured)[number],
		) => {
			captured.push(options);
			return {
				record: {
					id: "role-child",
					status: "completed",
					result: "ok",
					lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
				},
			};
		},
		spawn: (
			_pi: unknown,
			_ctx: unknown,
			_type: string,
			_prompt: string,
			options: (typeof captured)[number],
		) => {
			captured.push(options);
			return "scheduled-child";
		},
		awaitStartup: () => Promise.resolve(),
		getRecord: () => ({ status: "completed" }),
	};
	try {
		shared[key] = [{ role: "economy", model: "test/small", thinking: "low" }];
		registerAgents(
			new Map([["role-pin", { name: "role-pin", model: "test/pin", thinking: "high" }]]),
		);
		expect(resolveAgentInvocationConfig(undefined, { role: "economy" }, { cwd }).modelInput).toBe(
			"test/small",
		);
		const host = createWorkflowHost({ pi, ctx, manager });
		for (const [agentType, model, expected, effort, source, requestedEffort] of [
			["general-purpose", undefined, "small", "low", "role"],
			["general-purpose", "test/explicit", "explicit", undefined, "explicit"],
			["role-pin", "test/explicit", "explicit", "high", "explicit", undefined],
			["role-pin", "test/explicit", "explicit", "low", "explicit", "low"],
		] as const) {
			const result = await host.spawnAgent({
				agentId: "role-child",
				index: 0,
				label: "role",
				prompt: "role",
				agentType,
				role: "economy",
				model,
				effort: requestedEffort,
			});
			expect(result.ok).toBe(true);
			expect(captured.at(-1)?.model.id).toBe(expected);
			expect(captured.at(-1)?.thinkingLevel).toBe(effort);
			expect(captured.at(-1)?.invocation.routing.source).toBe(source);
			const scheduler = new SubagentScheduler();
			const job = {
				enabled: true,
				subagent_type: agentType,
				role: "economy",
				model,
				thinking: requestedEffort,
				prompt: "role",
				description: "role",
				scheduleType: "once",
				schedule: new Date(Date.now() + 60_000).toISOString(),
			};
			scheduler.start(pi, ctx, manager, { list: () => [], get: () => job, update() {} });
			await scheduler.executeJob("role-job");
			expect(captured.at(-1)?.model.id).toBe(expected);
			expect(captured.at(-1)?.thinkingLevel).toBe(effort);
			expect(captured.at(-1)?.invocation.routing.source).toBe(source);
			scheduler.stop();
		}
		currentRoles = [{ role: "economy", model: "test/parent", thinking: "high" }];
		expect(
			(
				await host.spawnAgent({
					agentId: "changed",
					index: 1,
					label: "changed",
					prompt: "role",
					agentType: "general-purpose",
					role: "economy",
				})
			).ok,
		).toBe(true);
		expect(captured.at(-1)?.model.id).toBe("parent");
		const changedScheduler = new SubagentScheduler();
		changedScheduler.start(pi, ctx, manager, {
			list: () => [],
			get: () => ({
				enabled: true,
				subagent_type: "general-purpose",
				role: "economy",
				prompt: "changed",
				description: "changed",
				scheduleType: "once",
			}),
			update() {},
		});
		await changedScheduler.executeJob("changed");
		expect(captured.at(-1)?.model.id).toBe("parent");
		changedScheduler.stop();
		currentRoles = [];
		shared[key] = [];
		expect(() => resolveAgentInvocationConfig(undefined, { role: "economy" }, { cwd })).toThrow(
			"Unknown or unconfigured model role",
		);
		expect(
			(
				await host.spawnAgent({
					agentId: "missing",
					index: 1,
					label: "missing",
					prompt: "role",
					agentType: "general-purpose",
					role: "economy",
				})
			).error,
		).toContain("Unknown or unconfigured model role");
	} finally {
		registerAgents(new Map());
		if (previous === undefined) delete shared[key];
		else shared[key] = previous;
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("a provider fallback is explicitly recorded on the real child run", async () => {
	const vendor = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
	const { AgentManager } = await import(new URL("src/agent-manager.ts", vendor).href);
	const cwd = mkdtempSync(join(tmpdir(), "role-escalation-"));
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "fallback-role",
		api: "fallback-role",
		models: [{ id: "small", name: "small", contextWindow: 200000, maxTokens: 8192 }],
	});
	runtime.registerNativeProvider(faux.provider);
	const registry = new ModelRegistry(runtime);
	const model = registry.find("fallback-role", "small");
	if (!model) throw new Error("Missing faux model");
	const events = createEventBus();
	const reported: unknown[] = [];
	events.on("subagents:routing", (event) => reported.push(event));
	const manager = new AgentManager();
	faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
	try {
		const { record } = await manager.spawnAndWait(
			{ events },
			{
				cwd,
				model,
				modelRegistry: registry,
				sessionManager: SessionManager.inMemory(cwd),
				getSystemPrompt: () => "",
				hasUI: false,
				ui: { notify() {} },
			},
			"general-purpose",
			"Return done",
			{
				model,
				invocation: {
					routing: {
						requested: { role: "economy" },
						source: "role",
						selectedModel: "unavailable-role/small",
					},
				},
			},
		);
		expect(record.status).toBe("completed");
		expect(record.routing.effective.model).toBe("fallback-role/small");
		expect(record.routing.requested).toEqual({ role: "economy" });
		expect(record.routing.escalated).toContain("unavailable-role/small");
		expect(reported).toEqual([{ id: record.id, routing: record.routing }]);
		registry.getAvailable = () => registry.getAll();
		record.invocation.routing.source = "explicit";
		faux.setResponses([fauxAssistantMessage([fauxText("continued fallback")])]);
		const resumed = await manager.resume(record.id, "Continue the report");
		expect(resumed.status).toBe("completed");
		expect(resumed.routing.escalated).toContain("unavailable-role/small");
		expect(reported.at(-1)).toEqual({ id: record.id, routing: resumed.routing });
	} finally {
		await manager.abortAll();
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("simultaneous roots resolve against their own authoritative role snapshots", async () => {
	const vendor = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
	const { refreshModelRoles } = await import(new URL("src/model-roles.ts", vendor).href);
	const models = await Promise.all(
		["first", "second"].map(async (model) => {
			const pi = {
				events: {
					emit: (_name: string, request: { register(refresh: () => Promise<unknown>): void }) =>
						request.register(async () => [{ role: "economy", model: `test/${model}` }]),
				},
			};
			const roles = await refreshModelRoles(pi);
			await Promise.resolve();
			return resolveAgentInvocationConfig(undefined, { role: "economy" }, { roles }).modelInput;
		}),
	);
	expect(models).toEqual(["test/first", "test/second"]);
});
