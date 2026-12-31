import { describe, expect, test } from "bun:test";
import { AgentRunSchema } from "./agent-runs.ts";
import {
	ClientAuthenticateFrameSchema,
	ClientHandshakeFrameSchema,
	ClientPairFrameSchema,
	DeviceIdentitySchema,
	ServerAuthErrorFrameSchema,
} from "./auth.ts";
import { ClientCommandSchema, ClientFrameSchema, MAX_PROMPT_FILES } from "./commands.ts";

test("Chat creation and model discovery omit cwd while Code requires it", () => {
	for (const command of ["newSession", "listModelsForDirectory"]) {
		expect(ClientCommandSchema.safeParse({ command, experience: "chat" }).success).toBe(true);
		expect(ClientCommandSchema.safeParse({ command }).success).toBe(false);
		expect(ClientCommandSchema.safeParse({ command, cwd: "/work" }).success).toBe(true);
	}
});

test("switching a session takes one checkout selection", () => {
	const command = { command: "switchSessionWorkspace", sessionId: "s1" } as const;
	for (const selection of [
		{ cwd: "/work" },
		{ branch: "pr" },
		{ branch: "pr", baseBranch: "main" },
	])
		expect(ClientCommandSchema.parse({ ...command, ...selection })).toEqual({
			...command,
			...selection,
		});
	for (const selection of [{}, { baseBranch: "main" }, { cwd: "/work", branch: "pr" }])
		expect(ClientCommandSchema.safeParse({ ...command, ...selection }).success).toBe(false);
});

test("Chat MCP selection commands reject malformed selectors", () => {
	const command = { command: "setChatMcpTools", name: "shared", expectedRevision: "rev" };
	for (const tools of [[], ["*"], ["read*"]])
		expect(ClientCommandSchema.safeParse({ ...command, tools }).success).toBe(true);
	for (const tools of [[""], [42], "*", ["x".repeat(513)], Array(4097).fill("*")])
		expect(ClientCommandSchema.safeParse({ ...command, tools }).success).toBe(false);
});

import { ContentPartSchema } from "./content.ts";
import { ErrorCodeSchema, MicaError, toProtocolError } from "./errors.ts";
import { ServerFrameSchema, SessionEventSchema } from "./events.ts";
import { PROTOCOL_VERSION, SkillListResultSchema } from "./index.ts";
import { MemoryCommitResultSchema, MemorySearchResultSchema } from "./memory.ts";
import {
	ChatMessageSchema,
	compactedMessageId,
	MessagePageSchema,
	messageId,
	messageIndex,
} from "./messages.ts";
import { PlanApprovalResolutionSchema } from "./plan.ts";
import { ProviderAuthStartResultSchema, ProviderAuthSubmitResultSchema } from "./provider-auth.ts";
import {
	ServiceDefinitionSchema,
	ServiceDefinitionsResultSchema,
	ServiceInfoSchema,
	ServiceListResultSchema,
} from "./services.ts";
import {
	ModelCatalogResultSchema,
	SessionListResultSchema,
	SessionStateSchema,
	WorkspaceListingSchema,
	WorktreeDeletionOutcomeSchema,
} from "./sessions.ts";
import { TERMINAL_MAX_INPUT_BYTES, TerminalInfoSchema } from "./terminal.ts";
import { TurnUsageRecordSchema } from "./turn-usage.ts";
import { WorkflowRunSchema } from "./workflows.ts";

test("workflow lifecycle and control contracts", () => {
	const workflow = {
		id: "wf_123abc",
		name: "Review",
		status: "running" as const,
		recovery: "live" as const,
		stopRequested: true,
		childAgentIds: ["child-1"],
		startedAt: 1_000,
	};
	expect(WorkflowRunSchema.parse(workflow)).toEqual(workflow);
	expect(
		AgentRunSchema.parse({
			id: "child-1",
			state: "running",
			workflowId: workflow.id,
			workflowIndex: 0,
		}),
	).toMatchObject({ workflowId: workflow.id, workflowIndex: 0 });
	expect(
		ClientCommandSchema.parse({
			command: "stopWorkflow",
			sessionId: "session-1",
			workflowId: workflow.id,
		}),
	).toMatchObject({ command: "stopWorkflow", workflowId: workflow.id });
	expect(
		ClientCommandSchema.parse({
			command: "stopWorkflowWorker",
			sessionId: "session-1",
			workflowId: workflow.id,
			workerIndex: 3,
		}),
	).toMatchObject({ command: "stopWorkflowWorker", workerIndex: 3 });
	expect(
		ClientCommandSchema.safeParse({
			command: "stopWorkflowWorker",
			sessionId: "session-1",
			workflowId: workflow.id,
			workerIndex: -1,
		}).success,
	).toBe(false);
});

test("marketplace inventory accepts an optional directory", () => {
	const command = "getMarketplaceInventory";
	const payload = { command, cwd: "/workspaces/project" } as const;
	expect(ClientFrameSchema.parse({ id: "marketplace", payload }).payload).toEqual(payload);
	expect(ClientCommandSchema.parse({ command })).toEqual({ command });
	for (const cwd of ["", 1, null]) {
		expect(ClientCommandSchema.safeParse({ command, cwd }).success).toBe(false);
	}
});

test("marketplace sync command is available in protocol 35", () => {
	for (const target of [
		{ type: "due" },
		{ type: "catalog", scope: "global", marketplace: "market" },
		{ type: "plugin", scope: "project", marketplace: "market", plugin: "plugin" },
	] as const) {
		const payload = { command: "syncMarketplace", target } as const;
		expect(ClientFrameSchema.parse({ id: "sync", payload }).payload).toEqual(payload);
	}
	for (const target of [
		{ type: "catalog", scope: "user", marketplace: "market" },
		{ type: "catalog", scope: "global", marketplace: ".." },
		{ type: "plugin", scope: "project", marketplace: "market", plugin: "a/b" },
	]) {
		expect(ClientCommandSchema.safeParse({ command: "syncMarketplace", target }).success).toBe(
			false,
		);
	}
});

test("directory skill listing contract", () => {
	const payload = { command: "listSkillsForDirectory", cwd: "/workspaces/project" } as const;
	expect(ClientFrameSchema.parse({ id: "skills", payload }).payload).toEqual(payload);
	expect(ClientCommandSchema.parse({ command: payload.command })).toEqual({
		command: payload.command,
	});
	for (const cwd of ["", 1]) {
		expect(ClientCommandSchema.safeParse({ ...payload, cwd }).success).toBe(false);
	}
	const skill = {
		name: "review",
		description: "Review code",
		path: "/skills/review/SKILL.md",
		scope: "global",
		disableModelInvocation: true,
		source: "local",
		editable: true,
	} as const;
	const result = { skills: [skill], directories: { global: "/skills" } };
	expect(SkillListResultSchema.parse(result)).toEqual(result);
	expect(
		SkillListResultSchema.safeParse({ ...result, skills: [{ ...skill, scope: "temporary" }] })
			.success,
	).toBe(false);
});

test("directory skill editor commands use exact path and nested targets", () => {
	const path = "/skills/review/SKILL.md";
	const read = { command: "readSkillForDirectory", scope: "global", path } as const;
	expect(ClientCommandSchema.parse(read)).toEqual(read);
	const save = { command: "saveSkillForDirectory", scope: "global", content: "text" } as const;
	for (const target of [
		{ type: "create", name: "review" },
		{ type: "edit", path, revision: "abc" },
	] as const) {
		expect(ClientCommandSchema.parse({ ...save, target })).toEqual({ ...save, target });
	}
	expect(ClientCommandSchema.safeParse({ ...save, target: { type: "edit", path } }).success).toBe(
		false,
	);
});

describe("model switching contracts", () => {
	test("preserves model metadata and supported effort levels", () => {
		const parsed = ModelCatalogResultSchema.parse({
			models: [
				{
					provider: "openai",
					id: "gpt-5.6",
					name: "GPT-5.6",
					contextWindow: 200_000,
					maxOutput: 16_000,
					priceIn: 1.25,
					priceOut: 5,
					scope: "main",
					thinkingLevels: ["high"],
				},
			],
			status: "ready",
		});
		expect(parsed.models[0]).toMatchObject({
			name: "GPT-5.6",
			contextWindow: 200_000,
			maxOutput: 16_000,
			priceIn: 1.25,
			priceOut: 5,
			scope: "main",
			thinkingLevels: ["high"],
		});
	});

	test("carries session model effort through commands and events", () => {
		const command = ClientFrameSchema.parse({
			id: "set-model",
			payload: {
				command: "setModel",
				sessionId: "s1",
				provider: "openai",
				modelId: "gpt-5.6",
				thinkingLevel: "high",
			},
		});
		expect(command).toMatchObject({ payload: { thinkingLevel: "high" } });

		const event = ServerFrameSchema.parse({
			kind: "session-event",
			sessionId: "s1",
			revision: "revision-1",
			sequence: 1,
			event: {
				type: "model.changed",
				change: {
					id: "model-change-1",
					timestamp: 1_700_000_000_000,
					from: { provider: "anthropic", id: "claude-sonnet-5" },
					to: { provider: "openai", id: "gpt-5.6" },
					thinkingLevel: "high",
					actor: "you",
					turnsAgo: 0,
				},
			},
		});
		expect(event).toMatchObject({ event: { change: { actor: "you", turnsAgo: 0 } } });
	});

	test("carries persisted model changes beside a history page", () => {
		const page = MessagePageSchema.parse({
			revision: "revision-1",
			sequence: 0,
			messages: [],
			hasOlder: false,
			totalMessages: 0,
			modelChanges: [
				{
					id: "model-change-1",
					timestamp: 1_700_000_000_000,
					to: { provider: "openai", id: "gpt-5.6" },
					actor: "auto",
				},
			],
		});
		expect(page.modelChanges?.[0]?.actor).toBe("auto");
	});
});
describe("new-session model catalog commands", () => {
	test("accepts a directory-scoped request without a session id", () => {
		const parsed = ClientFrameSchema.parse({
			id: "list-models-for-directory",
			payload: { command: "listModelsForDirectory", cwd: "/workspaces/mica" },
		});
		expect(parsed.payload).toEqual({
			command: "listModelsForDirectory",
			cwd: "/workspaces/mica",
		});
	});
});
describe("provider authentication commands", () => {
	test("accepts start and submit commands", () => {
		expect(
			ClientFrameSchema.parse({
				id: "provider-start",
				payload: { command: "startProviderAuth", provider: "anthropic" },
			}).payload,
		).toEqual({ command: "startProviderAuth", provider: "anthropic" });
		expect(
			ClientFrameSchema.safeParse({
				id: "provider-start-with-session",
				payload: {
					command: "startProviderAuth",
					provider: "anthropic",
					sessionId: "session-1",
				},
			}).success,
		).toBe(false);
		expect(
			ClientFrameSchema.parse({
				id: "provider-submit",
				payload: {
					command: "submitProviderAuth",
					flowId: "00000000-0000-4000-8000-000000000001",
					input: "http://localhost:54545/callback?code=example",
				},
			}).payload,
		).toMatchObject({
			command: "submitProviderAuth",
			input: "http://localhost:54545/callback?code=example",
		});
	});

	test("carries prompt rules and accepts an empty prompt response", () => {
		expect(
			ProviderAuthStartResultSchema.parse({
				flowId: "00000000-0000-4000-8000-000000000001",
				provider: "github-copilot",
				name: "GitHub Copilot",
				complete: false,
				prompt: { message: "Enterprise host", allowEmpty: true },
			}).prompt,
		).toEqual({ message: "Enterprise host", allowEmpty: true });
		expect(
			ProviderAuthSubmitResultSchema.parse({
				provider: "github-copilot",
				complete: false,
				prompt: { message: "One-time code" },
			}).complete,
		).toBe(false);
		expect(
			ClientFrameSchema.safeParse({
				id: "provider-submit-empty",
				payload: {
					command: "submitProviderAuth",
					flowId: "00000000-0000-4000-8000-000000000001",
					input: "",
				},
			}).success,
		).toBe(true);
	});
});

describe("worktree contracts", () => {
	test("accepts deletion choices for an absolute worktree path", () => {
		const parsed = ClientFrameSchema.parse({
			id: "delete-worktree",
			payload: {
				command: "deleteWorktree",
				cwd: "/workspaces/mica",
				worktreePath: "/workspaces/mica/.worktrees/feature",
				deleteLocalBranch: true,
				deleteUpstreamBranch: false,
				forceDeleteWorktree: false,
				forceDeleteLocalBranch: false,
			},
		});
		expect(parsed.payload).toMatchObject({
			command: "deleteWorktree",
			worktreePath: "/workspaces/mica/.worktrees/feature",
			deleteLocalBranch: true,
			deleteUpstreamBranch: false,
			forceDeleteWorktree: false,
			forceDeleteLocalBranch: false,
		});
	});

	test("accepts the worktree force flags", () => {
		const parsed = ClientFrameSchema.parse({
			id: "force-delete-worktree",
			payload: {
				command: "deleteWorktree",
				cwd: "/workspaces/mica",
				worktreePath: "/workspaces/mica/.worktrees/feature",
				deleteLocalBranch: true,
				deleteUpstreamBranch: false,
				forceDeleteWorktree: true,
				forceDeleteLocalBranch: true,
			},
		});
		expect(parsed.payload).toMatchObject({
			command: "deleteWorktree",
			forceDeleteWorktree: true,
			forceDeleteLocalBranch: true,
		});
	});

	test("preserves optional upstream metadata and deletion outcomes", () => {
		const listing = WorkspaceListingSchema.parse({
			status: "repo",
			cwd: "/workspaces/mica",
			repoRoot: "/workspaces/mica",
			branches: [],
			worktrees: [
				{
					name: "feature",
					path: "/workspaces/mica/.worktrees/feature",
					branch: "feature",
					upstream: "origin/feature",
					isPrimary: false,
					isCurrent: false,
					dirty: false,
					dirtyCount: 0,
					ahead: 0,
					behind: 0,
					sessionCount: 0,
				},
			],
		});
		expect(listing.status === "repo" ? listing.worktrees[0]?.upstream : undefined).toBe(
			"origin/feature",
		);

		expect(
			WorktreeDeletionOutcomeSchema.parse({
				status: "deleted",
				repoRoot: "/workspaces/mica",
				worktreePath: "/workspaces/mica/.worktrees/feature",
				branch: "feature",
				upstream: "origin/feature",
				deletedLocalBranch: true,
				deletedUpstreamBranch: false,
			}),
		).toMatchObject({ status: "deleted", branch: "feature", deletedLocalBranch: true });

		expect(
			WorktreeDeletionOutcomeSchema.parse({
				status: "not_merged",
				worktreePath: "/workspaces/mica/.worktrees/feature",
				branch: "feature",
				gitStderr: "error: the branch 'feature' is not fully merged.",
			}),
		).toEqual({
			status: "not_merged",
			worktreePath: "/workspaces/mica/.worktrees/feature",
			branch: "feature",
			gitStderr: "error: the branch 'feature' is not fully merged.",
		});
	});
});

describe("directory-scoped settings commands", () => {
	test("accepts cwd-scoped settings reads and writes without a session id", () => {
		const cwd = "/workspaces/mica";
		for (const [id, payload] of [
			["settings", { command: "getSettingsForDirectory", cwd }],
			[
				"setting",
				{
					command: "setSettingForDirectory",
					cwd,
					scope: "project",
					key: "tools.approvalMode",
					value: "write",
				},
			],
		] as const) {
			expect(ClientFrameSchema.parse({ id, payload }).payload).toEqual(payload);
		}
	});

	test("requires cwd for every directory-scoped settings command", () => {
		for (const command of ["getSettingsForDirectory", "setSettingForDirectory"]) {
			expect(ClientFrameSchema.safeParse({ id: command, payload: { command } }).success).toBe(
				false,
			);
		}
	});
});

describe("turn usage contracts", () => {
	test("reads the ledger with or without a session filter", () => {
		for (const payload of [
			{ command: "getTurnUsage" },
			{ command: "getTurnUsage", sessionId: "sess-one" },
			{ command: "getTurnUsage", sessionId: "sess-one", limit: 50 },
		] as const) {
			expect(ClientFrameSchema.parse({ id: "turns", payload }).payload).toEqual(payload);
		}
	});

	test("rejects a limit outside the served range", () => {
		for (const limit of [0, -1, 1_001, 1.5]) {
			expect(
				ClientFrameSchema.safeParse({
					id: "turns",
					payload: { command: "getTurnUsage", limit },
				}).success,
			).toBe(false);
		}
	});

	test("refuses a record that hides raw provider data", () => {
		expect(
			TurnUsageRecordSchema.safeParse({
				turnId: "turn-1",
				sessionId: "sess-one",
				cwd: "/workspaces/mica",
				startedAt: 1_000,
				endedAt: 2_000,
				raw: { bearer: "secret" },
			}).success,
		).toBe(false);
	});
});
describe("managed service contracts", () => {
	test("accepts service commands, definitions, and snapshots", () => {
		const definition = {
			id: "550e8400-e29b-41d4-a716-446655440000",
			name: "web",
			command: "bun run dev",
			cwd: "apps/web",
		};
		const service = {
			id: "service-1",
			kind: "service" as const,
			projectId: "1:2",
			logPath: "/state/services/logs/service-1.log",
			sessionId: "session-1",
			agentId: "agent-1",
			name: "web",
			command: "bun run dev",
			cwd: "/work/project",
			status: "running" as const,
			ports: [3000],
			output: "ready",
			truncated: false,
			startedAt: 1_000,
		};
		expect(ServiceDefinitionSchema.parse(definition)).toEqual(definition);
		expect(ServiceDefinitionsResultSchema.parse({ definitions: [definition] })).toEqual({
			definitions: [definition],
		});
		expect(
			ClientCommandSchema.parse({ command: "listServiceDefinitions", sessionId: "session-1" }),
		).toEqual({ command: "listServiceDefinitions", sessionId: "session-1" });
		expect(
			ClientCommandSchema.parse({
				command: "saveServiceDefinition",
				sessionId: "session-1",
				definition,
			}),
		).toEqual({ command: "saveServiceDefinition", sessionId: "session-1", definition });
		expect(
			ClientCommandSchema.parse({
				command: "startService",
				sessionId: "session-1",
				definitionId: definition.id,
			}),
		).toEqual({ command: "startService", sessionId: "session-1", definitionId: definition.id });
		expect(ClientCommandSchema.parse({ command: "listServices", cwd: "/work/project" })).toEqual({
			command: "listServices",
			cwd: "/work/project",
		});
		expect(ClientCommandSchema.parse({ command: "listServices" })).toEqual({
			command: "listServices",
		});
		const logs = {
			command: "serviceLogs",
			sessionId: service.sessionId,
			serviceId: service.id,
		} as const;
		for (const query of [{}, { tail: 1 }, { pattern: "ready" }]) {
			const request = { ...logs, ...query };
			expect(ClientCommandSchema.parse(request)).toEqual(request);
		}
		expect(ClientCommandSchema.safeParse({ ...logs, tail: 1, pattern: "ready" }).success).toBe(
			false,
		);
		expect(
			ClientCommandSchema.parse({
				command: "stopService",
				sessionId: service.sessionId,
				serviceId: service.id,
			}),
		).toEqual({ command: "stopService", sessionId: service.sessionId, serviceId: service.id });
		expect(
			ClientCommandSchema.parse({
				command: "restartService",
				sessionId: service.sessionId,
				serviceId: service.id,
			}),
		).toEqual({ command: "restartService", sessionId: service.sessionId, serviceId: service.id });
		expect(ServiceInfoSchema.parse(service)).toEqual(service);
		expect(ServiceListResultSchema.parse({ services: [service] })).toEqual({ services: [service] });
	});

	test("rejects malformed service commands and statuses", () => {
		expect(ClientCommandSchema.safeParse({ command: "listServices", cwd: "" }).success).toBe(false);
		expect(
			ClientCommandSchema.safeParse({ command: "restartService", serviceId: "" }).success,
		).toBe(false);
		expect(ClientCommandSchema.safeParse({ command: "stopService", serviceId: "" }).success).toBe(
			false,
		);
		expect(
			ServiceInfoSchema.safeParse({
				id: "service-1",
				sessionId: "session-1",
				name: "web",
				command: "bun run dev",
				cwd: "/work/project",
				status: "listening",
				ports: [],
				output: "",
				truncated: false,
				startedAt: 1_000,
			}).success,
		).toBe(false);
	});
});

describe("file prompt commands", () => {
	const file = { name: "report.pdf", mimeType: "application/pdf" as const, data: "JVBERi0xLjQK" };

	test("carries PDF files on prompt, steer, and follow-up commands", () => {
		for (const command of ["prompt", "steer", "followUp"] as const) {
			const parsed = ClientFrameSchema.parse({
				id: command,
				payload: { command, sessionId: "s1", text: "read this", files: [file] },
			});
			expect(parsed.payload).toMatchObject({ command, files: [file] });
		}
	});

	test("allows a file-only prompt but rejects too many files", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "file-only",
				payload: { command: "prompt", sessionId: "s1", text: "", files: [file] },
			}).success,
		).toBe(true);
		expect(
			ClientFrameSchema.safeParse({
				id: "too-many-files",
				payload: {
					command: "prompt",
					sessionId: "s1",
					text: "",
					files: Array.from({ length: MAX_PROMPT_FILES + 1 }, () => file),
				},
			}).success,
		).toBe(false);
	});
});

describe("image prompt commands", () => {
	const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };

	test("carries images on prompt, steer, and follow-up commands", () => {
		for (const command of ["prompt", "steer", "followUp"] as const) {
			const parsed = ClientFrameSchema.parse({
				id: command,
				payload: { command, sessionId: "s1", text: "look at this", images: [image] },
			});
			expect(parsed.payload).toMatchObject({ command, images: [image] });
		}
	});

	test("allows an image-only prompt but rejects empty content", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "image-only",
				payload: { command: "prompt", sessionId: "s1", text: "", images: [image] },
			}).success,
		).toBe(true);
		expect(
			ClientFrameSchema.safeParse({
				id: "empty",
				payload: { command: "prompt", sessionId: "s1", text: "", images: [] },
			}).success,
		).toBe(false);
	});

	test("rejects unsupported prompt image types", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "svg",
				payload: {
					command: "prompt",
					sessionId: "s1",
					text: "inspect",
					images: [{ ...image, mimeType: "image/svg+xml" }],
				},
			}).success,
		).toBe(false);
	});
});

describe("message ids", () => {
	test("round-trips live and compacted indexes", () => {
		for (const index of [0, 1, 42, 9999]) {
			expect(messageIndex(messageId(index))).toBe(index);
			expect(messageIndex(compactedMessageId(index))).toBe(index);
		}
	});

	test("reject a negative or fractional index", () => {
		expect(() => messageId(-1)).toThrow(RangeError);
		expect(() => messageId(1.5)).toThrow(RangeError);
	});

	test("reject a malformed id", () => {
		expect(() => messageIndex("msg:abc")).toThrow(RangeError);
	});

	test("schema rejects an id that is not msg:<n>", () => {
		const bad = { ...assistantMessage(), id: "message-3" };
		expect(ChatMessageSchema.safeParse(bad).success).toBe(false);
	});

	test("schema accepts a compacted display id", () => {
		const compacted = { ...assistantMessage(), id: compactedMessageId(3), index: 3 };
		expect(ChatMessageSchema.safeParse(compacted).success).toBe(true);
	});

	test("accepts bounded compacted history requests", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "compacted",
				payload: { command: "getCompactedMessages", sessionId: "s1", before: 20, limit: 5 },
			}).success,
		).toBe(true);
		expect(
			ClientFrameSchema.safeParse({
				id: "compacted-large",
				payload: { command: "getCompactedMessages", sessionId: "s1", limit: 257 },
			}).success,
		).toBe(false);
	});
});

function assistantMessage() {
	return {
		role: "assistant" as const,
		id: messageId(1),
		index: 1,
		timestamp: 1_700_000_000_000,
		content: [{ type: "text" as const, text: "hello" }],
		provider: "anthropic",
		model: "claude-sonnet-5",
	};
}

describe("content parts", () => {
	test("accept each part kind", () => {
		const parts = [
			{ type: "text", text: "hi" },
			{ type: "thinking", thinking: "hmm" },
			{ type: "thinking", thinking: "", redacted: true },
			{ type: "image", mimeType: "image/png", data: "AAAA" },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
		];
		for (const part of parts) {
			expect(ContentPartSchema.safeParse(part).success).toBe(true);
		}
	});

	test("a streaming tool call may carry empty arguments", () => {
		const parsed = ContentPartSchema.safeParse({
			type: "toolCall",
			id: "call_1",
			name: "bash",
			arguments: {},
		});
		expect(parsed.success).toBe(true);
	});

	test("reject an unknown part kind", () => {
		// Provider-private blocks (anthropicFallback, anthropicServerTool) must be
		// dropped by the mapper, not forwarded.
		expect(ContentPartSchema.safeParse({ type: "anthropicFallback", data: "x" }).success).toBe(
			false,
		);
	});
});

describe("chat messages", () => {
	test("round-trip an assistant message", () => {
		const parsed = ChatMessageSchema.parse(assistantMessage());
		expect(parsed.role).toBe("assistant");
	});

	test("round-trip a tool result", () => {
		const parsed = ChatMessageSchema.parse({
			role: "toolResult",
			id: messageId(2),
			index: 2,
			timestamp: 1,
			content: [{ type: "text", text: "ok" }],
			toolCallId: "call_1",
			toolName: "bash",
			isError: false,
		});
		expect(parsed.role).toBe("toolResult");
	});

	test("tool result requires isError so callers cannot forget it", () => {
		const parsed = ChatMessageSchema.safeParse({
			role: "toolResult",
			id: messageId(2),
			index: 2,
			timestamp: 1,
			content: [],
			toolCallId: "call_1",
			toolName: "bash",
		});
		expect(parsed.success).toBe(false);
	});
});

describe("plan approval handoff", () => {
	test("carries a fresh execution session separately from its plan state", () => {
		expect(
			PlanApprovalResolutionSchema.parse({
				plan: { mode: "none" },
				executionSessionId: "execution-1",
				executionSessionPath: "/sessions/p/execution-1.jsonl",
			}),
		).toMatchObject({ executionSessionId: "execution-1" });
	});
});

describe("session list result", () => {
	test("carries busy, archived, and unseen session snapshots", () => {
		const parsed = SessionListResultSchema.parse({
			sessions: [],
			skippedProjects: 0,
			streamingSessionIds: ["s1"],
			archivedSessionIds: ["s2"],
			unseenSessionResults: { s3: "finished", s4: "failed" },
		});
		expect(parsed.streamingSessionIds).toEqual(["s1"]);
		expect(parsed.archivedSessionIds).toEqual(["s2"]);
		expect(parsed.sessionFolders).toEqual([]);
		expect(parsed.unseenSessionResults).toEqual({ s3: "finished", s4: "failed" });
	});

	test("accepts the viewed command and global event", () => {
		expect(
			ClientFrameSchema.parse({
				id: "viewed",
				payload: { command: "markSessionViewed", sessionId: "s1" },
			}).payload,
		).toEqual({ command: "markSessionViewed", sessionId: "s1" });
		const event = ServerFrameSchema.parse({
			kind: "global-event",
			event: { type: "session.viewed", sessionId: "s1" },
		});
		expect(event).toMatchObject({
			kind: "global-event",
			event: { type: "session.viewed", sessionId: "s1" },
		});
	});
});

describe("model catalogs", () => {
	test("carries a usable snapshot, freshness, and configured new-session default", () => {
		const parsed = ModelCatalogResultSchema.parse({
			models: [{ provider: "openai", id: "gpt-5.6", thinkingLevels: ["high"] }],
			status: "refreshing",
			defaultModel: { provider: "openai-codex", id: "gpt-5.6-terra" },
			defaultThinkingLevel: "medium",
		});
		expect(parsed.status).toBe("refreshing");
		expect(parsed.models[0]?.thinkingLevels).toEqual(["high"]);
		expect(parsed.defaultModel).toEqual({ provider: "openai-codex", id: "gpt-5.6-terra" });
		expect(parsed.defaultThinkingLevel).toBe("medium");
	});

	test("rejects invalid configured new-session defaults", () => {
		expect(
			ModelCatalogResultSchema.safeParse({
				models: [],
				status: "ready",
				defaultModel: { provider: "openai" },
			}).success,
		).toBe(false);
		expect(
			ModelCatalogResultSchema.safeParse({
				models: [],
				status: "ready",
				defaultThinkingLevel: "turbo",
			}).success,
		).toBe(false);
	});

	test("rejects a catalog response without a freshness status", () => {
		expect(
			ModelCatalogResultSchema.safeParse({
				models: [],
			}).success,
		).toBe(false);
	});
});

describe("session state", () => {
	test("tokensPerSecond is nullable, not optional", () => {
		const base = {
			sessionId: "s1",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			interruptMode: "immediate",
			autoCompactionEnabled: true,
			fastModeEnabled: false,
			fastModeActive: false,
			messageCount: 0,
			queuedMessageCount: 0,
		};
		expect(SessionStateSchema.safeParse({ ...base, tokensPerSecond: null }).success).toBe(true);
		expect(SessionStateSchema.safeParse(base).success).toBe(false);
	});
});

describe("memory contracts", () => {
	test("requires a query or id for memory search", () => {
		expect(
			ClientCommandSchema.safeParse({
				command: "searchMemory",
				sessionId: "session-1",
				query: "editor choice",
			}).success,
		).toBe(true);
		expect(
			ClientCommandSchema.safeParse({ command: "searchMemory", sessionId: "session-1" }).success,
		).toBe(false);
	});

	test("accepts a request to list available memories", () => {
		expect(
			ClientCommandSchema.safeParse({ command: "listMemory", sessionId: "session-1" }).success,
		).toBe(true);
	});

	test("accepts the result shapes returned by local memory", () => {
		expect(
			MemorySearchResultSchema.safeParse({
				found: true,
				resourceType: "memory",
				lookupMode: "list",
				anchored: false,
				hits: [
					{
						id: "memory-1",
						content: "Use short answers.",
						kind: "user",
						status: "current",
						match: "view",
						resourceType: "memory",
						sanitized: false,
					},
				],
				diagnostics: { truncated: true, limit: 10_000 },
			}).success,
		).toBe(true);
		expect(
			MemoryCommitResultSchema.safeParse({
				outcome: "remembered",
				id: "memory-1",
				summary: "Saved.",
				readable: true,
				recallable: true,
			}).success,
		).toBe(true);
	});
});
describe("authentication frames", () => {
	test("pins the protocol version, so a bump is a decision rather than a slip", () => {
		expect(PROTOCOL_VERSION).toBe(44);
	});

	test("accepts a device identity", () => {
		expect(
			DeviceIdentitySchema.safeParse({
				id: "device-1",
				name: "Laptop",
				createdAt: 1_700_000_000_000,
			}).success,
		).toBe(true);
	});

	test("accepts both exact client handshake forms", () => {
		expect(
			ClientAuthenticateFrameSchema.safeParse({ kind: "authenticate", credential: "pch_secret" })
				.success,
		).toBe(true);
		expect(
			ClientPairFrameSchema.safeParse({ kind: "pair", code: "ABCD1234", deviceName: "Laptop" })
				.success,
		).toBe(true);
		expect(
			ClientHandshakeFrameSchema.safeParse({ kind: "authenticate", credential: "pch_secret" })
				.success,
		).toBe(true);
		expect(
			ClientHandshakeFrameSchema.safeParse({ kind: "pair", code: "ABCD1234", deviceName: "Laptop" })
				.success,
		).toBe(true);
	});

	test("rejects malformed or extra handshake fields", () => {
		expect(ClientHandshakeFrameSchema.safeParse({ kind: "authenticate" }).success).toBe(false);
		expect(
			ClientHandshakeFrameSchema.safeParse({
				kind: "pair",
				code: "ABCD1234",
				deviceName: "Laptop",
				credential: "x",
			}).success,
		).toBe(false);
		expect(
			ClientHandshakeFrameSchema.safeParse({ kind: "login", credential: "pch_secret" }).success,
		).toBe(false);
	});

	test("accepts authentication server frames through the server union", () => {
		expect(ServerFrameSchema.safeParse({ kind: "hello", protocolVersion: 2 }).success).toBe(true);
		expect(
			ServerFrameSchema.safeParse({
				kind: "authenticated",
				device: { id: "device-1", name: "Laptop", createdAt: 1_700_000_000_000 },
			}).success,
		).toBe(true);
		expect(
			ServerFrameSchema.safeParse({
				kind: "paired",
				credential: "pch_secret",
				device: { id: "device-1", name: "Laptop", createdAt: 1_700_000_000_000 },
			}).success,
		).toBe(true);
	});

	test("accepts auth errors and rejects unknown auth error codes", () => {
		const frame = {
			kind: "auth-error",
			code: "invalid_credential",
			message: "credential rejected",
		};
		expect(ServerAuthErrorFrameSchema.safeParse(frame).success).toBe(true);
		expect(ServerFrameSchema.safeParse(frame).success).toBe(true);
		expect(ServerFrameSchema.safeParse({ ...frame, code: "internal" }).success).toBe(false);
	});

	test("includes unauthorized in protocol error codes", () => {
		expect(ErrorCodeSchema.safeParse("unauthorized").success).toBe(true);
	});
});

describe("frames", () => {
	test("PC frames accept only typed operations on absolute drive paths", () => {
		const ref = { sessionId: "s1", grantId: crypto.randomUUID() };
		const request = {
			kind: "pc-run-request",
			requestId: crypto.randomUUID(),
			...ref,
			operation: {
				op: "shell",
				command: "winget --version",
				cwd: "C:\\Users\\you",
				timeoutMs: 60_000,
			},
		};
		expect(ServerFrameSchema.safeParse(request).success).toBe(true);
		for (const cwd of ["Users\\you", "\\\\server\\share", "/home/you"])
			expect(
				ServerFrameSchema.safeParse({ ...request, operation: { ...request.operation, cwd } })
					.success,
			).toBe(false);
		expect(
			ServerFrameSchema.safeParse({ ...request, operation: { op: "delete", path: "C:\\x" } })
				.success,
		).toBe(false);
		const reply = { command: "resolvePcRun", requestId: request.requestId };
		expect(
			ClientCommandSchema.safeParse({ ...reply, result: { status: "no-grant" } }).success,
		).toBe(true);
		expect(
			ClientCommandSchema.safeParse({
				...reply,
				result: { status: "ok", op: "write", bytes: 3, extra: 1 },
			}).success,
		).toBe(false);
	});

	test("only Code sessions can run on a PC", () => {
		const target = { kind: "pc", deviceId: "d1", deviceName: "My-PC", cwd: "C:\\Users\\you" };
		expect(ClientCommandSchema.safeParse({ command: "newSession", target }).success).toBe(true);
		expect(
			ClientCommandSchema.safeParse({ command: "newSession", target, experience: "chat" }).success,
		).toBe(false);
	});

	test("only a chat can be started in a project", () => {
		const input = { command: "newSession", cwd: "/work", projectId: "p" };
		expect(ClientCommandSchema.safeParse({ ...input, experience: "chat" }).success).toBe(true);
		expect(ClientCommandSchema.safeParse(input).success).toBe(false);
	});

	test("a session-event frame carries its sessionId for routing", () => {
		const frame = ServerFrameSchema.parse({
			kind: "session-event",
			sessionId: "s1",
			revision: "revision-1",
			sequence: 1,
			event: {
				type: "part.delta",
				messageId: messageId(1),
				contentIndex: 0,
				channel: "text",
				delta: "hel",
			},
		});
		expect(frame.kind).toBe("session-event");
	});
	test("a session-sync frame carries the authoritative cursor", () => {
		const frame = ServerFrameSchema.parse({
			kind: "session-sync",
			sessionId: "s1",
			revision: "revision-1",
			sequence: 3,
			replayFromSequence: 4,
			resetRequired: true,
		});
		expect(frame).toMatchObject({
			kind: "session-sync",
			sessionId: "s1",
			revision: "revision-1",
			sequence: 3,
			replayFromSequence: 4,
			resetRequired: true,
		});
	});

	test("an error frame carries a code, not just text", () => {
		const frame = ServerFrameSchema.parse({
			kind: "error",
			id: "req-1",
			error: { code: "stale_cursor", message: "cursor no longer matches", retryable: true },
		});
		expect(frame.kind).toBe("error");
		if (frame.kind === "error") expect(frame.error.code).toBe("stale_cursor");
	});

	test("an error frame without an error object is rejected", () => {
		expect(ServerFrameSchema.safeParse({ kind: "error", id: "req-1" }).success).toBe(false);
	});

	test("success and failure are distinct kinds, so the union stays discriminated", () => {
		const ok = ServerFrameSchema.parse({ kind: "result", id: "req-1", data: { fine: true } });
		expect(ok.kind).toBe("result");
	});

	test("a client frame requires a non-empty request id", () => {
		const command = { command: "abort", sessionId: "s1" };
		expect(ClientFrameSchema.safeParse({ id: "", payload: command }).success).toBe(false);
		expect(ClientFrameSchema.safeParse({ id: "req-1", payload: command }).success).toBe(true);
	});
	test("accepts the shared archive command and event", () => {
		const command = {
			command: "setSessionArchived",
			sessionId: "s1",
			archived: true,
		} as const;
		expect(ClientFrameSchema.parse({ id: "archive", payload: command }).payload).toEqual(command);
		expect(
			ServerFrameSchema.safeParse({
				kind: "global-event",
				event: { type: "session.archive.changed", sessionId: "s1", archived: true },
			}).success,
		).toBe(true);
	});

	test("accepts synced session folders", () => {
		const folders = [{ id: "f1", name: "Plans", experience: "code" as const, sessionIds: ["s1"] }];
		const command = { command: "setSessionFolders", folders } as const;
		const event = { type: "session.folders.changed", folders } as const;
		expect(ClientFrameSchema.parse({ id: "folders", payload: command }).payload).toEqual(command);
		expect(ServerFrameSchema.parse({ kind: "global-event", event })).toEqual({
			kind: "global-event",
			event,
		});
	});

	test("accepts a guarded subscribe request", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "req-guarded",
				payload: { command: "subscribe", sessionId: "s1", onlyIfRunning: true },
			}).success,
		).toBe(true);
	});

	test("reject an unknown command", () => {
		expect(
			ClientFrameSchema.safeParse({ id: "req-1", payload: { command: "rmRf", sessionId: "s1" } })
				.success,
		).toBe(false);
	});

	test("prompt rejects empty text", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "r",
				payload: { command: "prompt", sessionId: "s1", text: "" },
			}).success,
		).toBe(false);
	});
	test("a terminal event frame carries its terminal id for routing", () => {
		const frame = ServerFrameSchema.parse({
			kind: "terminal-event",
			terminalId: "00000000-0000-4000-8000-000000000001",
			event: { type: "terminal.output", data: "hello" },
		});
		expect(frame.kind).toBe("terminal-event");
	});

	test("terminal commands enforce geometry, input, and terminal id bounds", () => {
		expect(
			ClientFrameSchema.safeParse({
				id: "terminal-open",
				payload: { command: "openTerminal", sessionId: "s1", cols: 0, rows: 24 },
			}).success,
		).toBe(false);
		expect(
			ClientFrameSchema.safeParse({
				id: "terminal-input",
				payload: {
					command: "terminalInput",
					terminalId: "00000000-0000-4000-8000-000000000001",
					data: "x".repeat(TERMINAL_MAX_INPUT_BYTES + 1),
				},
			}).success,
		).toBe(false);
		expect(
			ClientFrameSchema.safeParse({
				id: "terminal-attach",
				payload: {
					command: "attachTerminal",
					terminalId: "not-a-uuid",
					cols: 80,
					rows: 24,
				},
			}).success,
		).toBe(false);
	});

	test("terminal info rejects a zero tab index", () => {
		expect(
			TerminalInfoSchema.safeParse({
				id: "00000000-0000-4000-8000-000000000001",
				sessionId: "s1",
				index: 0,
				cwd: "/tmp",
				shell: "/bin/sh",
				cols: 80,
				rows: 24,
				createdAt: 0,
				attached: false,
				exited: false,
			}).success,
		).toBe(false);
	});
});

describe("errors", () => {
	test("MicaError carries its code onto the wire", () => {
		const error = new MicaError("session_busy", "mid-change", { retryable: true });
		expect(error.toProtocol()).toEqual({
			code: "session_busy",
			message: "mid-change",
			retryable: true,
		});
	});

	test("an unknown throw becomes internal rather than a guessed code", () => {
		expect(toProtocolError(new Error("boom")).code).toBe("internal");
		expect(toProtocolError("boom").code).toBe("internal");
	});

	test("a MicaError survives toProtocolError unchanged", () => {
		const error = new MicaError("capacity_exhausted", "too many children");
		expect(toProtocolError(error)).toEqual({
			code: "capacity_exhausted",
			message: "too many children",
			retryable: false,
		});
	});
});

describe("file status event", () => {
	test("accepts written and deleted changes with explicit clears", () => {
		const event = SessionEventSchema.parse({
			type: "files.status",
			changes: [
				{ path: "src/new.ts", status: "written" },
				{ path: "src/old.ts", status: "deleted" },
			],
			cleared: ["src/old.ts"],
		});
		expect(event).toEqual({
			type: "files.status",
			changes: [
				{ path: "src/new.ts", status: "written" },
				{ path: "src/old.ts", status: "deleted" },
			],
			cleared: ["src/old.ts"],
		});
	});

	test("remains valid inside a session frame", () => {
		expect(
			ServerFrameSchema.safeParse({
				kind: "session-event",
				sessionId: "s1",
				revision: "revision-1",
				sequence: 1,
				event: { type: "files.status", changes: [], cleared: [] },
			}).success,
		).toBe(true);
	});
});

describe("compaction events", () => {
	test("carries the reason a compaction started", () => {
		expect(SessionEventSchema.parse({ type: "compaction.start", reason: "threshold" })).toEqual({
			type: "compaction.start",
			reason: "threshold",
		});
	});

	test("accepts our own idle trigger alongside base Pi's reasons", () => {
		expect(SessionEventSchema.safeParse({ type: "compaction.start", reason: "idle" }).success).toBe(
			true,
		);
		expect(
			SessionEventSchema.safeParse({ type: "compaction.start", reason: "whenever" }).success,
		).toBe(false);
	});

	test("separates a cancelled compaction from a failed one", () => {
		const aborted = SessionEventSchema.parse({
			type: "compaction.end",
			reason: "manual",
			aborted: true,
		});
		expect(aborted).toEqual({ type: "compaction.end", reason: "manual", aborted: true });
		const failed = SessionEventSchema.parse({
			type: "compaction.end",
			reason: "overflow",
			aborted: false,
			errorMessage: "the summariser refused",
		});
		expect(failed).toMatchObject({ aborted: false, errorMessage: "the summariser refused" });
	});

	test("reports the method that claimed a successful compaction", () => {
		expect(
			SessionEventSchema.parse({
				type: "compaction.end",
				reason: "threshold",
				aborted: false,
				method: "snapcompact",
			}),
		).toMatchObject({ method: "snapcompact" });
	});
});

test("directory settings require cwd for Code but not Chat", () => {
	for (const command of ["getSettingsForDirectory", "setSettingForDirectory"]) {
		const input = { command, scope: "project", key: "steeringMode", value: "all" };
		expect(ClientCommandSchema.safeParse(input).success).toBe(false);
		expect(ClientCommandSchema.safeParse({ ...input, cwd: "/work" }).success).toBe(true);
		expect(ClientCommandSchema.safeParse({ ...input, experience: "chat" }).success).toBe(true);
	}
});

test("MCP configuration supports shared Chat context without a conversation or directory", () => {
	for (const input of [
		{ command: "getMcpInventory" },
		{ command: "previewMcpImport", scope: "global", source: { kind: "paste", text: "{}" } },
		{
			command: "unlinkMcpSource",
			scope: "global",
			expectedRevision: "rev",
			source: { path: "/mcp.json" },
		},
		{
			command: "saveMcpOverride",
			scope: "global",
			expectedRevision: "rev",
			name: "shared",
			patch: {},
		},
		{ command: "resetMcpOverride", scope: "global", expectedRevision: "rev", name: "shared" },
		{ command: "applyMcpConfig", sessionId: "chat" },
		{ command: "checkMcpServer", name: "shared", revision: "rev" },
		{ command: "startMcpAuth", name: "shared", revision: "rev" },
	]) {
		expect(ClientCommandSchema.safeParse(input).success).toBe(false);
		expect(ClientCommandSchema.safeParse({ ...input, cwd: "/work" }).success).toBe(true);
		expect(ClientCommandSchema.safeParse({ ...input, experience: "chat" }).success).toBe(true);
		if ("scope" in input)
			expect(
				ClientCommandSchema.safeParse({ ...input, experience: "chat", scope: "project" }).success,
			).toBe(false);
	}
});
