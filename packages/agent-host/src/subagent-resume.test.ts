import { expect, spyOn, test } from "bun:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

const path = "@tintinweb/pi-subagents/src/nested-tools.ts";
const { createNestedSubagentTools } = (await import(path)) as {
	createNestedSubagentTools: (context: unknown) => ToolDefinition[];
};

test("nested Agent resumes by ID without a type and refuses a type change", async () => {
	const record = {
		parentAgentId: "parent",
		status: "completed",
		type: "Explore",
		result: "resumed",
	};
	let resumed = 0;
	const agent = createNestedSubagentTools({
		configCwd: process.cwd(),
		allowedSubagents: "all",
		parentAgentId: "parent",
		manager: {
			getRecord: () => record,
			resume: () => {
				resumed++;
				return record;
			},
		},
	}).find((tool) => tool.name === "Agent");
	if (!agent) throw new Error("Agent tool unavailable");
	const schema = agent.parameters as { required?: string[] };
	expect(schema.required).not.toContain("subagent_type");
	const call = (params: Record<string, string>) =>
		agent.execute(
			"id",
			{ prompt: "continue", description: "Continue task", ...params },
			undefined,
			undefined,
			{ getSystemPrompt: () => "" } as never,
		);
	expect((await call({ resume: "child" })).content).toEqual([{ type: "text", text: "resumed" }]);
	expect((await call({ resume: "child", subagent_type: "task" })).content).toEqual([
		{ type: "text", text: 'Cannot change the stored agent type "Explore" on resume.' },
	]);
	expect((await call({})).content).toEqual([
		{ type: "text", text: "subagent_type is required to spawn a new agent." },
	]);
	expect(resumed).toBe(1);
});

test("top-level Agent resolves the stored type before validating a resume", async () => {
	const modulePath = "@tintinweb/pi-subagents/src/index.ts";
	const { default: activate } = await import(modulePath);
	const managerPath = "@tintinweb/pi-subagents/src/agent-manager.ts";
	const { AgentManager } = await import(managerPath);
	const record = spyOn(AgentManager.prototype, "getRecord").mockReturnValue({
		type: "retired-agent-type",
	});
	const key = Symbol.for("pi-subagents:manager");
	const globals = globalThis as Record<symbol, unknown>;
	const previous = globals[key];
	const tools = new Map<string, ToolDefinition>();
	const noop = () => undefined;
	try {
		activate(
			new Proxy(
				{
					events: { on: () => noop, emit: noop },
					registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
				},
				{ get: (target, property) => Reflect.get(target, property) ?? noop },
			),
		);
		const agent = tools.get("Agent");
		if (!agent) throw new Error("Agent tool unavailable");
		expect((agent.parameters as { required?: string[] }).required).not.toContain("subagent_type");
		const call = async (params: Record<string, string>) =>
			(
				await agent.execute(
					"id",
					{ prompt: "continue", description: "Continue task", ...params },
					undefined,
					undefined,
					{ cwd: process.cwd(), ui: {}, getSystemPrompt: () => "" } as never,
				)
			).content;
		expect(await call({ resume: "child" })).toEqual([
			{ type: "text", text: 'Agent "child" has no active session to resume.' },
		]);
		expect(await call({ resume: "child", subagent_type: "task" })).toEqual([
			{
				type: "text",
				text: 'Cannot resume agent "child" as "task"; its type is "retired-agent-type".',
			},
		]);
		expect(await call({})).toEqual([
			{ type: "text", text: "subagent_type is required to spawn a new agent." },
		]);
	} finally {
		record.mockRestore();
		if (previous === undefined) delete globals[key];
		else globals[key] = previous;
	}
});

test("inline resume starts and settles through the lifecycle without a completion nudge", async () => {
	const path = "@tintinweb/pi-subagents/src/agent-manager.ts";
	const { AgentManager } = await import(path);
	const phases: unknown[] = [];
	const manager = new AgentManager(
		(record: Record<string, unknown>) => phases.push([record.status, record.resultConsumed]),
		undefined,
		(record: Record<string, unknown>) =>
			phases.push([record.status, record.isBackground, record.attemptBrief, record.attemptSteers]),
	);
	const record = {
		id: "child",
		status: "completed",
		attempt: 0,
		attemptSteers: ["old steer"],
		session: {
			messages: [],
			sessionManager: { getCwd: () => process.cwd() },
			subscribe: () => () => {},
			prompt: async (prompt: string) => {
				phases.push(prompt);
			},
		},
	};
	manager.agents.set(record.id, record);
	await manager.resume(record.id, "new assignment");
	expect(phases).toEqual([
		["running", false, "new assignment", undefined],
		"new assignment",
		["completed", true],
	]);
});
