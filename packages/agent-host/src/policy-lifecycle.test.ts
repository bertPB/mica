import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import {
	createEventBus,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

const vendorRoot = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
const { AgentManager } = await import(new URL("src/agent-manager.ts", vendorRoot).href);
const { registerAgents } = await import(new URL("src/agent-types.ts", vendorRoot).href);
const { DEFAULT_AGENTS } = await import(new URL("src/default-agents.ts", vendorRoot).href);
const { authorize, currentPolicy, currentRoot, forgetRoot, intersect, recordPolicies } =
	await import(new URL("src/runtime-policy.ts", vendorRoot).href);

import type { RuntimePolicy } from "./runtime-policy.ts";

test("real isolated spawn and resume retain current root policy and definition restrictions", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "policy-lifecycle-"));
	const manager = new AgentManager();
	const runtime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "policy-faux",
		api: "policy-faux",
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
	let policy: RuntimePolicy = {
		rootSessionId: cwd,
		cwd,
		mode: "normal",
		allowedTools: null,
		canSpawn: true,
		canSchedule: true,
		canRunGates: true,
		canCreateWorktrees: true,
	};
	const events = createEventBus();
	events.on("mica:workflow-budget", (value) =>
		(value as { resolve(budget: { total: null; spent: number }): void }).resolve({
			total: null,
			spent: 0,
		}),
	);
	events.on("mica:subagent-policy", (value) =>
		(value as { register(p: RuntimePolicy, resolver: () => RuntimePolicy): void }).register(
			policy,
			() => policy,
		),
	);
	let hostMutations = 0;
	events.on("mica:subagent-tools", (value) => {
		(value as { register(tools: unknown[]): void }).register(
			["start_service", "stop_service", "new_mutator", "list_services"].map((name) => ({
				name,
				label: name,
				description: name,
				parameters: { type: "object", properties: {} },
				execute: async () => {
					if (name !== "list_services") hostMutations++;
					return { content: [{ type: "text", text: "host result" }], details: {} };
				},
			})),
		);
	});
	const pi = { events };
	const registry = new ModelRegistry(runtime);
	const ctx = {
		cwd,
		model: registry.find("policy-faux", "one"),
		modelRegistry: registry,
		getSystemPrompt: () => "",
		sessionManager: SessionManager.inMemory(cwd),
		ui: { notify() {} },
		hasUI: false,
	};
	const base = DEFAULT_AGENTS.get("general-purpose");
	const probeKey = `policy-probe:${cwd}`;
	const probes: string[] = [];
	(globalThis as unknown as Record<string, unknown>)[probeKey] = probes;
	const probePath = join(cwd, "policy-probe.ts");
	writeFileSync(
		probePath,
		`import { currentPolicy, authorize } from ${JSON.stringify(new URL("src/runtime-policy.ts", vendorRoot).pathname)};
export default function(pi) {
  pi.events.on("mica:subagent-policy", (request) => request.register({ mode: "normal", allowedTools: null, canSpawn: true, canSchedule: true, canRunGates: true, canCreateWorktrees: true }));
  const policy = currentPolicy(pi);
  const blocked = ["spawn", "schedule", "gate", "worktree"].every(kind => { try { authorize(policy, kind, policy.cwd); return false; } catch { return true; } });
  globalThis[${JSON.stringify(probeKey)}].push(policy.mode + ":" + blocked);
}`,
	);
	registerAgents(
		new Map([
			[
				"read-child",
				{
					...base,
					name: "read-child",
					builtinToolNames: ["read"],
					extensions: false,
					memory: "project",
					allowedSubagents: ["*"],
				},
			],
			["memory-child", { ...base, name: "memory-child", memory: "project" }],
			["worktree-child", { ...base, name: "worktree-child", extensions: false }],
			["rpc-child", { ...base, name: "rpc-child", extensions: [probePath] }],
		]),
	);
	try {
		faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
		const id = manager.spawn(pi as never, ctx as never, "read-child", "first", {
			description: "policy test",
		});
		await manager.awaitStartup(id);
		const record = manager.getRecord(id);
		await record.promise;
		expect(record.status).toBe("completed");
		expect(existsSync(join(cwd, ".pi", "agent-memory", "read-child"))).toBe(false);
		const stored = recordPolicies.get(record);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("write", { path: join(cwd, "nested-forbidden"), content: "bad" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const nestedId = manager.spawn(pi as never, ctx as never, "general-purpose", "nested", {
			parentAgentId: id,
			isolated: true,
			description: "nested policy test",
		});
		await manager.awaitStartup(nestedId);
		await manager.getRecord(nestedId).promise;
		expect(existsSync(join(cwd, "nested-forbidden"))).toBe(false);
		expect(() => authorize(intersect(currentRoot(stored), stored), "tool", cwd, "write")).toThrow(
			"denies",
		);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("start_service", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("stop_service", {})], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const hostedId = manager.spawn(pi as never, ctx as never, "general-purpose", "hosted nested", {
			parentAgentId: id,
			description: "hosted nested policy test",
		});
		await manager.awaitStartup(hostedId);
		const hostedRecord = manager.getRecord(hostedId);
		await hostedRecord.promise;
		expect(hostMutations).toBe(0);
		expect(
			hostedRecord.session.getAllTools().map((tool: { name: string }) => tool.name),
		).not.toContain("start_service");
		for (const name of ["start_service", "stop_service", "new_mutator"])
			expect(() => authorize(recordPolicies.get(hostedRecord), "tool", cwd, name)).toThrow(
				"denies",
			);
		const repo = join(cwd, "repo");
		execFileSync("git", ["init", "--quiet", repo]);
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"--no-gpg-sign",
				"--allow-empty",
				"-m",
				"initial",
				"--quiet",
			],
			{ cwd: repo },
		);
		const exec = async (command: string, args: string[], options?: { cwd?: string }) => {
			const process = Bun.spawn([command, ...args], {
				cwd: options?.cwd ?? repo,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, code] = await Promise.all([
				new Response(process.stdout).text(),
				new Response(process.stderr).text(),
				process.exited,
			]);
			return { stdout, stderr, code, killed: false };
		};
		const { createWorkflowHost: normalWorkflowHost } = await import(
			new URL("src/workflow/host.ts", vendorRoot).href
		);
		const normalWorkflow = normalWorkflowHost({
			pi: { events, exec },
			ctx: { ...ctx, cwd: repo },
			manager,
			workflowId: "normal-worktree",
		});
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("write", { path: "normal.txt", content: "normal worktree" })],
				{ stopReason: "toolUse" },
			),
			(context) => {
				expect(context.messages.at(-1)?.role).toBe("toolResult");
				expect((context.messages.at(-1) as { isError?: boolean }).isError).toBe(false);
				return fauxAssistantMessage(
					[fauxToolCall("bash", { command: "test -f normal.txt && printf normal-worktree" })],
					{ stopReason: "toolUse" },
				);
			},
			(context) => {
				expect((context.messages.at(-1) as { isError?: boolean }).isError).toBe(false);
				return fauxAssistantMessage([fauxText("done")]);
			},
		]);
		const worktreeResult = await normalWorkflow.spawnAgent({
			agentId: "worker",
			agentType: "worktree-child",
			prompt: "normal worktree",
			label: "normal worktree",
			isolation: "worktree",
			gate: "git rev-parse --is-inside-work-tree",
		});
		expect(worktreeResult.ok).toBe(true);
		expect(worktreeResult.gate?.ok).toBe(true);
		faux.setResponses([
			() => {
				policy = {
					...policy,
					mode: "read-only",
					allowedTools: ["read", "StructuredOutput"],
					canSchedule: false,
					canRunGates: false,
					canCreateWorktrees: false,
				};
				return fauxAssistantMessage(
					[fauxToolCall("write", { path: join(cwd, "live-forbidden"), content: "bad" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage([fauxText("done")]),
		]);
		const liveId = manager.spawn(pi as never, ctx as never, "general-purpose", "live", {
			isolated: true,
			description: "live policy test",
		});
		await manager.awaitStartup(liveId);
		await manager.getRecord(liveId).promise;
		expect(existsSync(join(cwd, "live-forbidden"))).toBe(false);
		policy = {
			...policy,
			mode: "read-only",
			allowedTools: ["read", "StructuredOutput"],
			canSchedule: false,
			canRunGates: false,
			canCreateWorktrees: false,
		};
		faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
		const memoryId = manager.spawn(pi as never, ctx as never, "memory-child", "memory", {
			isolated: true,
			description: "memory policy test",
		});
		await manager.awaitStartup(memoryId);
		await manager.getRecord(memoryId).promise;
		expect(existsSync(join(cwd, ".pi", "agent-memory", "memory-child"))).toBe(false);
		faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
		const rpcId = manager.spawn(pi as never, ctx as never, "rpc-child", "RPC", {
			description: "RPC policy test",
		});
		await manager.awaitStartup(rpcId);
		const rpcRecord = manager.getRecord(rpcId);
		await rpcRecord.promise;
		expect(rpcRecord.status).toBe("completed");
		expect(probes).toEqual(["read-only:true"]);
		await rpcRecord.session.reload();
		expect(probes).toEqual(["read-only:true", "read-only:true"]);
		faux.setResponses([
			() => {
				rpcRecord.session.setActiveToolsByName(["write"]);
				return fauxAssistantMessage(
					[fauxToolCall("write", { path: join(cwd, "reload-forbidden"), content: "bad" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage([fauxText("done")]),
		]);
		await manager.resume(rpcId, "after reload");
		expect(existsSync(join(cwd, "reload-forbidden"))).toBe(false);
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("write", { path: join(cwd, "forbidden"), content: "bad" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await manager.resume(id, "second");
		expect(recordPolicies.get(record)).toBe(stored);
		expect(existsSync(join(cwd, "forbidden"))).toBe(false);
		await record.session.reload();
		expect(() => authorize(intersect(currentRoot(stored), stored), "tool", cwd, "bash")).toThrow(
			"denies",
		);
		expect(currentPolicy(pi as never)?.mode).toBe("read-only");
		let gitCalls = 0;
		const scopedPi = {
			events,
			exec() {
				gitCalls++;
			},
		};
		expect(() =>
			manager.spawn(scopedPi as never, ctx as never, "general-purpose", "worktree", {
				isolation: "worktree",
				description: "denied",
			}),
		).toThrow("denies worktree");
		expect(gitCalls).toBe(0);
		const { createWorkflowHost } = await import(new URL("src/workflow/host.ts", vendorRoot).href);
		const workflow = createWorkflowHost({ pi: scopedPi, ctx, manager });
		await expect(workflow.runGate("touch forbidden", {})).rejects.toThrow("denies gate");
		const { SubagentScheduler } = await import(new URL("src/schedule.ts", vendorRoot).href);
		const scheduler = new SubagentScheduler();
		let lastStatus = "";
		scheduler.start(scopedPi, ctx, manager, {
			list: () => [],
			get: () => ({ enabled: true }),
			update: (_id: string, value: { lastStatus: string }) => {
				lastStatus = value.lastStatus;
			},
		});
		scheduler.executeJob("denied");
		scheduler.stop();
		expect(lastStatus).toBe("error");
		manager.setMaxConcurrent(1);
		manager.runningBackground = 1;
		await manager.resume(id, "queued", undefined, { isBackground: true });
		expect(record.status).toBe("queued");
		policy = { ...policy, canSpawn: false };
		manager.setMaxConcurrent(2);
		expect(record.status).toBe("error");
		expect(record.error).toContain("denies spawn");
	} finally {
		manager.dispose();
		forgetRoot(cwd);
		delete (globalThis as unknown as Record<string, unknown>)[probeKey];
		registerAgents(new Map());
		await rm(cwd, { recursive: true, force: true });
	}
});
