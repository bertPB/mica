import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import type { RuntimePolicy } from "./runtime-policy.ts";

const vendorRoot = dirname(
	fileURLToPath(import.meta.resolve("@tintinweb/pi-subagents/package.json")),
);
const { installExtensionToolScope } = await import(
	pathToFileURL(join(vendorRoot, "src/agent-runner.ts")).href
);
const { authorize, bindPolicy, currentPolicy, intersect, registerScope, forgetRoot } = await import(
	pathToFileURL(join(vendorRoot, "src/runtime-policy.ts")).href
);
const { createWorktree } = await import(pathToFileURL(join(vendorRoot, "src/worktree.ts")).href);

const policy: RuntimePolicy = {
	rootSessionId: "root",
	mode: "read-only",
	cwd: "/tmp",
	allowedTools: ["read", "grep", "StructuredOutput"],
	canSpawn: false,
	canSchedule: false,
	canRunGates: false,
	canCreateWorktrees: false,
};

test("the Pi execution seam gates reactivated and late tools without changing normal execution", async () => {
	const agent = {} as {
		beforeToolCall(call: {
			toolCall: { name: string; id: string };
			args: unknown;
		}): Promise<unknown>;
	};
	let readOnly = true;
	const session = Object.assign(Object.create(AgentSession.prototype), {
		agent,
		_toolGate: ({ toolName }: { toolName: string }) =>
			authorize(readOnly ? policy : undefined, "tool", "/tmp", toolName),
		_extensionRunner: { hasHandlers: () => false },
	}) as { _installAgentToolHooks(): void };
	session._installAgentToolHooks();
	for (const name of ["bash", "write", "late-tool"])
		await expect(
			agent.beforeToolCall({ toolCall: { name, id: "call" }, args: {} }),
		).rejects.toThrow("Execution policy denies");
	await expect(
		agent.beforeToolCall({ toolCall: { name: "read", id: "call" }, args: {} }),
	).resolves.toBeUndefined();
	readOnly = false;
	await expect(
		agent.beforeToolCall({ toolCall: { name: "bash", id: "call" }, args: {} }),
	).resolves.toBeUndefined();
});

test("vendor active scope and reload-like late registration cannot widen inherited tools", async () => {
	let active = ["bash", "write", "read", "StructuredOutput"];
	let handler: (event: { type: string }) => void = () => {};
	const session = {
		agent: {},
		getAllTools: () => active.map((name) => ({ name })),
		getActiveToolNames: () => active,
		setActiveToolsByName: (names: string[]) => {
			active = names;
		},
		subscribe: (value: typeof handler) => {
			handler = value;
		},
	};
	installExtensionToolScope(session, {
		loader: { getExtensions: () => ({ extensions: [] }) },
		toolNames: ["bash", "write", "read"],
		disallowedSet: undefined,
		extNames: new Set(),
		narrowing: new Map(),
		readmitToolNames: new Set(["StructuredOutput"]),
		getPolicy: () => policy,
	});
	expect(active).toEqual(["read", "StructuredOutput"]);
	active.push("write");
	handler({ type: "turn_end" });
	expect(active).toEqual(["read", "StructuredOutput"]);
});

test("policy channel works without loading child extensions and nested intersection cannot widen", () => {
	const pi = {
		events: {
			emit: (_name: string, request: { register(policy: RuntimePolicy): void }) =>
				request.register(policy),
		},
	};
	expect(currentPolicy(pi)).toEqual(policy);
	const child = intersect(policy, {
		...policy,
		allowedTools: null,
		mode: "normal",
		canSpawn: true,
	});
	expect(child?.allowedTools).toEqual(policy.allowedTools);
	expect(() => authorize(child, "spawn", "/tmp")).toThrow();
	for (const kind of ["schedule", "gate", "worktree"] as const)
		expect(() => authorize(policy, kind, "/tmp")).toThrow();
	expect(currentPolicy({ events: { emit() {} } })).toBeUndefined();
});

test("worktree denial occurs before any git execution", async () => {
	let calls = 0;
	const pi = {
		events: {
			emit: (_name: string, request: { register(policy: RuntimePolicy): void }) =>
				request.register(policy),
		},
		exec: () => {
			calls++;
		},
	};
	await expect(createWorktree(pi, "/tmp", "child")).rejects.toThrow("denies worktree");
	expect(calls).toBe(0);
});

test("workflow gates and scheduled fire are denied against the current policy", async () => {
	const { createWorkflowHost } = await import(
		pathToFileURL(join(vendorRoot, "src/workflow/host.ts")).href
	);
	const { SubagentScheduler } = await import(
		pathToFileURL(join(vendorRoot, "src/schedule.ts")).href
	);
	let executions = 0;
	let current: RuntimePolicy = { ...policy, mode: "normal", canSchedule: true };
	const pi = {
		events: {
			emit: (_name: string, request: { register?(policy: RuntimePolicy): void }) =>
				request.register?.(current),
		},
		exec: () => {
			executions++;
		},
	};
	current = { ...policy };
	const host = createWorkflowHost({ pi, ctx: { cwd: "/tmp" }, manager: {} });
	await expect(host.runGate("touch forbidden", {})).rejects.toThrow("denies gate");
	let lastStatus = "";
	const store = {
		list: () => [],
		get: () => ({ enabled: true }),
		update: (_id: string, update: { lastStatus: string }) => {
			lastStatus = update.lastStatus;
		},
	};
	const scheduler = new SubagentScheduler();
	scheduler.start(
		pi,
		{ cwd: "/tmp" },
		{
			spawn: () => {
				executions++;
			},
		},
		store,
	);
	scheduler.executeJob("job");
	expect(lastStatus).toBe("error");
	expect(executions).toBe(0);
	scheduler.stop();
});

test("mandatory child policy beats optional responders and fails closed when its root is lost", () => {
	const events = {
		emit() {
			throw new Error("optional extension must not resolve policy");
		},
	};
	let inherited: RuntimePolicy | undefined = policy;
	bindPolicy(events, () => inherited);
	expect(currentPolicy({ events })).toEqual(policy);
	inherited = undefined;
	expect(() => currentPolicy({ events })).toThrow("Hosted child has no execution policy");
});

test("worktree gate scope is registered explicitly and preflight precedes spawning", async () => {
	const normal = {
		...policy,
		rootSessionId: "worktree-scope",
		cwd: "/project",
		mode: "normal",
		allowedTools: null,
		canRunGates: true,
	};
	expect(() => authorize(normal, "gate", "/tmp/registered-worktree")).toThrow("outside");
	registerScope(normal, "/tmp/registered-worktree");
	expect(() => authorize(normal, "gate", "/tmp/registered-worktree")).not.toThrow();
	expect(() => authorize(normal, "gate", "/tmp/unregistered-worktree")).toThrow("outside");
	forgetRoot(normal.rootSessionId);
	const { createWorkflowHost } = await import(
		pathToFileURL(join(vendorRoot, "src/workflow/host.ts")).href
	);
	let launches = 0;
	const host = createWorkflowHost({
		pi: {
			events: {
				emit(_name: string, request: { register(p: RuntimePolicy): void }) {
					request.register({ ...policy, canSpawn: true });
				},
			},
		},
		ctx: { cwd: "/tmp" },
		manager: {
			spawn() {
				launches++;
			},
		},
	});
	await expect(host.spawnAgent({ agentType: "general-purpose", gate: "false" })).rejects.toThrow(
		"denies gate",
	);
	expect(launches).toBe(0);
});

test("restricted child artifacts remain subject to inherited allowlists and declared denials", async () => {
	const { effectiveChildPolicy } = await import(
		pathToFileURL(join(vendorRoot, "src/runtime-policy.ts")).href
	);
	const { registerAgents } = await import(
		pathToFileURL(join(vendorRoot, "src/agent-types.ts")).href
	);
	registerAgents(new Map());
	const normalChild = effectiveChildPolicy(
		{ ...policy, mode: "normal", allowedTools: null },
		"Explore",
		"/tmp",
	);
	expect(normalChild.allowedTools).toContain("artifact");
	expect(() => authorize(normalChild, "tool", "/tmp", "write")).toThrow();
	const root = { ...policy, allowedTools: ["read", "artifact"], canSpawn: true };
	const child = effectiveChildPolicy(root, "Explore", "/tmp");
	expect(child.allowedTools).toContain("artifact");
	expect(() => authorize(child, "tool", "/tmp", "artifact")).not.toThrow();
	expect(() => authorize(child, "tool", "/tmp", "write")).toThrow();
	const restricted = effectiveChildPolicy(policy, "Explore", "/tmp");
	expect(() => authorize(restricted, "tool", "/tmp", "artifact")).toThrow();
	const denied = effectiveChildPolicy({ ...root, deniedTools: ["artifact"] }, "Explore", "/tmp");
	expect(() => authorize(denied, "tool", "/tmp", "artifact")).toThrow();
});
