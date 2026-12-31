import { describe, expect, test } from "bun:test";
import type { SessionContext } from "@earendil-works/pi-coding-agent";
import {
	ChatMessageSchema,
	COMPACTION_MESSAGE_TYPE,
	CompactionMessageDetailsSchema,
} from "@mica/protocol";
import { toChatMessage, toChatMessages, toContentParts } from "./mapper.ts";

type AgentMessage = SessionContext["messages"][number];
const asMessage = (value: unknown): AgentMessage => value as AgentMessage;

describe("detached history adapters", () => {
	test("normalizes known content and drops provider-private blocks", () => {
		expect(
			toContentParts([
				{ type: "text", text: "kept" },
				{ type: "anthropicServerTool", data: "drop" },
				{ type: "redactedThinking", data: "opaque" },
			]),
		).toEqual([
			{ type: "text", text: "kept" },
			{ type: "thinking", thinking: "", redacted: true },
		]);
	});

	test("preserves source indexes when an entry cannot be represented", () => {
		const result = toChatMessages([
			asMessage({ role: "user", timestamp: 1, content: "first" }),
			asMessage({ role: "unknown", timestamp: 1, content: "hidden" }),
			asMessage({ role: "assistant", timestamp: 1, content: [{ type: "text", text: "last" }] }),
		]);
		expect(result.skipped).toBe(1);
		expect(result.messages.map((message) => message.index)).toEqual([0, 2]);
		expect(result.messages.every((message) => ChatMessageSchema.safeParse(message).success)).toBe(
			true,
		);
	});

	test("maps tool results and assistant metadata", () => {
		const assistant = toChatMessage(
			asMessage({
				role: "assistant",
				timestamp: 1,
				content: [{ type: "text", text: "done" }],
				provider: "faux",
				model: "faux-1",
				usage: { input: 1, output: 2, totalTokens: 3 },
			}),
			4,
		);
		expect(assistant).toMatchObject({ id: "msg:4", index: 4, role: "assistant", model: "faux-1" });
		expect(
			toChatMessage(
				asMessage({
					role: "toolResult",
					timestamp: 1,
					content: "ok",
					toolCallId: "call-1",
					toolName: "read",
					isError: false,
				}),
				5,
			),
		).toMatchObject({ id: "msg:5", role: "toolResult", toolName: "read" });
	});

	/*
	 * Read back from disk, an extension's entry has to arrive the way the host sends
	 * it live. It did not: this path rewrote every displayable custom entry as a
	 * synthetic user message, and it required an `attribution` the subagents
	 * extension does not set, so the notice that a helper finished was dropped
	 * outright. On screen that looked like the notice appearing during the turn and
	 * disappearing on reload.
	 */
	test("keeps an extension's own entry as one when reading history back", () => {
		expect(
			toChatMessage(
				asMessage({
					role: "custom",
					timestamp: 7,
					customType: "subagent-notification",
					display: true,
					content: "<task-notification>…</task-notification>",
					details: { id: "agent-1", status: "completed" },
				}),
				6,
			),
		).toMatchObject({
			id: "msg:6",
			role: "custom",
			customType: "subagent-notification",
			display: true,
			details: { id: "agent-1", status: "completed" },
		});
	});

	test("still rebuilds a skill invocation and still hides private entries", () => {
		expect(
			toChatMessage(
				asMessage({
					role: "custom",
					timestamp: 1,
					customType: "skill-prompt",
					display: true,
					attribution: "user",
					details: { name: "pr-review", args: "this branch" },
				}),
				1,
			),
		).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "/skill:pr-review this branch" }],
		});

		// Not for display means the extension keeps it to itself.
		expect(
			toChatMessage(
				asMessage({
					role: "custom",
					timestamp: 1,
					customType: "subagents:record",
					content: "",
					details: { id: "agent-1" },
				}),
				2,
			),
		).toBeNull();
	});
});

describe("compaction summaries", () => {
	test("become a divider that carries the summary out of band", () => {
		const message = toChatMessage(
			asMessage({
				role: "compactionSummary",
				timestamp: 7,
				summary: "what happened earlier",
				tokensBefore: 120_000,
			}),
			3,
		);
		expect(message).toEqual({
			id: "msg:3",
			index: 3,
			timestamp: 7,
			role: "custom",
			customType: COMPACTION_MESSAGE_TYPE,
			content: [],
			display: true,
			details: { summary: "what happened earlier", tokensBefore: 120_000 },
		});
		expect(ChatMessageSchema.safeParse(message).success).toBe(true);
		expect(
			CompactionMessageDetailsSchema.parse(
				(message as Extract<typeof message, { role: "custom" }>).details,
			),
		).toMatchObject({ tokensBefore: 120_000 });
	});

	test("carry the method and frame count when one of our own methods wrote it", () => {
		const message = toChatMessage(
			asMessage({
				role: "compactionSummary",
				timestamp: 1,
				summary: "resume",
				tokensBefore: 10,
				details: { mica: { method: "snapcompact", frames: 12 } },
			}),
			0,
		);
		expect(message).toMatchObject({
			details: { method: "snapcompact", frames: 12 },
		});
	});

	test("a summary written before this existed still reads", () => {
		expect(
			toChatMessage(asMessage({ role: "compactionSummary", timestamp: 1, summary: "old" }), 0),
		).toMatchObject({ details: { summary: "old", tokensBefore: 0 } });
	});

	test("keeps its place in the index so ids do not shift", () => {
		const result = toChatMessages([
			asMessage({ role: "compactionSummary", timestamp: 1, summary: "s", tokensBefore: 1 }),
			asMessage({ role: "user", timestamp: 1, content: "after" }),
		]);
		expect(result.skipped).toBe(0);
		expect(result.messages.map((message) => message.index)).toEqual([0, 1]);
	});
});
