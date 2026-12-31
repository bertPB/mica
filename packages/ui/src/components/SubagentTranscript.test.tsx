import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ChatMessage } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { GUI_SETTING_DEFAULTS, useGuiSettings } from "../lib/gui-settings.ts";
import type { SubagentRun } from "../lib/subagent-runs.ts";
import { type ToolActivity, toolsFromHistory } from "../lib/timeline.ts";
import { foldOpenStateForCallIds } from "../lib/turn-fold.ts";
import {
	emptyRecordMessage,
	mergeTranscriptSlice,
	mergeTranscriptSliceForGeneration,
	nextTranscriptReadGeneration,
	SubagentTranscript,
	SubagentTranscriptBody,
} from "./SubagentTranscript.tsx";

function run(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "helper-1",
		toolCallId: "harness|spawn-1",
		state: "completed",
		background: false,
		...overrides,
	};
}

function assistant(index: number, content: ChatMessage["content"]): ChatMessage {
	return {
		role: "assistant",
		id: `msg:${index}`,
		index,
		timestamp: index * 1_000,
		model: "model-a",
		content,
	};
}

function callPart(id: string, name = "read") {
	return { type: "toolCall" as const, id, name, arguments: { path: `${id}.txt` } };
}

function toolResult(index: number, callId: string): ChatMessage {
	return {
		role: "toolResult",
		id: `msg:${index}`,
		index,
		timestamp: index * 1_000,
		toolCallId: callId,
		toolName: "read",
		isError: false,
		content: [{ type: "text", text: `result for ${callId}` }],
	};
}

function body(
	messages: ChatMessage[],
	options: {
		tools?: Record<string, ToolActivity>;
		foldOpenChoices?: Record<string, boolean>;
		expandAll?: boolean;
		openStep?: string | null;
		revealCallId?: string;
		hideReasoning?: boolean;
		runs?: readonly SubagentRun[];
	} = {},
): string {
	const tools = options.tools ?? toolsFromHistory({}, messages);
	return renderToStaticMarkup(
		<SubagentTranscriptBody
			messages={messages}
			tools={tools}
			runs={options.runs ?? []}
			settled={new Set()}
			working={false}
			now={0}
			expandAll={options.expandAll ?? false}
			hideReasoning={options.hideReasoning ?? false}
			openStep={options.openStep}
			foldOpenChoices={options.foldOpenChoices ?? {}}
			revealCallId={options.revealCallId}
			onFoldOpenStateChange={() => undefined}
			onOpenStepChange={() => undefined}
			onOpenSubagent={() => undefined}
		/>,
	);
}

beforeEach(() => useGuiSettings.setState({ ...GUI_SETTING_DEFAULTS }));
afterEach(() => useGuiSettings.setState({ ...GUI_SETTING_DEFAULTS }));

describe("subagent transcript modal", () => {
	test("distinguishes a missing transcript file from an empty transcript", () => {
		expect(emptyRecordMessage(false, true, false)).toBe("The transcript file no longer exists.");
		expect(emptyRecordMessage(false, false, false)).toBe("No transcript messages were recorded.");
	});

	test("makes the task primary, keeps context secondary, and prints totals once", () => {
		const html = renderToStaticMarkup(
			<SubagentTranscript
				run={run({
					displayName: "branch scout",
					description: "Review the branch",
					type: "explore",
					modelName: "Sonnet",
					tags: ["worktree"],
					toolUses: 3,
					turnCount: 2,
					tokens: "7.3k token",
					totalTokens: 7_300,
					durationMs: 5_000,
					prompt: "Check the branch and report the risks.",
				})}
				onFetch={async () => ({ sessionFile: "", nextByte: 0, reset: false, messages: [] })}
				onClose={() => undefined}
				depth={0}
				onOpenSubagent={() => undefined}
				onRevealToolCall={() => undefined}
			/>,
		);

		expect(html).toContain(">Review the branch</strong>");
		expect(html).toContain("<dt>Agent</dt><dd>explore</dd>");
		expect(html).toContain("<dt>Model</dt><dd>Sonnet</dd>");
		expect(html).toContain("<dt>Tools</dt><dd>3</dd>");
		expect(html).toContain(">Brief</span>");
		expect(html).toContain("Check the branch and report the risks.");
		expect(html).not.toContain("7.3k token");
		expect(html.match(/5s/g) ?? []).toHaveLength(1);
		expect(html).toContain("Show in chat");
		expect(html).toContain('title="harness|spawn-1"');
	});

	test("replaces held messages on a reset and renumbers incremental slices", () => {
		const held = [assistant(0, [{ type: "text", text: "old" }])];
		const reset = {
			sessionFile: "",
			nextByte: 4,
			reset: true,
			messages: [assistant(0, [{ type: "text", text: "new baseline" }])],
		};
		const incremental = {
			sessionFile: "",
			nextByte: 8,
			reset: false,
			messages: [assistant(0, [{ type: "text", text: "tail" }])],
		};

		expect(mergeTranscriptSlice(held, reset)).toEqual(reset.messages);
		expect(mergeTranscriptSlice(held, incremental).map(({ id, index }) => [id, index])).toEqual([
			["msg:0", 0],
			["msg:1", 1],
		]);
		expect(mergeTranscriptSlice(held, { ...incremental, messages: [] })).toBe(held);
	});

	test("rejects a pending A read after an A to B to A switch", () => {
		const firstA = nextTranscriptReadGeneration({ id: "A" }, "A");
		const b = nextTranscriptReadGeneration(firstA, "B");
		const secondA = nextTranscriptReadGeneration(b, "A");
		const held = [assistant(0, [{ type: "text", text: "fresh A baseline" }])];
		const staleSlice = {
			sessionFile: "",
			nextByte: 99,
			reset: false,
			messages: [assistant(0, [{ type: "text", text: "stale A response" }])],
		};

		expect(nextTranscriptReadGeneration(secondA, "A")).toBe(secondA);
		expect(secondA).not.toBe(firstA);
		expect(mergeTranscriptSliceForGeneration(held, staleSlice, secondA, firstA)).toBe(held);
		expect(mergeTranscriptSliceForGeneration(held, staleSlice, secondA, secondA)).toHaveLength(2);
	});

	test("links a workflow child to its workflow source", () => {
		const html = renderToStaticMarkup(
			<SubagentTranscript
				run={run({
					toolCallId: undefined,
					workflowToolCallId: "call-workflow",
					workflowName: "Review batch",
				})}
				onFetch={async () => ({ sessionFile: "", nextByte: 0, reset: false, messages: [] })}
				onClose={() => undefined}
				depth={1}
				onOpenSubagent={() => undefined}
				onRevealToolCall={() => undefined}
			/>,
		);

		expect(html).toContain("Show in chat");
		expect(html).toContain('title="call-workflow"');
		expect(html).not.toContain("Review batch");
	});

	test("omits source navigation when there is no call target", () => {
		const html = renderToStaticMarkup(
			<SubagentTranscript
				run={run({ toolCallId: "" })}
				onFetch={async () => ({ sessionFile: "", nextByte: 0, reset: false, messages: [] })}
				onClose={() => undefined}
				depth={0}
				onOpenSubagent={() => undefined}
				onRevealToolCall={() => undefined}
			/>,
		);

		expect(html).not.toContain("subagent-transcript__parent-link");
	});

	test("uses the same run grouping as the main transcript and preserves prose between runs", () => {
		const messages = [
			assistant(0, [{ type: "text", text: "Before the first run." }, callPart("call-a")]),
			assistant(1, [callPart("call-b", "grep")]),
			toolResult(2, "call-a"),
			toolResult(3, "call-b"),
			assistant(4, [{ type: "text", text: "Prose between runs." }]),
			assistant(5, [callPart("call-c", "bash")]),
			toolResult(6, "call-c"),
			assistant(7, [{ type: "text", text: "After the second run." }]),
		];
		const html = body(messages);

		expect(html.match(/turn-fold__row/g) ?? []).toHaveLength(2);
		expect(html).toContain("Before the first run.");
		expect(html).toContain("Prose between runs.");
		expect(html).toContain("After the second run.");
		expect(html).not.toContain("result for call-a");
	});

	test("applies reasoning preferences when the transcript rerenders", () => {
		const messages: ChatMessage[] = [
			assistant(0, [{ type: "thinking", thinking: "private reasoning" }]),
			{
				role: "toolResult",
				id: "msg:1",
				index: 1,
				timestamp: 1_000,
				toolCallId: "orphan-call",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "standalone result" }],
			},
		];
		const options = { tools: {} };
		const visible = body(messages, { ...options, hideReasoning: false });
		const hidden = body(messages, { ...options, hideReasoning: true });

		expect(visible).toContain("private reasoning");
		expect(visible).not.toContain("message-view__tool-fold");
		expect(hidden).not.toContain("private reasoning");
		expect(hidden).toContain("standalone result");
	});

	test("reveals a requested nested tool call inside its fold and card", () => {
		const html = body(
			Array.from({ length: 8 }, (_, index) => assistant(index, [callPart(`call-${index}`)])),
			{ revealCallId: "call-7" },
		);

		expect(html).toContain('aria-expanded="true"');
		expect(html).toContain('data-tool-call-id="call-7"');
		expect(html).toContain('class="machinery-row__details" open=""');
	});

	test("preserves tool-card defaults until a step is explicitly chosen", () => {
		const messages = [assistant(0, [callPart("call-a")])];
		const groupOpen = { foldOpenChoices: { "call-a": true } };
		const defaults = body(messages, groupOpen);
		const explicitlyClosed = body(messages, { ...groupOpen, openStep: null });

		expect(defaults).toContain('class="machinery-row__details" open=""');
		expect(explicitlyClosed).toContain('class="machinery-row__details"');
		expect(explicitlyClosed).not.toContain('class="machinery-row__details" open=""');
	});

	test("keeps a manual fold choice when polling merges more calls into its run", () => {
		const first = assistant(0, [callPart("call-a")]);
		const choice = { "call-a": true };
		const before = body([first], { foldOpenChoices: choice });
		const after = body([first, assistant(1, [callPart("call-b", "grep")])], {
			foldOpenChoices: choice,
		});

		expect(foldOpenStateForCallIds(choice, ["call-a", "call-b"])).toBe(true);
		expect(before).toContain('aria-expanded="true"');
		expect(after).toContain('aria-expanded="true"');
		expect(after.match(/class="turn-fold__step[ "]/g) ?? []).toHaveLength(2);
	});

	test("expand all temporarily opens every group and step, including held-back calls", () => {
		const messages = Array.from({ length: 8 }, (_, index) =>
			assistant(index, [callPart(`call-${index}`)]),
		);
		const html = body(messages, { expandAll: true });

		expect(html).toContain('aria-expanded="true"');
		expect(html).not.toContain("turn-fold__more");
		for (let index = 0; index < 8; index += 1) {
			expect(html).toContain(`data-tool-call-id="call-${index}"`);
		}
	});

	test("offers a nested transcript only for a child with a readable id", () => {
		const messages = [assistant(0, [callPart("child-call", "Agent")])];
		const child = run({
			id: "child-agent",
			agentId: "child-agent",
			toolCallId: "child-call",
			state: "running",
			background: true,
		});
		const visible = body(messages, { runs: [child], expandAll: true });
		const unavailable = body(messages, {
			runs: [
				run({ id: "child-agent", toolCallId: "child-call", state: "running", background: true }),
			],
			expandAll: true,
		});

		expect(visible).toContain('<button type="button" class="work-row"');
		expect(unavailable).not.toContain('<button type="button" class="work-row"');
	});
});
