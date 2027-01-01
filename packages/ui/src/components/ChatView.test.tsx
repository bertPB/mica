import { describe, expect, test } from "bun:test";
import type { ChatMessage, SessionState } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { emptyTimeline } from "../lib/timeline.ts";
import { chatVisibleMessages } from "../lib/transcript-search.ts";
import { ChatView, nestedRevealForStack } from "./ChatView.tsx";
import { MessageView } from "./MessageView.tsx";

const working = {
	workflowRuns: {
		wf: {
			id: "wf",
			name: "Active work smoke",
			status: "running",
			recovery: "live",
			childAgentIds: [],
			startedAt: 10_000,
		},
	},
} as unknown as SessionState;

function props(overrides: Partial<Parameters<typeof ChatView>[0]> = {}) {
	return {
		sessionId: "session-a",
		timeline: emptyTimeline(),
		compactedMessages: [],
		state: undefined,
		persistedModel: undefined,
		error: undefined,
		sessionLoadState: "ready" as const,
		pending: false,
		historyLoaded: true,
		outgoing: [],
		queued: [],
		ask: null,
		onAnswerAsk: () => undefined,
		onChatAboutAsk: () => undefined,
		onSend: () => undefined,
		onAbort: () => undefined,
		onDismissError: () => undefined,
		extensionNotices: [],
		onDismissExtensionNotices: () => undefined,
		consumeRestoredDraft: () => null,
		hasOlder: false,
		loadingOlder: false,
		onLoadOlder: async () => undefined,
		onReload: async () => undefined,
		onResolveApproval: () => undefined,
		onDecideProjectTrust: async () => undefined,
		models: [],
		modelLoadState: "idle" as const,
		modelSwitching: false,
		onLoadModels: () => undefined,
		onOpenProviders: () => undefined,
		onPickModel: () => undefined,
		onSteer: () => undefined,
		onFollowUp: () => undefined,
		commands: [],
		onLoadCommands: () => undefined,
		onFetchSubagentTranscript: async () => ({
			sessionFile: "",
			nextByte: 0,
			reset: false,
			messages: [],
		}),
		...overrides,
	};
}

test("an idle session shows its persisted model before the catalog loads", () => {
	const model = { provider: "openai-codex", id: "gpt-6.1-sol" };
	const timeline = emptyTimeline();
	timeline.modelChanges = [
		{ id: "model-1", actor: "you", to: model, timestamp: 1, thinkingLevel: "low" },
	];
	const html = renderToStaticMarkup(<ChatView {...props({ persistedModel: model, timeline })} />);
	expect(html).toContain('aria-label="Model GPT 6.1 Sol, effort low"');
});

test("asks whether to trust the repository, naming it and what would load", () => {
	const state = {
		projectTrust: {
			repository: "/work/acme",
			parts: [
				{ kind: "extensions", items: [{ name: "own.ts" }], more: 4 },
				{ kind: "mcpServers", items: [{ name: "docs", runs: "npx docs-mcp" }] },
			],
		},
	} as unknown as SessionState;
	const html = renderToStaticMarkup(<ChatView {...props({ state })} />);
	for (const text of ["/work/acme", "own.ts", "4 more", "docs", "npx docs-mcp"])
		expect(html).toContain(text);
	expect(html).toContain(">Trust repository</button>");
	expect(html).toContain(">Don’t trust</button>");
	expect(renderToStaticMarkup(<ChatView {...props()} />)).not.toContain("Trust repository");
});

describe("nested helper source navigation", () => {
	test("returns to the enclosing helper and keeps that modal on the stack", () => {
		const parent = {
			id: "parent",
			toolCallId: "call-parent",
			state: "running",
			background: false,
		} as const;
		const child = {
			id: "child",
			toolCallId: "call-child",
			state: "running",
			background: false,
		} as const;
		const routed = nestedRevealForStack([parent, child], "call-child");

		expect(routed).toEqual({
			stack: [parent],
			runId: "parent",
			toolCallId: "call-child",
		});
		expect(nestedRevealForStack([parent], "call-parent")).toBeUndefined();
	});
});

describe("a message omp has not repeated back yet", () => {
	test("gets the same bubble a sent message gets without a sending note", () => {
		const html = renderToStaticMarkup(
			<ChatView {...props({ outgoing: [{ text: "on its way", images: [], files: [] }] })} />,
		);

		expect(html).toContain("message-view--user");
		expect(html).not.toContain("message-view--queued");
		expect(html).toContain("message-view__user-bubble");
		expect(html).toContain("on its way");
		expect(html).not.toContain("sending…");
	});

	test("parses Markdown in a pending user message", () => {
		const html = renderToStaticMarkup(
			<ChatView {...props({ outgoing: [{ text: "**on its way**", images: [], files: [] }] })} />,
		);

		expect(html).toContain("<strong>on its way</strong>");
		expect(html).not.toContain("**on its way**");
	});

	test("draws every queued message below the running turn", () => {
		const html = renderToStaticMarkup(
			<ChatView
				{...props({
					queued: [
						{ text: "run the tests", images: [], files: [], localId: "q0" },
						{ text: "then commit", images: [], files: [], localId: "q1" },
					],
				})}
			/>,
		);

		expect(html).toContain("run the tests");
		expect(html).toContain("then commit");
		expect(html.match(/message-view--queued/g) ?? []).toHaveLength(2);
		expect(html.match(/message-view__queued-tag/g) ?? []).toHaveLength(2);
		expect(html.indexOf("run the tests")).toBeLessThan(html.indexOf("then commit"));
	});
});

describe("live activity", () => {
	test("says what a running turn is doing, and nothing when idle", () => {
		const streaming = emptyTimeline();
		streaming.streaming = true;
		streaming.order = ["msg:1"];
		streaming.byId["msg:1"] = {
			id: "msg:1",
			index: 1,
			timestamp: 1,
			role: "user",
			content: [{ type: "text", text: "go" }],
		};
		const starting = renderToStaticMarkup(
			<ChatView {...props({ outgoing: [{ text: "on its way", images: [], files: [] }] })} />,
		);
		const working = renderToStaticMarkup(<ChatView {...props({ timeline: streaming })} />);

		for (const html of [starting, working]) {
			expect(html).toContain('class="live-row" role="status"');
		}
		expect(starting).toContain("Starting the agent");
		expect(working).toContain("Thinking");

		const idle = renderToStaticMarkup(<ChatView {...props()} />);
		expect(idle).not.toContain("live-row");
	});
});

describe("ChatView active work integration", () => {
	test("does not render another session's active work when no session is selected", () => {
		const html = renderToStaticMarkup(<ChatView {...props({ sessionId: null, state: working })} />);

		expect(html).toContain("Pick a session to get started.");
		expect(html).not.toContain("active-work");
	});

	test("places Active Work outside the reader, above the reply box", () => {
		const html = renderToStaticMarkup(<ChatView {...props({ state: working })} />);

		const reader = html.indexOf('class="chat-view__reader"');
		const bottomBar = html.indexOf('class="chat-view__bottom-bar"');
		const activeWork = html.indexOf('class="active-work"');
		const composer = html.indexOf('class="chat-view__composer"');
		expect(reader).toBeGreaterThanOrEqual(0);
		expect(bottomBar).toBeGreaterThan(reader);
		expect(activeWork).toBeGreaterThan(bottomBar);
		expect(activeWork).toBeLessThan(composer);
		expect(html).toContain("<b>Active work smoke</b>");
	});

	test("continues rendering approval cards in the reader", () => {
		const timeline = emptyTimeline();
		timeline.approvals = [
			{
				approvalId: "approval-1",
				toolName: "bash",
				input: { command: "printf approved" },
				expiresAt: Date.now() + 30_000,
			},
		];
		const html = renderToStaticMarkup(<ChatView {...props({ timeline, experience: "chat" })} />);

		expect(html).toContain('class="approval-card"');
		expect(html).toContain("printf approved");
		expect(html).toContain(">Allow</button>");
		expect(html).toContain(">Deny</button>");
	});
});

describe("compacted history", () => {
	test("renders before active messages in the same transcript", () => {
		const timeline = emptyTimeline();
		const live: ChatMessage = {
			role: "assistant",
			id: "msg:4",
			index: 4,
			timestamp: 4_000,
			provider: "anthropic",
			model: "claude-sonnet-5",
			content: [{ type: "text", text: "active answer" }],
		};
		timeline.order.push(live.id);
		timeline.byId[live.id] = live;
		const compactedMessages: ChatMessage[] = [
			{
				role: "user",
				id: "compacted:0",
				index: 0,
				timestamp: 1_000,
				content: [{ type: "text", text: "old question" }],
			},
			{
				role: "assistant",
				id: "compacted:1",
				index: 1,
				timestamp: 2_000,
				provider: "anthropic",
				model: "claude-sonnet-5",
				content: [{ type: "text", text: "old answer" }],
			},
		];

		const html = renderToStaticMarkup(<ChatView {...props({ timeline, compactedMessages })} />);

		// The stack of strips stands before the conversation and is drawn over it.
		const turns = html.slice(html.indexOf("chat-view__turns"));
		expect(turns.indexOf("old question")).toBeLessThan(turns.indexOf("old answer"));
		expect(turns.indexOf("old answer")).toBeLessThan(turns.indexOf("active answer"));
		expect(html.match(/chat-view__reading-column/g) ?? []).toHaveLength(1);
	});

	/*
	 * The turn straight after a compaction is in both halves: on disk, so the
	 * compacted page carries it, and in the live timeline, which has not been re-read.
	 */
	test("draws a turn held by both halves once", () => {
		const timeline = emptyTimeline();
		const question: ChatMessage = {
			role: "user",
			id: "msg:10",
			index: 10,
			timestamp: 10_000,
			content: [{ type: "text", text: "hi" }],
		};
		const answer: ChatMessage = {
			role: "assistant",
			id: "msg:11",
			index: 11,
			timestamp: 11_000,
			provider: "anthropic",
			model: "claude-sonnet-5",
			content: [{ type: "text", text: "the one answer" }],
		};
		for (const message of [question, answer]) {
			timeline.order.push(message.id);
			timeline.byId[message.id] = message;
		}
		// The same two entries, as the compacted page read them back off disk.
		const compactedMessages: ChatMessage[] = [
			{
				role: "user",
				id: "compacted:9",
				index: 9,
				timestamp: 9_000,
				content: [{ type: "text", text: "older question" }],
			},
			question,
			answer,
		];

		const html = renderToStaticMarkup(<ChatView {...props({ timeline, compactedMessages })} />);

		expect(html.match(/the one answer/g) ?? []).toHaveLength(1);
		expect(html.match(/>hi</g) ?? []).toHaveLength(1);
		// The half that keeps updating is the one kept, so it still renders last.
		expect(html.indexOf("older question")).toBeLessThan(html.indexOf("the one answer"));
	});
});

describe("the notices over the reader", () => {
	/* A readable transcript needs no line saying the socket is busy behind it. */
	test("says nothing about connecting over a transcript that is already readable", () => {
		const timeline = emptyTimeline();
		const message: ChatMessage = {
			role: "user",
			id: "msg:1",
			index: 1,
			timestamp: 1_000,
			content: [{ type: "text", text: "still here" }],
		};
		timeline.order.push(message.id);
		timeline.byId[message.id] = message;

		const withMessages = renderToStaticMarkup(
			<ChatView {...props({ timeline, sessionLoadState: "connecting" })} />,
		);
		expect(withMessages).not.toContain('aria-label="Connecting to agent"');

		// With nothing to read, waiting is the whole screen and the mark is what says so.
		const empty = renderToStaticMarkup(
			<ChatView {...props({ timeline: emptyTimeline(), sessionLoadState: "connecting" })} />,
		);
		expect(empty).toContain('aria-label="Connecting to agent"');
	});
});

describe("subagent notices", () => {
	const notice = (customType: string, display: boolean): ChatMessage => ({
		role: "custom",
		id: "msg:notice",
		index: 1,
		timestamp: 1_000,
		customType,
		display,
		details: {
			id: "agent-1",
			description: "Parser worker",
			status: "completed",
			toolUses: 3,
			turnCount: 2,
			totalTokens: 120,
			totalCost: 0.0123,
			durationMs: 2_000,
			resultPreview: "Parser is clean.",
		},
		content: [{ type: "text", text: "extension payload" }],
	});

	function withMessage(message: ChatMessage): string {
		const timeline = emptyTimeline();
		timeline.order.push(message.id);
		timeline.byId[message.id] = message;
		return renderToStaticMarkup(<ChatView {...props({ timeline })} />);
	}

	test("renders a finished helper notice as one line that opens its transcript", () => {
		const html = withMessage(notice("subagent-notification", true));
		expect(html).toContain("Helper finished");
		expect(html).toContain("Parser worker");
		expect(html).toContain('class="work-row__time">2s<');
		expect(html).toContain('<button type="button" class="work-row"');
		expect(html).not.toContain("Parser is clean.");
		expect(html).not.toContain("120 tokens");
	});

	test("renders nothing for an unknown or hidden custom message", () => {
		const html = withMessage(notice("other-extension", true));
		expect(html).not.toContain("extension payload");
		expect(html).not.toContain("Parser worker");
		expect(withMessage(notice("subagent-notification", false))).not.toContain("Parser worker");
	});
});

describe("empty transcript messages", () => {
	test("draws no row for an empty assistant message and keeps the run around it whole", () => {
		const step = (index: number, content: ChatMessage["content"]): ChatMessage => ({
			role: "assistant",
			id: `msg:${index}`,
			index,
			timestamp: index * 1_000,
			model: "gpt-5.6-sol",
			content,
		});
		const timeline = emptyTimeline();
		for (const message of [
			step(1, [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }]),
			step(2, []),
			step(3, [{ type: "toolCall", id: "call_2", name: "read", arguments: {} }]),
		]) {
			timeline.order.push(message.id);
			timeline.byId[message.id] = message;
		}
		const html = renderToStaticMarkup(<ChatView {...props({ timeline })} />);

		expect(html.match(/turn-fold__row/g) ?? []).toHaveLength(1);
		expect(html).not.toContain('data-message-id="msg:2"');
	});
	test("shows errors on empty assistant messages", () => {
		const message: ChatMessage = {
			role: "assistant",
			id: "msg:failed-empty",
			index: 1,
			timestamp: 1_000,
			model: "gpt-5.6-sol",
			content: [],
			errorMessage: "Provider overloaded",
			errorStatus: 503,
		};
		const html = renderToStaticMarkup(<MessageView message={message} tools={{}} />);

		expect(html).toContain("Provider overloaded");
		expect(html).toContain("(503)");
		expect(html).not.toContain("…");
	});
});

describe("ChatView transcript folding", () => {
	test("draws one row for a run of calls, without its cost", () => {
		const timeline = emptyTimeline();
		const messages: ChatMessage[] = [
			{
				role: "user",
				id: "msg:1",
				index: 1,
				timestamp: 1_000,
				content: [{ type: "text", text: "check the types" }],
			},
			{
				role: "assistant",
				id: "msg:2",
				index: 2,
				timestamp: 2_000,
				model: "gpt-5.6-sol",
				content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
			},
			{
				role: "toolResult",
				id: "msg:3",
				index: 3,
				timestamp: 2_400,
				toolCallId: "call_1",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "contents" }],
			},
			{
				role: "assistant",
				id: "msg:4",
				index: 4,
				timestamp: 3_000,
				model: "gpt-5.6-sol",
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
				content: [{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "tsc" } }],
			},
			{
				role: "toolResult",
				id: "msg:5",
				index: 5,
				timestamp: 6_000,
				toolCallId: "call_2",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "ok" }],
			},
		];
		for (const message of messages) {
			timeline.order.push(message.id);
			timeline.byId[message.id] = message;
		}
		timeline.tools.call_1 = {
			toolCallId: "call_1",
			toolName: "read",
			arguments: { path: "a.ts" },
			status: "ok",
			output: "contents",
		};
		timeline.tools.call_2 = {
			toolCallId: "call_2",
			toolName: "bash",
			arguments: { command: "tsc" },
			status: "ok",
			output: "ok",
		};

		const html = renderToStaticMarkup(<ChatView {...props({ timeline })} />);

		// One row for the whole run, not one card per call.
		expect(html.match(/turn-fold__row/g) ?? []).toHaveLength(1);
		// No card of its own for any call: `machinery-row__details` is what a card adds.
		expect(html).not.toContain("machinery-row__details");
		expect(html).toContain("Ran tsc");
		expect(html).toContain('class="work-row__time">4s<');
		expect(html).not.toContain("15 tokens");

		expect(html).toContain("No final reply was received for the last turn.");
		expect(html).toContain("Reload session");
	});

	test("folds a call the agent made in the same message as its sentence", () => {
		const timeline = emptyTimeline();
		const messages: ChatMessage[] = [
			{
				role: "user",
				id: "msg:1",
				index: 1,
				timestamp: 1_000,
				content: [{ type: "text", text: "fix it" }],
			},
			{
				role: "assistant",
				id: "msg:2",
				index: 2,
				timestamp: 2_000,
				model: "gpt-5.6-sol",
				content: [
					{ type: "text", text: "Now the fix." },
					{ type: "toolCall", id: "call_1", name: "edit", arguments: { path: "a.ts" } },
				],
			},
			{
				role: "toolResult",
				id: "msg:3",
				index: 3,
				timestamp: 2_800,
				toolCallId: "call_1",
				toolName: "edit",
				isError: false,
				content: [{ type: "text", text: "patched" }],
			},
			{
				role: "assistant",
				id: "msg:4",
				index: 4,
				timestamp: 3_000,
				model: "gpt-5.6-sol",
				content: [{ type: "toolCall", id: "call_2", name: "bash", arguments: { command: "tsc" } }],
			},
			{
				role: "toolResult",
				id: "msg:5",
				index: 5,
				timestamp: 5_000,
				toolCallId: "call_2",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "ok" }],
			},
		];
		for (const message of messages) {
			timeline.order.push(message.id);
			timeline.byId[message.id] = message;
		}
		timeline.tools.call_1 = {
			toolCallId: "call_1",
			toolName: "edit",
			arguments: { path: "a.ts" },
			status: "ok",
			output: "patched",
		};
		timeline.tools.call_2 = {
			toolCallId: "call_2",
			toolName: "bash",
			arguments: { command: "tsc" },
			status: "ok",
			output: "ok",
		};

		const html = renderToStaticMarkup(<ChatView {...props({ timeline })} />);

		// The sentence is read, and both calls are in the one row under it.
		expect(html).toContain("Now the fix.");
		expect(html.match(/turn-fold__row/g) ?? []).toHaveLength(1);
		expect(html).not.toContain("machinery-row__details");
		expect(html).toContain("Edited a.ts");
		expect(html).toContain('class="work-row__time">3s<');
	});

	test("does not show the recovery state after a final assistant reply", () => {
		const timeline = emptyTimeline();
		const messages: ChatMessage[] = [
			{
				role: "user",
				id: "msg:1",
				index: 1,
				timestamp: 1_000,
				content: [{ type: "text", text: "fix it" }],
			},
			{
				role: "assistant",
				id: "msg:2",
				index: 2,
				timestamp: 2_000,
				model: "gpt-5.6-sol",
				content: [{ type: "toolCall", id: "call_1", name: "edit", arguments: { path: "a.ts" } }],
			},
			{
				role: "toolResult",
				id: "msg:3",
				index: 3,
				timestamp: 2_800,
				toolCallId: "call_1",
				toolName: "edit",
				isError: false,
				content: [{ type: "text", text: "patched" }],
			},
			{
				role: "assistant",
				id: "msg:4",
				index: 4,
				timestamp: 3_000,
				model: "gpt-5.6-sol",
				content: [{ type: "text", text: "Done." }],
			},
		];
		for (const message of messages) {
			timeline.order.push(message.id);
			timeline.byId[message.id] = message;
		}
		timeline.tools.call_1 = {
			toolCallId: "call_1",
			toolName: "edit",
			arguments: { path: "a.ts" },
			status: "ok",
			output: "patched",
		};

		const html = renderToStaticMarkup(<ChatView {...props({ timeline })} />);

		expect(html).toContain("Done.");
		expect(html).not.toContain("No final reply was received for the last turn.");
	});
});

/*
 * Without these, a command that reports something reports it to nobody: `/mcp` runs,
 * gathers the status it was asked for, and the reader sees an unchanged screen.
 */
describe("ChatView extension notices", () => {
	const notice = (id: string, message: string, level: "info" | "warning" | "error", at = 0) => ({
		id,
		message,
		level,
		at,
	});

	test("shows what a command reported", () => {
		const html = renderToStaticMarkup(
			<ChatView
				{...props({
					extensionNotices: [
						notice("1", "github: connected", "info"),
						notice("2", "linear: not initialized", "error"),
					],
				})}
			/>,
		);

		expect(html).toContain("github: connected");
		expect(html).toContain("linear: not initialized");
	});

	test("draws each at the weight it was sent with", () => {
		const html = renderToStaticMarkup(
			<ChatView
				{...props({
					extensionNotices: [
						notice("1", "all good", "info", 0),
						notice("2", "left unanswered", "warning", 1000),
						notice("3", "not initialized", "error", 2000),
					],
				})}
			/>,
		);

		expect(html).toContain('data-level="info"');
		expect(html).toContain('data-level="warning"');
		expect(html).toContain('data-level="error"');
	});

	test("a session error is a toast", () => {
		const html = renderToStaticMarkup(
			<ChatView
				{...props({
					error: { code: "agent_unavailable", message: "child exited", retryable: true },
				})}
			/>,
		);

		expect(html).toContain('data-level="error"');
		expect(html).toContain("child exited");
	});

	test("says nothing when no command has reported", () => {
		const html = renderToStaticMarkup(<ChatView {...props({ extensionNotices: [] })} />);

		expect(html).not.toContain("toast-stack");
	});
});

test("search navigation renders only its resolved window and keeps another branch read-only", () => {
	const message: ChatMessage = {
		id: "compacted:90",
		index: 90,
		timestamp: 0,
		role: "user",
		content: [{ type: "text", text: "Archived branch decision" }],
	};
	const html = renderToStaticMarkup(
		<ChatView
			{...props({
				resolvedHistory: {
					anchor: { sessionId: "session-a", entryId: "old-entry", projection: 0 },
					leafId: "other-branch",
					onSelectedBranch: false,
					compacted: true,
					messageIds: [message.id],
					page: {
						messages: [message],
						totalMessages: 1,
						hasOlder: true,
						cursor: { leafId: "other-branch", version: "v1", compacted: true },
						anchors: [],
					},
				},
			})}
		/>,
	);
	expect(html).toContain("Archived branch decision");
	expect(html).toContain("Read-only history of another branch");
	expect(html).toContain('data-message-id="compacted:90"');
	expect(html).not.toContain("session-composer");
});

describe("Chat transcript projection", () => {
	const assistant: ChatMessage = {
		id: "reply",
		index: 1,
		timestamp: 1,
		role: "assistant",
		content: [
			{ type: "text", text: "I can discuss tools normally." },
			{ type: "toolCall", id: "browse", name: "browser_snapshot", arguments: {} },
		],
	};
	const result: ChatMessage = {
		id: "result",
		index: 2,
		timestamp: 2,
		role: "toolResult",
		toolCallId: "browse",
		toolName: "browser_snapshot",
		isError: false,
		content: [{ type: "text", text: "private browser output" }],
	};
	test("retains prose and errors, without cards or empty tool-only messages", () => {
		const render = (message: ChatMessage) =>
			chatVisibleMessages([message])
				.map((visible) =>
					renderToStaticMarkup(<MessageView experience="chat" message={visible} tools={{}} />),
				)
				.join("");
		expect(render(assistant)).toContain("I can discuss tools normally.");
		expect(render(assistant)).not.toContain("machinery-row");
		expect(render(result)).toBe("");
		expect(render({ ...assistant, content: [assistant.content[1]!] })).toBe("");
		expect(render({ ...assistant, content: [], errorMessage: "Provider failed" })).toContain(
			"Provider failed",
		);
		expect(render({ ...assistant, content: [], stopReason: "aborted" })).toContain("Interrupted");
		expect(renderToStaticMarkup(<MessageView message={result} tools={{}} />)).toContain(
			"private browser output",
		);
	});
	test("tool-only assistant outcomes remain visible in ChatView", () => {
		for (const outcome of [
			{ errorMessage: "Provider failed" },
			{ stopReason: "aborted" as const },
		]) {
			const timeline = emptyTimeline();
			timeline.order = [assistant.id];
			timeline.byId[assistant.id] = { ...assistant, content: [assistant.content[1]!], ...outcome };
			const html = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
			expect(html).toContain("errorMessage" in outcome ? "Provider failed" : "Interrupted");
			expect(html).not.toContain("tool-card");
		}
	});
	test("Chat retains missing final reply recovery without exposing the terminal tool", () => {
		const timeline = emptyTimeline();
		timeline.order = [assistant.id, result.id];
		timeline.byId = {
			[assistant.id]: { ...assistant, content: [assistant.content[1]!] },
			[result.id]: result,
		};
		timeline.tools.browse = {
			toolCallId: "browse",
			toolName: "browser_snapshot",
			arguments: {},
			status: "ok",
			output: "private browser output",
		};
		const html = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
		expect(html).toContain("No final reply was received for the last turn.");
		expect(html).toContain("Reload session");
		expect(html).not.toContain("private browser output");
		expect(html).not.toContain("tool-card");
	});
	test("shows one contextual live status and removes it when settled", () => {
		const timeline = emptyTimeline();
		timeline.order = ["ask", assistant.id];
		timeline.byId = {
			ask: {
				id: "ask",
				index: 0,
				timestamp: 0,
				role: "user",
				content: [{ type: "text", text: "Look it up" }],
			},
			[assistant.id]: assistant,
		};
		timeline.tools.browse = {
			toolCallId: "browse",
			toolName: "browser_snapshot",
			arguments: {},
			status: "running",
		};
		timeline.streaming = true;
		const live = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
		expect(live).toContain("Browsing");
		expect(live.match(/class="live-row"/g)).toHaveLength(1);
		expect(live).not.toContain("tool-card");
		timeline.byId[assistant.id] = {
			...assistant,
			content: [{ type: "toolCall", id: "browse", name: "", arguments: {} }],
		};
		const partial = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
		expect(partial).toContain("Browsing");
		timeline.order.push(result.id);
		timeline.byId[result.id] = result;
		const waiting = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
		expect(waiting).toContain("Thinking");
		expect(waiting).not.toContain("Browsing");
		expect(waiting).not.toContain("private browser output");
		timeline.order = [assistant.id, "next-user"];
		timeline.byId["next-user"] = {
			id: "next-user",
			index: 3,
			timestamp: 3,
			role: "user",
			content: [{ type: "text", text: "Next" }],
		};
		const next = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
		expect(next).not.toContain("Browsing");
		timeline.streaming = false;
		const settled = renderToStaticMarkup(<ChatView {...props({ experience: "chat", timeline })} />);
		expect(settled).not.toContain('class="live-row"');
	});
	test("history windows retain prose without revealing deferred results", () => {
		const html = renderToStaticMarkup(
			<ChatView
				{...props({
					experience: "chat",
					resolvedHistory: {
						anchor: { sessionId: "session-a", entryId: "old", projection: 0 },
						leafId: "branch",
						onSelectedBranch: true,
						compacted: false,
						messageIds: [result.id],
						page: {
							messages: [assistant, result],
							totalMessages: 2,
							hasOlder: false,
							cursor: { leafId: "branch", version: "v1", compacted: false },
							anchors: [],
						},
					},
				})}
			/>,
		);
		expect(html).toContain("I can discuss tools normally.");
		expect(html).not.toContain("private browser output");
		expect(html).not.toContain("tool-card");
	});
});
