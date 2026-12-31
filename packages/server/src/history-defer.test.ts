/**
 * What a history page carries, and what it makes a client ask for.
 *
 * Tool output is dropped from a page and read back when someone opens the card,
 * because `edit` and `write` put a whole diff in `details` and a page holds a
 * turn's worth of them.
 *
 * A spawn is the exception, and it earned it: the extension's agent id lives in
 * `details`, the fleet reads a helper's transcript by that id, and deferring it
 * meant a reloaded conversation offered no transcript at all until somebody
 * expanded the card, which is what fetched the rest.
 */
import { describe, expect, test } from "bun:test";
import {
	type ChatMessage,
	START_THREAD_TOOL_NAME,
	SUBAGENT_RESULT_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
} from "@mica/protocol";
import { deferToolResults } from "./dispatch.ts";

function toolResult(index: number, toolName: string, details: unknown): ChatMessage {
	return {
		id: `msg:${index}`,
		index,
		timestamp: index * 1_000,
		role: "toolResult",
		toolCallId: `call-${index}`,
		toolName,
		isError: false,
		content: [{ type: "text", text: "output text" }],
		details,
	};
}

describe("deferring tool output in a history page", () => {
	test("an ordinary result loses its output and says so", () => {
		const [message] = deferToolResults([toolResult(1, "write", { diff: "@@ huge @@" })]);
		expect(message).toMatchObject({ role: "toolResult", toolName: "write", deferred: true });
		expect(message?.content).toEqual([]);
		expect((message as { details?: unknown }).details).toBeUndefined();
	});

	test("an edit still says how many lines it changed", () => {
		const diff = "@@ -1,2 +1,3 @@\n-one\n+two\n+three\n rest";
		const [message] = deferToolResults([toolResult(1, "edit", { diff })]);
		expect(message).toMatchObject({ deferred: true, changed: { added: 2, removed: 1 } });
	});

	test("a screen result keeps the machine and the names its row shows", () => {
		const details = { machine: "VM", names: { e1: "Rename" } };
		const [message] = deferToolResults([toolResult(1, "screen", details)]);
		expect(message).toMatchObject({ content: [], deferred: true, details });
	});

	test("a spawn keeps its details, which name the helper", () => {
		const details = { agentId: "428b8802", status: "completed", toolUses: 2 };
		const [message] = deferToolResults([toolResult(2, SUBAGENT_TOOL_NAME, details)]);
		expect(message).toMatchObject({ toolName: SUBAGENT_TOOL_NAME, details });
		expect((message as { deferred?: boolean }).deferred).toBeUndefined();
		expect(message?.content).toHaveLength(1);
	});

	/*
	 * Collecting a helper's result suppresses its completion notice, so the text of
	 * this answer is the only thing that ever says such a helper finished. Emptied,
	 * it left a collected fan-out reading "background" hours after it was done.
	 */
	test("a collected result keeps the text that says the helper finished", () => {
		const [message] = deferToolResults([toolResult(3, SUBAGENT_RESULT_TOOL_NAME, null)]);
		expect((message as { deferred?: boolean }).deferred).toBeUndefined();
		expect(message?.content).toHaveLength(1);
	});

	test("a started thread keeps its details, which its card is drawn from", () => {
		const details = { threadId: "t1", title: "Fix the parser" };
		const [message] = deferToolResults([toolResult(4, START_THREAD_TOOL_NAME, details)]);
		expect(message).toMatchObject({ toolName: START_THREAD_TOOL_NAME, details });
	});

	test("everything that is not a tool result passes through", () => {
		const user: ChatMessage = {
			id: "msg:0",
			index: 0,
			timestamp: 0,
			role: "user",
			content: [{ type: "text", text: "hello" }],
		};
		expect(deferToolResults([user])).toEqual([user]);
	});
});
