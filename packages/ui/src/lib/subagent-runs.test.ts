import { describe, expect, test } from "bun:test";
import type { AgentRun, ChatMessage, ContentPart, WorkflowRun } from "@mica/protocol";
import { aggregateRequestUsage } from "@mica/protocol";
import { type SubagentRun, subagentRuns } from "./subagent-runs.ts";
import type { ToolActivity } from "./timeline.ts";

function assistant(index: number, content: ContentPart[]): ChatMessage {
	return {
		id: `msg:${index}`,
		index,
		timestamp: index * 1_000,
		role: "assistant",
		content,
	};
}

function agentCall(id: string, args: Record<string, unknown>): ContentPart {
	return { type: "toolCall", id, name: "Agent", arguments: args };
}

function result(
	index: number,
	toolCallId: string,
	text: string,
	details?: unknown,
	isError = false,
): ChatMessage {
	return {
		id: `msg:${index}`,
		index,
		timestamp: index * 1_000,
		role: "toolResult",
		toolCallId,
		toolName: "Agent",
		isError,
		content: [{ type: "text", text }],
		...(details !== undefined ? { details } : {}),
	};
}

function custom(index: number, customType: string, details: unknown): ChatMessage {
	return {
		id: `msg:${index}`,
		index,
		timestamp: index * 1_000,
		role: "custom",
		customType,
		content: [],
		details,
	};
}

function activity(toolCallId: string, overrides: Partial<ToolActivity> = {}): ToolActivity {
	return {
		toolCallId,
		toolName: "Agent",
		arguments: {},
		status: "ok",
		...overrides,
	};
}

function one(runs: SubagentRun[]): SubagentRun {
	expect(runs).toHaveLength(1);
	return runs[0] as SubagentRun;
}

describe("subagentRuns", () => {
	test("joins a foreground spawn, progress update, and result", () => {
		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-fg", {
					prompt: "Inspect the parser.",
					description: "Review parser",
					subagent_type: "general-purpose",
					name: "parser-review",
				}),
			]),
			result(3, "call-fg", "Agent completed in 2.3s.\n\n**Parser is sound.**", {
				status: "completed",
				agentId: "agent-fg",
				description: "Review parser",
				subagentType: "general-purpose",
				modelName: "faux/faux-1",
				tags: ["foreground", "high"],
				toolUses: 4,
				turnCount: 2,
				maxTurns: 5,
				tokens: "3.8k token",
				cost: 0.0123,
				durationMs: 2_300,
			}),
		];
		const tools = {
			"call-fg": activity("call-fg", {
				partialResult: {
					content: [{ type: "text", text: "Reading parser files" }],
					details: {
						status: "running",
						agentId: "agent-fg",
						activity: "Reading parser files",
						toolUses: 2,
						turnCount: 1,
					},
				},
			}),
		};

		const run = one(subagentRuns({ messages, tools }));
		expect(run).toMatchObject({
			id: "agent-fg",
			toolCallId: "call-fg",
			state: "completed",
			background: false,
			displayName: "parser-review",
			description: "Review parser",
			prompt: "Inspect the parser.",
			startedAt: 1_000,
			type: "general-purpose",
			modelName: "faux/faux-1",
			tags: ["foreground", "high"],
			toolUses: 4,
			turnCount: 2,
			maxTurns: 5,
			tokens: "3.8k token",
			cost: 0.0123,
			durationMs: 2_300,
			result: "**Parser is sound.**",
		});
	});

	/*
	 * The record the extension writes for itself never arrives here. It is a plain
	 * `custom` entry, which base Pi keeps on disk as extension state rather than
	 * sending it as a message, so the notice is the whole delivery. Measured over a
	 * real socket in the server's delegation test.
	 */
	test("keeps a background spawn in background until its notice arrives", () => {
		const spawn = assistant(1, [
			agentCall("call-bg", {
				prompt: "Index the project.",
				description: "Index project",
				subagent_type: "scout",
				run_in_background: true,
			}),
		]);
		const backgroundResult = result(
			2,
			"call-bg",
			"Agent started in background.\nAgent ID: agent-bg",
			{ status: "background", agentId: "agent-bg", durationMs: 0 },
		);
		const tools = {
			"call-bg": activity("call-bg", {
				details: { status: "background", agentId: "agent-bg", durationMs: 0 },
			}),
		};

		const beforeNotice = one(subagentRuns({ messages: [spawn, backgroundResult], tools }));
		expect(beforeNotice).toMatchObject({
			id: "agent-bg",
			state: "background",
			background: true,
			// The spawning turn, which is the only start a backgrounded helper has.
			startedAt: 1_000,
		});
		expect(beforeNotice.durationMs).toBeUndefined();
		expect(beforeNotice.toolUses).toBeUndefined();
		expect(beforeNotice.tokens).toBeUndefined();
		expect(beforeNotice.completedAt).toBeUndefined();

		const messages = [
			spawn,
			backgroundResult,
			custom(9, "subagent-notification", {
				id: "agent-bg",
				resultPreview: "Indexed 42 files.",
				status: "completed",
				toolUses: 7,
				turnCount: 3,
				totalTokens: 12_345,
				totalCost: 0.0789,
				durationMs: 6_500,
				outputFile: "/tmp/pi-subagents/agent-bg.output",
			}),
		];

		const run = one(subagentRuns({ messages, tools }));
		expect(run).toMatchObject({
			id: "agent-bg",
			toolCallId: "call-bg",
			state: "completed",
			background: true,
			toolUses: 7,
			turnCount: 3,
			totalTokens: 12_345,
			cost: 0.0789,
			durationMs: 6_500,
			startedAt: 1_000,
			// When it reported, because the notice never says when it stopped.
			completedAt: 9_000,
			outputFile: "/tmp/pi-subagents/agent-bg.output",
			result: "Indexed 42 files.",
		});
	});

	test("keeps two Agent calls in one turn separate", () => {
		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-one", {
					prompt: "Check one.",
					description: "First helper",
					subagent_type: "scout",
				}),
				agentCall("call-two", {
					prompt: "Check two.",
					description: "Second helper",
					subagent_type: "reviewer",
				}),
			]),
			result(2, "call-one", "one", { status: "completed", agentId: "agent-one" }),
			result(3, "call-two", "two", { status: "completed", agentId: "agent-two" }),
		];
		const tools = {
			"call-one": activity("call-one"),
			"call-two": activity("call-two"),
		};

		const runs = subagentRuns({ messages, tools });
		expect(runs).toHaveLength(2);
		expect(runs.map((run) => [run.id, run.toolCallId, run.description, run.result])).toEqual([
			["agent-one", "call-one", "First helper", "one"],
			["agent-two", "call-two", "Second helper", "two"],
		]);
	});

	/*
	 * The shape the extension really sends for a group: one notice, the first helper
	 * at the top level and the rest under `others`. It groups any background helpers
	 * that settle within 100 ms of each other, which is the ordinary result of one
	 * turn fanning out, so reading only the top level left most of a fleet showing
	 * as still working for the rest of the session.
	 */
	test("settles every helper a grouped notice reports", () => {
		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-one", {
					prompt: "Check one.",
					description: "First helper",
					subagent_type: "scout",
					run_in_background: true,
				}),
				agentCall("call-two", {
					prompt: "Check two.",
					description: "Second helper",
					subagent_type: "scout",
					run_in_background: true,
				}),
			]),
			result(2, "call-one", "Agent started in background.\nAgent ID: agent-one", {
				status: "background",
				agentId: "agent-one",
			}),
			result(3, "call-two", "Agent started in background.\nAgent ID: agent-two", {
				status: "background",
				agentId: "agent-two",
			}),
			custom(9, "subagent-notification", {
				id: "agent-one",
				status: "completed",
				toolUses: 3,
				durationMs: 1_500,
				resultPreview: "one is sound",
				others: [
					{
						id: "agent-two",
						status: "completed",
						toolUses: 8,
						durationMs: 2_500,
						resultPreview: "two needs work",
						outputFile: "/tmp/pi-subagents/agent-two.output",
					},
				],
			}),
		];
		const tools = {
			"call-one": activity("call-one"),
			"call-two": activity("call-two"),
		};

		const runs = subagentRuns({ messages, tools });
		expect(runs).toHaveLength(2);
		expect(runs.map((run) => [run.id, run.state, run.toolUses, run.durationMs])).toEqual([
			["agent-one", "completed", 3, 1_500],
			["agent-two", "completed", 8, 2_500],
		]);
		// The grouped entry carries its own transcript, so it stays openable.
		expect(runs[1]?.outputFile).toBe("/tmp/pi-subagents/agent-two.output");
		expect(runs[1]?.result).toBe("two needs work");
		expect(runs.every((run) => run.background)).toBe(true);
	});

	/*
	 * The fan-out a person actually ran: three backgrounded helpers, then the model
	 * fetched each result itself. Collecting a result suppresses the notice, by design
	 * in the extension, so this call is the only thing that says the helper finished.
	 * Without it all three sat at "background" for the rest of the conversation.
	 */
	test("settles a helper whose result the model collected", () => {
		const collected = (index: number, agentId: string, status: string, answer: string) => ({
			id: `msg:${index}`,
			index,
			timestamp: index * 1_000,
			role: "toolResult" as const,
			toolCallId: `call-get-${agentId}`,
			toolName: "get_subagent_result",
			isError: false,
			content: [
				{
					type: "text" as const,
					text: `Agent: ${agentId}\nType: Agent | Status: ${status} | Tool uses: 2 | 7.3k token | Duration: 6s\nDescription: random math\n\n${answer}`,
				},
			],
		});

		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-a", {
					prompt: "alpha",
					description: "random math alpha",
					subagent_type: "general-purpose",
					run_in_background: true,
				}),
			]),
			result(2, "call-a", "Agent started in background.\nAgent ID: agent-a", {
				status: "background",
				agentId: "agent-a",
			}),
			assistant(3, [
				{
					type: "toolCall",
					id: "call-get-agent-a",
					name: "get_subagent_result",
					arguments: { agent_id: "agent-a" },
				},
			]),
			collected(4, "agent-a", "completed", "alpha: 12 + 47 = 59"),
		];
		const tools = {
			"call-a": activity("call-a", {
				details: { status: "background", agentId: "agent-a" },
			}),
		};

		const run = one(subagentRuns({ messages, tools }));
		expect(run).toMatchObject({
			id: "agent-a",
			state: "completed",
			// It did run in the background, which is worth keeping once it has settled.
			background: true,
			result: "alpha: 12 + 47 = 59",
			completedAt: 4_000,
		});
	});

	test("a helper still running when its result is asked for stays running", () => {
		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-a", {
					prompt: "alpha",
					description: "slow one",
					subagent_type: "general-purpose",
					run_in_background: true,
				}),
			]),
			result(2, "call-a", "Agent started in background.\nAgent ID: agent-a", {
				status: "background",
				agentId: "agent-a",
			}),
			assistant(3, [
				{
					type: "toolCall",
					id: "call-get",
					name: "get_subagent_result",
					arguments: { agent_id: "agent-a" },
				},
			]),
			{
				id: "msg:4",
				index: 4,
				timestamp: 4_000,
				role: "toolResult",
				toolCallId: "call-get",
				toolName: "get_subagent_result",
				isError: false,
				content: [
					{
						type: "text",
						text: "Agent: agent-a\nType: Agent | Status: running | Tool uses: 1 | Duration: 3s\nDescription: slow one\n\nAgent is still running. Use wait: true or check back later.",
					},
				],
			},
		];
		const tools = {
			"call-a": activity("call-a", { details: { status: "background", agentId: "agent-a" } }),
		};

		const run = one(subagentRuns({ messages, tools }));
		expect(run.state).toBe("running");
		expect(run.completedAt).toBeUndefined();
	});

	/*
	 * The common shape in a real session: the model polls a background helper with
	 * `wait: false`, is told it is running, and the completion notice arrives later.
	 * Collected results are read after the notices, so the stale poll used to undo
	 * the settle and the row claimed to be working until the session ended.
	 */
	test("a stale poll does not revive a helper the notice already settled", () => {
		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-a", {
					prompt: "alpha",
					description: "slow one",
					subagent_type: "general-purpose",
					run_in_background: true,
				}),
			]),
			result(2, "call-a", "Agent started in background.\nAgent ID: agent-a", {
				status: "background",
				agentId: "agent-a",
			}),
			assistant(3, [
				{
					type: "toolCall",
					id: "call-get",
					name: "get_subagent_result",
					arguments: { agent_id: "agent-a" },
				},
			]),
			{
				id: "msg:4",
				index: 4,
				timestamp: 4_000,
				role: "toolResult",
				toolCallId: "call-get",
				toolName: "get_subagent_result",
				isError: false,
				content: [
					{
						type: "text",
						text: "Agent: agent-a\nType: Agent | Status: running | Tool uses: 1 | Duration: 3s\nDescription: slow one\n\nAgent is still running.",
					},
				],
			},
			custom(5, "subagent-notification", {
				id: "agent-a",
				status: "completed",
				durationMs: 9_000,
				resultPreview: "done",
			}),
		];
		const tools = {
			"call-a": activity("call-a", { details: { status: "background", agentId: "agent-a" } }),
		};

		const run = one(subagentRuns({ messages, tools }));
		expect(run.state).toBe("completed");
		expect(run.result).toBe("done");
	});

	test("ignores malformed details and leaves a usable row", () => {
		const messages: ChatMessage[] = [
			assistant(1, [
				agentCall("call-bad", {
					prompt: "Do the work.",
					description: "Malformed payload",
					subagent_type: "general-purpose",
				}),
			]),
			result(2, "call-bad", "The helper returned.", "not details"),
			custom(3, "subagents:record", { id: 42, status: "completed" }),
			custom(4, "subagent-notification", { id: "agent-bad", totalTokens: "many" }),
		];
		const tools = {
			"call-bad": activity("call-bad", {
				partialResult: { content: [], details: "not details" },
				details: { status: 42, agentId: false },
			}),
		};

		expect(() => subagentRuns({ messages, tools })).not.toThrow();
		const run = one(subagentRuns({ messages, tools }));
		expect(run).toMatchObject({
			id: "call-bad",
			toolCallId: "call-bad",
			state: "completed",
			background: false,
			description: "Malformed payload",
			type: "general-purpose",
			prompt: "Do the work.",
			result: "The helper returned.",
		});
	});
});

test("completion after resume settles the resumed invocation, not the original", () => {
	const messages: ChatMessage[] = [
		assistant(1, [agentCall("first", { run_in_background: true })]),
		result(2, "first", "Agent started in background.\nAgent ID: shared"),
		custom(3, "subagent-notification", {
			id: "shared",
			status: "completed",
			resultPreview: "First answer",
		}),
		assistant(4, [agentCall("resumed", { resume: "shared", run_in_background: true })]),
		result(5, "resumed", "Agent resumed in background.\nAgent ID: shared"),
	];
	const before = subagentRuns({ messages, tools: {} });
	expect(before.map((run) => run.state)).toEqual(["completed", "background"]);
	messages.push(
		custom(6, "subagent-notification", {
			id: "shared",
			status: "completed",
			resultPreview: "Second answer",
		}),
	);
	const after = subagentRuns({ messages, tools: {} });
	expect(after.map((run) => run.state)).toEqual(["completed", "completed"]);
	expect(new Set(after.map((run) => run.id)).size).toBe(2);
	expect(after[1]).toMatchObject({ agentId: "shared", completedAt: 6000, result: "Second answer" });
});

test("a new runtime interrupts only unfinished work from its predecessor", () => {
	const messages = [
		assistant(1, [agentCall("old", { run_in_background: true })]),
		result(2, "old", "Agent started in background.\nAgent ID: old-agent"),
		assistant(4, [agentCall("new", { run_in_background: true })]),
		result(5, "new", "Agent started in background.\nAgent ID: new-agent"),
	];
	const runs = subagentRuns({ messages, tools: {}, runtimeStartedAt: 3000 });
	expect(runs.map((run) => run.state)).toEqual(["interrupted", "background"]);
	expect(runs[0]?.completedAt).toBeUndefined();
	messages.push(
		custom(6, "subagent-notification", {
			id: "old-agent",
			status: "completed",
			resultPreview: "Saved result",
		}),
	);
	expect(subagentRuns({ messages, tools: {}, runtimeStartedAt: 3000 })[0]?.state).toBe("completed");
});

/*
 * After a compaction the conversation is two halves numbered in different spaces:
 * the archive counts from the start of the branch, the live half from the divider.
 * A helper spawned before the compaction and collected after it has a spawn at a
 * high archive index and a collect at a low live one.
 */
describe("across a compaction", () => {
	test("a collect in the live half settles a helper spawned in the archive", () => {
		const archived: ChatMessage[] = [
			{
				...assistant(3442, [
					agentCall("call-a", {
						prompt: "alpha",
						description: "orchestrator",
						subagent_type: "task",
						run_in_background: true,
					}),
				]),
				id: "compacted:3442",
			},
			{
				...result(3443, "call-a", "Agent started in background.\nAgent ID: agent-a", {
					status: "background",
					agentId: "agent-a",
				}),
				id: "compacted:3443",
			},
		];
		const live: ChatMessage[] = [
			assistant(5, [
				{
					type: "toolCall",
					id: "call-get",
					name: "get_subagent_result",
					arguments: { agent_id: "agent-a" },
				},
			]),
			{
				id: "msg:6",
				index: 6,
				timestamp: 6_000,
				role: "toolResult",
				toolCallId: "call-get",
				toolName: "get_subagent_result",
				isError: false,
				content: [
					{
						type: "text",
						text: "Agent: agent-a\nType: Task | Status: completed | Tool uses: 111\nDescription: orchestrator\n\ndone",
					},
				],
			},
		];
		const run = one(subagentRuns({ messages: [...archived, ...live], tools: {} }));
		expect(run.state).toBe("completed");
	});
});

/*
 * The host's table: every helper as the host saw it start and end. It is the only
 * word on a helper whose notice never arrived, whose late collect found it evicted,
 * or whose notice was stranded on a branch the reader left.
 */
describe("the host's table", () => {
	const spawned: ChatMessage[] = [
		assistant(1, [
			agentCall("call-a", {
				prompt: "alpha",
				description: "slow one",
				subagent_type: "task",
				run_in_background: true,
			}),
		]),
		result(2, "call-a", "Agent started in background.\nAgent ID: agent-a", {
			status: "background",
			agentId: "agent-a",
		}),
		assistant(3, [
			{
				type: "toolCall",
				id: "call-get",
				name: "get_subagent_result",
				arguments: { agent_id: "agent-a" },
			},
		]),
		{
			id: "msg:4",
			index: 4,
			timestamp: 4_000,
			role: "toolResult",
			toolCallId: "call-get",
			toolName: "get_subagent_result",
			isError: false,
			content: [{ type: "text", text: 'Agent not found: "agent-a". It may have been cleaned up.' }],
		},
	];

	test("settles a helper the conversation never did", () => {
		const run = one(
			subagentRuns({
				messages: spawned,
				tools: {},
				table: {
					"agent-a": {
						id: "agent-a",
						state: "steered",
						durationMs: 9_000,
						toolUses: 4,
						resultPreview: "the answer",
					},
				},
			}),
		);
		expect(run).toMatchObject({
			state: "steered",
			durationMs: 9_000,
			toolUses: 4,
			result: "the answer",
		});
	});

	test("says a working helper is working, with the watchdog's latest word", () => {
		const run = one(
			subagentRuns({
				messages: spawned,
				tools: {},
				table: { "agent-a": { id: "agent-a", state: "running", checkin: "OK: reading the test" } },
			}),
		);
		expect(run.state).toBe("background");
		expect(run.activity).toBe("OK: reading the test");
	});

	test("overrules the conversation, and keeps the conversation's fuller answer", () => {
		const messages = [
			...spawned,
			custom(5, "subagent-notification", {
				id: "agent-a",
				status: "completed",
				resultPreview: "the notice's answer",
			}),
		];
		const run = one(
			subagentRuns({
				messages,
				tools: {},
				table: {
					"agent-a": { id: "agent-a", state: "error", error: "boom", resultPreview: "short" },
				},
			}),
		);
		expect(run.state).toBe("error");
		expect(run.error).toBe("boom");
		expect(run.result).toBe("the notice's answer");
	});

	test("beats the interrupted rule, since the host saw it end", () => {
		const run = one(
			subagentRuns({
				messages: spawned,
				tools: {},
				runtimeStartedAt: 10_000,
				table: { "agent-a": { id: "agent-a", state: "completed" } },
			}),
		);
		expect(run.state).toBe("completed");
	});

	test("leaves a helper it does not know to the conversation and the interrupted rule", () => {
		const run = one(
			subagentRuns({ messages: spawned, tools: {}, runtimeStartedAt: 10_000, table: {} }),
		);
		expect(run.state).toBe("interrupted");
	});

	test("describes only the latest run of a resumed helper", () => {
		const messages: ChatMessage[] = [
			...spawned,
			custom(5, "subagent-notification", {
				id: "agent-a",
				status: "completed",
				resultPreview: "first",
			}),
			assistant(6, [
				agentCall("call-b", {
					prompt: "again",
					description: "slow one",
					resume: "agent-a",
					run_in_background: true,
				}),
			]),
			result(7, "call-b", "Agent resumed in background.\nAgent ID: agent-a", {
				status: "background",
				agentId: "agent-a",
			}),
		];
		const runs = subagentRuns({
			messages,
			tools: {},
			table: { "agent-a": { id: "agent-a", state: "running" } },
		});
		expect(runs.map((run) => run.state)).toEqual(["completed", "background"]);
	});
});

/*
 * A foreground resume reports nothing to the host, so its table entry still
 * describes the previous run. The resumed row keeps what its own tool call says.
 */
test("keeps workflow workers visible before their optional workflow snapshot arrives", () => {
	const workflow: WorkflowRun = {
		id: "workflow-1",
		name: "Review batch",
		toolCallId: "call-task",
		status: "running",
		recovery: "live",
		childAgentIds: ["agent-1"],
		startedAt: 1_000,
	};
	const table: Record<string, AgentRun> = {
		"agent-1": {
			id: "agent-1",
			state: "running",
			workflowId: workflow.id,
			workflowIndex: 0,
		},
	};
	const input = { messages: [], tools: {}, table };
	const beforeSnapshot = subagentRuns(input);
	const afterSnapshot = subagentRuns({ ...input, workflowRuns: { [workflow.id]: workflow } });

	expect(beforeSnapshot).toHaveLength(1);
	expect(beforeSnapshot[0]).toMatchObject({
		id: "agent-1",
		state: "running",
		workflowId: workflow.id,
	});
	expect(afterSnapshot[0]).toMatchObject({
		workflowId: workflow.id,
		workflowName: workflow.name,
		workflowToolCallId: workflow.toolCallId,
	});
});

test("workflow table rows are authoritative without an Agent tool call", () => {
	const childAgentIds = ["agent-1", "agent-2", "agent-3", "agent-4"];
	const workflow: WorkflowRun = {
		id: "workflow-1",
		name: "Review batch",
		toolCallId: "call-task",
		status: "running",
		recovery: "live",
		childAgentIds,
		startedAt: 1_000,
		agentCount: 4,
	};
	const table: Record<string, AgentRun> = Object.fromEntries(
		childAgentIds.map((id, workflowIndex) => [
			id,
			{
				id,
				state: "running",
				workflowId: workflow.id,
				workflowIndex,
			},
		]),
	);
	const runs = subagentRuns({
		messages: [],
		tools: {},
		table,
		workflowRuns: { [workflow.id]: workflow },
	});

	expect(runs).toHaveLength(4);
	expect(runs.map((run) => run.workflowIndex)).toEqual([0, 1, 2, 3]);
	expect(runs.every((run) => run.toolCallId === undefined)).toBe(true);
	expect(runs.every((run) => run.workflowToolCallId === "call-task")).toBe(true);
});

test("the workflow table does not duplicate a child already found through Agent calls", () => {
	const workflow: WorkflowRun = {
		id: "workflow-1",
		name: "Review batch",
		status: "running",
		recovery: "live",
		childAgentIds: ["agent-1"],
		startedAt: 1_000,
	};
	const runs = subagentRuns({
		messages: [
			assistant(1, [agentCall("call-agent", { description: "same worker" })]),
			result(2, "call-agent", "Agent completed.", { status: "completed", agentId: "agent-1" }),
		],
		tools: {},
		table: { "agent-1": { id: "agent-1", state: "completed", workflowId: workflow.id } },
		workflowRuns: { [workflow.id]: workflow },
	});

	expect(runs).toHaveLength(1);
	expect(runs[0]).toMatchObject({ agentId: "agent-1", workflowId: workflow.id });
});

test("the table does not describe a resume that started after its entry", () => {
	const messages: ChatMessage[] = [
		assistant(1, [
			agentCall("call-a", { prompt: "alpha", description: "one", subagent_type: "task" }),
		]),
		result(2, "call-a", "first", { status: "error", agentId: "agent-a", error: "boom" }),
		{
			...assistant(3, [
				agentCall("call-b", { prompt: "again", description: "one", resume: "agent-a" }),
			]),
			timestamp: 50_000,
		},
		result(4, "call-b", "second answer", { status: "completed", agentId: "agent-a" }),
	];
	const runs = subagentRuns({
		messages,
		tools: {},
		table: { "agent-a": { id: "agent-a", state: "error", startedAt: 1_000, error: "boom" } },
	});
	expect(runs.map((run) => run.state)).toEqual(["error", "completed"]);
});

test("resumed invocation rows own only their request attempt", () => {
	const messages = [
		assistant(1, [agentCall("initial", {})]),
		result(2, "initial", "done", { agentId: "helper", status: "completed", attempt: 0 }),
		assistant(3, [agentCall("resume", { resume: "helper" })]),
		result(4, "resume", "done", { agentId: "helper", status: "completed", attempt: 1 }),
	];
	const usageRequests = [0, 1].map((attempt) => ({
		requestId: `child:${attempt}`,
		rootSessionId: "root",
		childAgentId: "helper",
		attempt,
		kind: "assistant" as const,
		at: 1,
		tokens: { input: 0, output: 10 + attempt, cacheRead: 0, cacheWrite: 0, total: 10 + attempt },
		cost: attempt + 1,
	}));
	const runs = subagentRuns({ messages, tools: {}, usageRequests });
	expect(runs.map((run) => [run.totalTokens, run.cost])).toEqual([
		[10, 1],
		[11, 2],
	]);
	const trimmed = subagentRuns({ messages, tools: {}, usageRequests: usageRequests.slice(1) });
	expect(trimmed[0]?.totalTokens).toBeUndefined();
	expect(trimmed[1]?.totalTokens).toBe(11);
});

test("legacy resumed rows without request records do not repeat lifetime spend", () => {
	const messages = [
		assistant(1, [agentCall("initial", {})]),
		result(2, "initial", "done", { agentId: "helper", status: "completed", cost: 3 }),
		assistant(3, [agentCall("resume", { resume: "helper" })]),
		result(4, "resume", "done", { agentId: "helper", status: "completed", cost: 3 }),
	];
	const runs = subagentRuns({ messages, tools: {} });
	expect(runs.map((run) => [run.cost, run.unknownCost])).toEqual([
		[undefined, true],
		[undefined, true],
	]);
	const [single] = subagentRuns({ messages: messages.slice(0, 2), tools: {} });
	expect(single?.cost).toBe(3);
});

test("a partially retained attempt cannot claim complete usage or cost", () => {
	const messages = [
		assistant(1, [agentCall("background", {})]),
		result(2, "background", "started", { agentId: "helper", status: "background", attempt: 0 }),
	];
	const all = Array.from({ length: 260 }, (_, index) => ({
		requestId: `child:${index}`,
		rootSessionId: "root",
		childAgentId: "helper",
		attempt: 0,
		kind: "assistant" as const,
		at: 1,
		tokens: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, total: 1 },
		cost: 1,
	}));
	const [run] = subagentRuns({
		messages,
		tools: {},
		usageRequests: all.slice(-256),
		usageAggregate: aggregateRequestUsage("root", all),
	});
	expect(run).toMatchObject({ totalTokens: 256, unknownUsage: true, unknownCost: true });
	expect(run?.cost).toBeUndefined();
	const [shortWindow] = subagentRuns({
		messages,
		tools: {},
		usageRequests: all.slice(-2),
		usageAggregate: aggregateRequestUsage("root", all),
	});
	expect(shortWindow).toMatchObject({ unknownUsage: true, unknownCost: true });
});

test("background and queued resumes use explicit attempts, legacy identities stay unknown", () => {
	const messages = [
		assistant(1, [agentCall("resume", { resume: "helper", run_in_background: true })]),
		result(2, "resume", "queued", { agentId: "helper", status: "background", attempt: 3 }),
		custom(3, "subagent-notification", {
			id: "helper",
			status: "completed",
			attempt: 3,
			totalTokens: 1000,
			totalCost: 100,
		}),
		custom(4, "subagent-notification", { id: "helper", status: "completed", attempt: 0 }),
	];
	const usageRequests = [0, 3].map((attempt) => ({
		requestId: `child:${attempt}`,
		rootSessionId: "root",
		childAgentId: "helper",
		attempt,
		kind: "assistant" as const,
		at: 1,
		tokens: { input: 0, output: attempt + 1, cacheRead: 0, cacheWrite: 0, total: attempt + 1 },
		cost: attempt + 1,
	}));
	const [run] = subagentRuns({ messages, tools: {}, usageRequests });
	expect(run).toMatchObject({ attempt: 3, totalTokens: 4, cost: 4 });
	const legacy = [
		assistant(1, [agentCall("resume", { resume: "helper" })]),
		result(2, "resume", "done", {
			agentId: "helper",
			status: "completed",
			tokens: "1000 tokens",
			cost: 100,
		}),
	];
	const [unknown] = subagentRuns({ messages: legacy, tools: {}, usageRequests });
	expect(unknown).toMatchObject({ unknownUsage: true, unknownCost: true });
	expect(unknown?.totalTokens).toBeUndefined();
	expect(unknown?.cost).toBeUndefined();
});
