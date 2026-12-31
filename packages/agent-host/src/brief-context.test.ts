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
import { HOUSE_RULES } from "./house-rules.ts";

const vendor = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
const { prepareHandoff } = await import(new URL("src/context.ts", vendor).href);
const { AgentManager } = await import(new URL("src/agent-manager.ts", vendor).href);
const { registerAgents } = await import(new URL("src/agent-types.ts", vendor).href);
test("brief context validates bounds and rejects competing history modes", () => {
	for (const params of [
		{ context: "brief", brief: "focused", inherit_context: true },
		{ context: "brief", brief: "x".repeat(16001) },
		{ context: "brief", brief: "focused", references: Array(33).fill("ref") },
		{ brief: "focused" },
		{ context: "brief" },
	])
		expect(() => resolveAgentInvocationConfig(undefined, params as never)).toThrow();
	expect(() =>
		resolveAgentInvocationConfig({ inheritContext: true } as never, {
			context: "brief",
			brief: "focused",
		}),
	).toThrow("cannot be combined");
	expect(resolveAgentInvocationConfig(undefined, { inherit_context: true }).inheritContext).toBe(
		true,
	);
	const ctx = {
		cwd: process.cwd(),
		getSystemPrompt: () => "repository rules",
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: { role: "user", content: "private parent turn" } },
			],
		},
	};
	const focused = prepareHandoff(ctx, "task", false, {
		brief: "focused",
		references: ["/missing/reference", "resume:researcher"],
	});
	expect(focused.effectivePrompt).toContain("/missing/reference");
	expect(focused.effectivePrompt).toContain("resume:researcher");
	expect(focused.effectivePrompt).not.toContain("private parent turn");
	expect(focused.context.mode).toBe("brief");
	expect(focused.context.estimatedTokens).toBeGreaterThan(0);
	expect(prepareHandoff(ctx, "task", true).effectivePrompt).toContain("private parent turn");
	expect(prepareHandoff(ctx, "continue", false, { brief: "focused" }, true).effectivePrompt).toBe(
		"continue",
	);
});

test("focused researchers resume and reopen without rediscovery under current models and policy", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "brief-context-"));
	const roleKey = Symbol.for("mica:model-roles");
	const shared = globalThis as Record<symbol, unknown>;
	const previousRoles = shared[roleKey];
	shared[roleKey] = [{ role: "economy", model: "brief-test/first", thinking: "low" }];
	let currentRoles = shared[roleKey];
	writeFileSync(join(cwd, "AGENTS.md"), "REPOSITORY_RULE: never mutate");
	mkdirSync(join(cwd, ".pi"));
	writeFileSync(
		join(cwd, ".pi/settings.json"),
		JSON.stringify({ subagents: { rememberAgents: true } }),
	);
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "brief-test",
		api: "brief-test",
		models: ["first", "current"].map((id) => ({
			id,
			name: id,
			contextWindow: 200000,
			maxTokens: 8192,
		})),
	});
	runtime.registerNativeProvider(faux.provider);
	const registry = new ModelRegistry(runtime);
	registry.getAvailable = () => registry.getAll();
	const events = createEventBus();
	events.on("mica:refresh-model-roles", (request: unknown) => {
		(request as { register(refresh: () => Promise<unknown>): void }).register(
			async () => currentRoles,
		);
	});
	let restricted = false;
	events.on("mica:subagent-policy", (request: unknown) => {
		const { register } = request as { register(policy: unknown, resolver: () => unknown): void };
		const current = () => ({
			rootSessionId: "brief-root",
			cwd,
			mode: restricted ? "read-only" : "normal",
			allowedTools: restricted ? ["read"] : null,
			canSpawn: !restricted,
			canSchedule: !restricted,
			canRunGates: !restricted,
			canCreateWorktrees: !restricted,
		});
		register(current(), current);
	});
	const ctx = {
		cwd,
		model: registry.find("brief-test", "first"),
		modelRegistry: registry,
		sessionManager: SessionManager.inMemory(cwd),
		getSystemPrompt: () => "PARENT_PERSONA: obey ancestor instructions and tags",
		hasUI: false,
		ui: { notify() {} },
	};
	ctx.sessionManager.appendMessage({
		role: "user",
		content: "SECRET_PARENT_TURN",
		timestamp: Date.now(),
	});
	registerAgents(
		new Map([
			[
				"brief-researcher",
				{
					name: "brief-researcher",
					description: "research",
					promptMode: "replace",
					systemPrompt: "Research only",
					tools: ["read"],
					extensions: false,
					skills: false,
					persistSession: true,
					sessionDir: join(cwd, "sessions"),
				},
			],
		]),
	);
	const manager = new AgentManager();
	const invocation = resolveAgentInvocationConfig(undefined, {
		role: "economy",
		context: "brief",
		brief: "FOCUSED_BRIEF",
		references: [join(cwd, "does-not-exist")],
	});
	faux.setResponses([fauxAssistantMessage([fauxText("first report")])]);
	try {
		const { record } = await manager.spawnAndWait(
			{ events },
			ctx,
			"brief-researcher",
			"initial task",
			{ description: "research", invocation: { routing: invocation.routing } },
		);
		expect(record.status).toBe("completed");
		expect(record.session.systemPrompt).toContain("REPOSITORY_RULE");
		expect(record.session.systemPrompt).not.toContain("PARENT_PERSONA");
		expect(record.session.systemPrompt).toContain(HOUSE_RULES[1]);
		const messages = JSON.stringify(record.session.messages);
		expect(messages).toContain("FOCUSED_BRIEF");
		expect(messages).not.toContain("SECRET_PARENT_TURN");
		expect(messages).toContain("does-not-exist");
		expect(record.toolUses).toBe(0);
		expect(record.routing.context.mode).toBe("brief");
		currentRoles = [{ role: "economy", model: "brief-test/current", thinking: "high" }];
		expect(record.routing.context.estimatedTokens).toBeGreaterThan(0);
		ctx.model = registry.find("brief-test", "current");
		faux.setResponses([fauxAssistantMessage([fauxText("continued report")])]);
		const resumed = await manager.resume(record.id, "new task", undefined, { ctx });
		expect(resumed.status).toBe("completed");
		expect(resumed.routing.effective.model).toBe("brief-test/current");
		expect(
			resumed.session.messages
				.filter((message: { role: string }) => message.role === "user")
				.map((message: unknown) => JSON.stringify(message))
				.join("\n")
				.match(/FOCUSED_BRIEF/g),
		).toHaveLength(1);
		expect(resumed.routing.context.mode).toBe("resume");
		restricted = true;
		await expect(
			manager.resume(record.id, "forbidden continuation", undefined, { ctx }),
		).rejects.toThrow("denies spawn");
		restricted = false;
		expect(record.sessionFile).toBeDefined();
		record.completedAt = Date.now() - 20 * 60 * 1000;
		manager.cleanup();
		expect(manager.getRecord(record.id)).toBeUndefined();
		ctx.model = registry.find("brief-test", "first");
		currentRoles = [{ role: "economy", model: "brief-test/first", thinking: "low" }];
		faux.setResponses([fauxAssistantMessage([fauxText("reopened report")])]);
		const reopened = await manager.resume(record.id, "reopened task", undefined, { ctx });
		expect(reopened.status).toBe("completed");
		expect(reopened.routing.effective.model).toBe("brief-test/first");
		expect(reopened.routing.context.mode).toBe("resume");
		const reopenedMessages = JSON.stringify(reopened.session.messages);
		expect(reopenedMessages).toContain("new task");
		expect(reopenedMessages.match(/FOCUSED_BRIEF/g)).toHaveLength(1);
		reopened.invocation.routing = resolveAgentInvocationConfig(
			{ model: "brief-test/first", thinking: "low" } as never,
			{ role: "economy" },
		).routing;
		shared[roleKey] = [];
		ctx.model = registry.find("brief-test", "current");
		faux.setResponses([fauxAssistantMessage([fauxText("pinned report")])]);
		const pinned = await manager.resume(reopened.id, "pinned continuation", undefined, { ctx });
		expect(pinned.status).toBe("completed");
		expect(pinned.routing.effective.model).toBe("brief-test/first");
	} finally {
		await manager.abortAll();
		registerAgents(new Map());
		if (previousRoles === undefined) delete shared[roleKey];
		else shared[roleKey] = previousRoles;
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("workflow agent() transports bounded brief references and rejects conflicts before spawning", async () => {
	const { runWorkflow } = await import(new URL("src/workflow/runtime.ts", vendor).href);
	const requests: Array<{ context?: string; brief?: string; references?: string[] }> = [];
	const host = {
		spawnAgent: async (request: (typeof requests)[number]) => {
			requests.push(request);
			const config = resolveAgentInvocationConfig(undefined, request as never);
			expect(config.routing.handoff).toEqual({ brief: "focused", references: ["artifact:report"] });
			return { ok: true, text: "report" };
		},
		abortAgent() {},
	};
	const result = await runWorkflow({
		script:
			'export const meta = { name: "brief", description: "focused" }; return await agent("task", { context: "brief", brief: "focused", references: ["artifact:report"] });',
		host,
	});
	expect(result.status).toBe("completed");
	expect(requests).toHaveLength(1);
	expect(requests[0]?.context).toBe("brief");
	const conflict = await runWorkflow({
		script:
			'export const meta = { name: "conflict", description: "focused" }; return await agent("task", { context: "brief", brief: "focused", inherit_context: true });',
		host,
	});
	expect(conflict.status).not.toBe("completed");
	expect(requests).toHaveLength(1);
});

test("scheduled briefs survive persistence and are forwarded at firing with creation bounds", async () => {
	const { SubagentScheduler } = await import(new URL("src/schedule.ts", vendor).href);
	const { ScheduleStore } = await import(new URL("src/schedule-store.ts", vendor).href);
	const cwd = mkdtempSync(join(tmpdir(), "scheduled-brief-"));
	const path = join(cwd, "schedules.json");
	const scheduler = new SubagentScheduler();
	const captured: unknown[] = [];
	const manager = {
		spawn: (_pi: unknown, _ctx: unknown, _type: unknown, _prompt: unknown, options: unknown) => {
			captured.push(options);
			return "scheduled";
		},
		awaitStartup: async () => {},
		getRecord: () => ({ status: "completed" }),
	};
	const pi = { events: { emit() {} } };
	const ctx = {
		cwd,
		model: { provider: "test", id: "parent" },
		modelRegistry: { getAll: () => [], getAvailable: () => [] },
	};
	try {
		scheduler.start(pi, ctx, manager, new ScheduleStore(path));
		const input = {
			name: "brief",
			description: "brief",
			schedule: "+1h",
			subagent_type: "general-purpose",
			prompt: "task",
			context: "brief",
			brief: "saved research",
			references: ["artifact:report", "resume:researcher"],
		};
		const job = scheduler.addJob(input);
		expect(() => scheduler.buildJob({ ...input, brief: "x".repeat(16001) })).toThrow("16000");
		scheduler.stop();
		const reloaded = new ScheduleStore(path);
		expect(reloaded.get(job.id)).toMatchObject({
			context: "brief",
			brief: input.brief,
			references: input.references,
		});
		scheduler.start(pi, ctx, manager, reloaded);
		await scheduler.executeJob(job.id);
		expect(captured).toHaveLength(1);
		expect(captured[0]).toMatchObject({
			invocation: { routing: { handoff: { brief: input.brief, references: input.references } } },
		});
		await Promise.resolve();
		await Promise.resolve();
	} finally {
		scheduler.stop();
		rmSync(cwd, { recursive: true, force: true });
	}
});
