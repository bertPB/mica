import { describe, expect, test } from "bun:test";
import type { ChatMessage, HistoryAnchor, MessageId, ResolvedHistoryAnchor } from "@mica/protocol";
import {
	chatVisibleMessages,
	findTranscriptMatches,
	locateHistoryAnchor,
	searchableText,
} from "./transcript-search.ts";

function id(index: number): MessageId {
	return `msg:${index}` as MessageId;
}

function message(
	index: number,
	role: ChatMessage["role"],
	content: ChatMessage["content"],
	extra: Record<string, unknown> = {},
): ChatMessage {
	return {
		id: id(index),
		index,
		timestamp: index,
		role,
		content,
		...extra,
	} as ChatMessage;
}

describe("transcript search", () => {
	test("empty and whitespace queries return no matches", () => {
		const messages = [message(1, "user", [{ type: "text", text: "hello" }])];

		expect(findTranscriptMatches(messages, "")).toEqual([]);
		expect(findTranscriptMatches(messages, "   \n\t")).toEqual([]);
	});

	test("matches case-insensitively across prose, thinking, and tool-result text", () => {
		const messages = [
			message(1, "user", [{ type: "text", text: "A needle in prose" }]),
			message(2, "assistant", [{ type: "thinking", thinking: "A hidden NEEDLE" }]),
			message(3, "toolResult", [{ type: "text", text: "Tool output: Needle" }], {
				toolCallId: "call-3",
				toolName: "read",
				isError: false,
				details: { note: "another needle" },
			}),
		];

		const matches = findTranscriptMatches(messages, "needle");

		expect(matches.map((match) => [match.messageId, match.role])).toEqual([
			["msg:1", "user"],
			["msg:2", "assistant"],
			["msg:3", "toolResult"],
			["msg:3", "toolResult"],
		]);
	});

	test("snippets and offsets point into the returned searchable text", () => {
		const entry = message(4, "assistant", [{ type: "text", text: "prefix Needle suffix" }]);
		const text = searchableText(entry);
		const [match] = findTranscriptMatches([entry], "needle");

		expect(match).toBeDefined();
		if (!match) throw new Error("expected transcript match");
		expect(text.slice(match.matchStart, match.matchEnd).toLowerCase()).toBe("needle");
		expect(match.snippet).toContain(text.slice(match.matchStart, match.matchEnd));
	});

	test("multiple messages preserve timeline order", () => {
		const messages = [
			message(9, "assistant", [{ type: "text", text: "same" }]),
			message(2, "user", [{ type: "text", text: "same" }]),
		];

		const matches = findTranscriptMatches(messages, "same");

		expect(matches.map((match) => match.messageIndex)).toEqual([9, 2]);
	});

	test("an absent query stays distinguishable from history that still has older pages", () => {
		const messages = [message(5, "user", [{ type: "text", text: "current page" }])];
		const hasOlder = true;
		const matches = findTranscriptMatches(messages, "not here");

		expect(matches).toEqual([]);
		expect(matches.length === 0 && hasOlder).toBe(true);
	});
});

test("anchor navigation locates a bounded page without changing the selected branch", async () => {
	const anchor: HistoryAnchor = { sessionId: "s", entryId: "e", projection: 0 };
	const result: ResolvedHistoryAnchor = {
		anchor,
		leafId: "other-branch",
		onSelectedBranch: false,
		compacted: true,
		messageIds: ["msg:8"],
		page: {
			messages: [message(8, "user", [{ type: "text", text: "older decision" }])],
			hasOlder: true,
			totalMessages: 1000,
			cursor: { leafId: "other-branch", version: "v1", compacted: true },
			anchors: [{ messageId: "msg:8", anchor }],
		},
	};
	const requests: HistoryAnchor[] = [];
	expect(
		await locateHistoryAnchor(anchor, async (requested) => {
			requests.push(requested);
			return result;
		}),
	).toBe(result);
	expect(requests).toEqual([anchor]);
	await expect(
		locateHistoryAnchor(anchor, async () => ({
			...result,
			page: { ...result.page, messages: [] },
		})),
	).rejects.toThrow("no longer available");
	await expect(
		locateHistoryAnchor(anchor, async () => {
			throw new Error("entry deleted");
		}),
	).rejects.toThrow("entry deleted");
});

test("Chat local search uses only the conversational projection", () => {
	const messages = [
		message(1, "assistant", [
			{ type: "text", text: "visible needle" },
			{ type: "thinking", thinking: "hidden needle" },
			{ type: "toolCall", id: "call", name: "read", arguments: {} },
		]),
		message(2, "toolResult", [{ type: "text", text: "hidden needle" }], {
			toolCallId: "call",
			toolName: "read",
			isError: false,
		}),
		message(3, "custom", [{ type: "text", text: "hidden needle" }], { customType: "compaction" }),
	];
	const visible = chatVisibleMessages(messages);
	expect(visible).toHaveLength(1);
	expect(findTranscriptMatches(visible, "hidden")).toEqual([]);
	expect(findTranscriptMatches(visible, "needle").map((match) => match.snippet)).toEqual([
		"visible needle",
	]);
	expect(findTranscriptMatches(messages, "hidden")).toHaveLength(3);
});
