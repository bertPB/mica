import { describe, expect, test } from "bun:test";
import type { ChatMessage, SessionEvent } from "@mica/protocol";
import {
	applyHistory,
	applyLoadedToolResult,
	applySessionEvent,
	emptyTimeline,
	mergeTranscript,
	replayEventsAfter,
	type Timeline,
	timelineMessages,
	toolsFromHistory,
} from "./timeline.ts";

function assistant(index: number, text = ""): ChatMessage {
	return {
		role: "assistant",
		id: `msg:${index}`,
		index,
		timestamp: index,
		content: text ? [{ type: "text", text }] : [],
	};
}

function user(index: number, text: string): ChatMessage {
	return {
		role: "user",
		id: `msg:${index}`,
		index,
		timestamp: index,
		content: [{ type: "text", text }],
	};
}

function apply(events: SessionEvent[], start: Timeline = emptyTimeline()): Timeline {
	return events.reduce(applySessionEvent, start);
}

function textOf(timeline: Timeline, index: number): string {
	const message = timeline.byId[`msg:${index}`];
	return (message?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
}

test("synthesized missing tool results describe an interruption only on errors", () => {
	for (const isError of [true, false]) {
		const message: Extract<ChatMessage, { role: "toolResult" }> = {
			role: "toolResult",
			id: "result",
			index: 1,
			timestamp: 1,
			toolCallId: "call",
			toolName: "ask_user",
			isError,
			content: [{ type: "text", text: "No result provided" }],
		};
		const expected = isError
			? "Interrupted: the agent stopped before this finished."
			: "No result provided";
		expect(toolsFromHistory({}, [message]).call?.output).toBe(expected);
		expect(applyLoadedToolResult(emptyTimeline(), message).tools.call?.output).toBe(expected);
		expect(
			applySessionEvent(emptyTimeline(), {
				type: "tool.end",
				toolCallId: "call",
				toolName: "ask_user",
				isError,
				output: "No result provided",
			}).tools.call?.output,
		).toBe(expected);
	}
});

describe("streaming text", () => {
	test("deltas accumulate into one part", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.start", messageId: "msg:0", contentIndex: 0, channel: "text" },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "Hel" },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "lo w" },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "orld" },
		]);
		expect(textOf(timeline, 0)).toBe("Hello world");
	});

	test("chunk boundaries do not matter: 2 deltas and 7 deltas agree", () => {
		const whole = "MICA_OK";
		const coarse = apply([
			{ type: "message.start", message: assistant(0) },
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				delta: whole.slice(0, 5),
			},
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				delta: whole.slice(5),
			},
		]);
		const fine = apply([
			{ type: "message.start", message: assistant(0) },
			...[...whole].map(
				(char): SessionEvent => ({
					type: "part.delta",
					messageId: "msg:0",
					contentIndex: 0,
					channel: "text",
					delta: char,
				}),
			),
		]);
		expect(textOf(coarse, 0)).toBe(whole);
		expect(textOf(fine, 0)).toBe(whole);
	});

	test("an emptied message.start plus deltas yields the text exactly once", () => {
		// The server strips assistant content from message.start precisely so this
		// works. Regression guard for the "FF" bug: with content passed through, the
		// first chunk was rendered twice.
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "F" },
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				delta: "RAME_OK",
			},
		]);
		expect(textOf(timeline, 0)).toBe("FRAME_OK");
	});

	test("part.end is authoritative and replaces accumulated deltas", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				delta: "partial junk",
			},
			{
				type: "part.end",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "text",
				part: { type: "text", text: "the real text" },
			},
		]);
		expect(textOf(timeline, 0)).toBe("the real text");
	});

	test("message.end replaces the whole streamed message", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "draft" },
			{ type: "message.end", message: assistant(0, "final") },
		]);
		expect(textOf(timeline, 0)).toBe("final");
	});

	test("separate content indices stay separate", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "first" },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 1, channel: "text", delta: "second" },
		]);
		const content = timeline.byId["msg:0"]?.content ?? [];
		expect(content).toHaveLength(2);
		expect(content[0]).toEqual({ type: "text", text: "first" });
		expect(content[1]).toEqual({ type: "text", text: "second" });
	});

	test("a delta at a sparse index pads rather than throwing", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 2, channel: "text", delta: "third" },
		]);
		const content = timeline.byId["msg:0"]?.content ?? [];
		expect(content).toHaveLength(3);
		expect(content[2]).toEqual({ type: "text", text: "third" });
	});
});

describe("thinking and tool-call channels", () => {
	test("thinking deltas accumulate on their own part", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "thinking",
				delta: "let me ",
			},
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "thinking",
				delta: "think",
			},
		]);
		expect(timeline.byId["msg:0"]?.content[0]).toEqual({
			type: "thinking",
			thinking: "let me think",
		});
	});

	test("toolcall deltas are dropped, since partial JSON is not renderable", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.start", messageId: "msg:0", contentIndex: 0, channel: "toolcall" },
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "toolcall",
				delta: '{"comm',
			},
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "toolcall",
				delta: 'and":"ls"}',
			},
		]);
		// A placeholder exists, but no half-parsed JSON leaks into it.
		expect(timeline.byId["msg:0"]?.content[0]).toEqual({
			type: "toolCall",
			id: "",
			name: "",
			arguments: {},
		});
	});

	test("a pending tool call names itself before the arguments finish", () => {
		// The whole point. The provider names the call first and streams the arguments
		// after, so a row can say what the call is instead of "tool call" for as long as
		// the arguments take.
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.start", messageId: "msg:0", contentIndex: 0, channel: "toolcall" },
			{ type: "part.toolcall", messageId: "msg:0", contentIndex: 0, name: "edit" },
			{
				type: "part.toolcall",
				messageId: "msg:0",
				contentIndex: 0,
				name: "edit",
				arguments: { path: "src/a.ts" },
			},
		]);
		expect(timeline.byId["msg:0"]?.content[0]).toEqual({
			type: "toolCall",
			id: "",
			name: "edit",
			arguments: { path: "src/a.ts" },
		});
	});

	test("a later pending event never erases what is already known", () => {
		// The server stops sending arguments once they outgrow the budget, and a provider
		// can send an unnamed snapshot. Neither may take the row back to saying nothing.
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{
				type: "part.toolcall",
				messageId: "msg:0",
				contentIndex: 0,
				name: "write",
				arguments: { path: "src/b.ts" },
			},
			{ type: "part.toolcall", messageId: "msg:0", contentIndex: 0, name: "" },
		]);
		expect(timeline.byId["msg:0"]?.content[0]).toEqual({
			type: "toolCall",
			id: "",
			name: "write",
			arguments: { path: "src/b.ts" },
		});
	});

	test("part.end supplies the real parsed tool call", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{
				type: "part.delta",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "toolcall",
				delta: '{"a',
			},
			{
				type: "part.end",
				messageId: "msg:0",
				contentIndex: 0,
				channel: "toolcall",
				part: { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			},
		]);
		expect(timeline.byId["msg:0"]?.content[0]).toEqual({
			type: "toolCall",
			id: "c1",
			name: "bash",
			arguments: { command: "ls" },
		});
	});
});

describe("ordering", () => {
	test("messages sort by index regardless of arrival order", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(2) },
			{ type: "message.start", message: user(0, "hi") },
			{ type: "message.start", message: assistant(1) },
		]);
		expect(timeline.order).toEqual(["msg:0", "msg:1", "msg:2"]);
		expect(timelineMessages(timeline).map((message) => message.index)).toEqual([0, 1, 2]);
	});

	test("re-upserting a message does not duplicate it in the order", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "message.end", message: assistant(0, "done") },
		]);
		expect(timeline.order).toEqual(["msg:0"]);
	});
});

describe("desync detection", () => {
	test("a delta for an unseen message is kept but flags desync", () => {
		const timeline = apply([
			{ type: "part.delta", messageId: "msg:5", contentIndex: 0, channel: "text", delta: "orphan" },
		]);
		// Text is not lost...
		expect(textOf(timeline, 5)).toBe("orphan");
		// ...but the timeline admits it is incomplete rather than looking whole.
		expect(timeline.desynced).toBe(true);
	});

	test("a normal stream never flags desync", () => {
		const timeline = apply([
			{ type: "message.start", message: assistant(0) },
			{ type: "part.delta", messageId: "msg:0", contentIndex: 0, channel: "text", delta: "fine" },
		]);
		expect(timeline.desynced).toBe(false);
	});

	test("a reused id cannot replace a different message role", () => {
		const timeline = apply([
			{ type: "message.start", message: user(0, "kept") },
			{ type: "message.start", message: assistant(0, "wrong") },
		]);
		expect(timeline.desynced).toBe(true);
		expect(timelineMessages(timeline)).toEqual([user(0, "kept")]);
	});

	test("a reused user id cannot replace different content", () => {
		const timeline = apply([
			{ type: "message.start", message: user(0, "kept") },
			{ type: "message.start", message: user(0, "wrong") },
		]);
		expect(timeline.desynced).toBe(true);
		expect(timelineMessages(timeline)).toEqual([user(0, "kept")]);
	});

	test("a new assistant start cannot replace a completed assistant", () => {
		const timeline = apply([
			{ type: "message.end", message: assistant(0, "kept") },
			{ type: "message.start", message: { ...assistant(0), timestamp: 99 } },
		]);
		expect(timeline.desynced).toBe(true);
		expect(timelineMessages(timeline)).toEqual([assistant(0, "kept")]);
	});

	test("the same assistant starting again is a replay, not a desync", () => {
		// A page carries the message being written, and its start is replayed over it.
		const page = applyHistory(emptyTimeline(), [user(0, "hi"), assistant(1, "partial")]);
		const replayed = apply(
			[
				{ type: "message.start", message: assistant(1) },
				{
					type: "part.delta",
					messageId: "msg:1",
					contentIndex: 0,
					channel: "text",
					delta: "partial",
					offset: 0,
				},
			],
			page,
		);
		expect(replayed.desynced).toBe(false);
		expect(textOf(replayed, 1)).toBe("partial");
	});
	test("an id and index mismatch is rejected", () => {
		const wrong = { ...user(2, "wrong"), id: "msg:1" as const };
		const timeline = apply([{ type: "message.start", message: wrong }]);
		expect(timeline.desynced).toBe(true);
		expect(timelineMessages(timeline)).toEqual([]);
	});

	test("applying history clears the desync flag", () => {
		const desynced = apply([
			{ type: "part.delta", messageId: "msg:5", contentIndex: 0, channel: "text", delta: "orphan" },
		]);
		const healed = applyHistory(desynced, [user(0, "hi"), assistant(1, "there")]);
		expect(healed.desynced).toBe(false);
		expect(healed.order).toEqual(["msg:0", "msg:1", "msg:5"]);
	});
});

describe("streaming flag", () => {
	test("agent.start and agent.end bracket the turn", () => {
		let timeline = apply([{ type: "agent.start" }]);
		expect(timeline.streaming).toBe(true);
		timeline = applySessionEvent(timeline, { type: "agent.end" });
		expect(timeline.streaming).toBe(false);
	});

	test("an authoritative state event wins over bracket tracking", () => {
		const timeline = apply([
			{ type: "agent.start" },
			{
				type: "state",
				state: {
					sessionId: "s1",
					isStreaming: false,
					isCompacting: false,
					steeringMode: "all",
					followUpMode: "all",
					interruptMode: "immediate",
					autoCompactionEnabled: true,
					fastModeEnabled: false,
					fastModeActive: false,
					tokensPerSecond: null,
					messageCount: 1,
					queuedMessageCount: 0,
				},
			},
		]);
		expect(timeline.streaming).toBe(false);
	});
});

describe("tool activity", () => {
	test("a tool call runs then succeeds", () => {
		const timeline = apply([
			{ type: "tool.start", toolCallId: "c1", toolName: "bash", arguments: { command: "ls" } },
			{ type: "tool.update", toolCallId: "c1", toolName: "bash", partialResult: { lines: 1 } },
			{ type: "tool.end", toolCallId: "c1", toolName: "bash", isError: false, output: "a.ts" },
		]);
		expect(timeline.tools.c1).toMatchObject({
			toolName: "bash",
			status: "ok",
			output: "a.ts",
			partialResult: { lines: 1 },
		});
	});

	test("a running call keeps when it started and what it printed across a history read", () => {
		const update = (partialResult: string) =>
			({ type: "tool.update", toolCallId: "c1", toolName: "bash", partialResult }) as const;
		const part = {
			type: "toolCall",
			id: "c1",
			name: "bash",
			arguments: { command: "ls" },
		} as const;
		const page = [{ ...assistant(0), content: [part] }] as ChatMessage[];
		const live = apply([
			{ type: "tool.start", toolCallId: "c1", toolName: "bash", arguments: { command: "ls" } },
			update("one"),
		]);
		const startedAt = live.tools.c1?.startedAt;
		expect(startedAt).toBeNumber();
		expect(applyHistory(live, page, [], { replaceMessages: true }).tools.c1).toMatchObject({
			startedAt,
			partialResult: "one",
			status: "running",
		});

		// Opened while the call ran: its first output is what says it started.
		const opened = applyHistory(emptyTimeline(), page);
		expect(opened.tools.c1?.startedAt).toBeUndefined();
		const first = applySessionEvent(opened, update("two"));
		expect(first.tools.c1?.startedAt).toBeNumber();
		expect(applySessionEvent(first, update("three")).tools.c1?.startedAt).toBe(
			first.tools.c1?.startedAt,
		);
	});

	test("a failing tool call is marked error, not silently ok", () => {
		const timeline = apply([
			{ type: "tool.start", toolCallId: "c1", toolName: "bash", arguments: {} },
			{ type: "tool.end", toolCallId: "c1", toolName: "bash", isError: true, output: "denied" },
		]);
		expect(timeline.tools.c1?.status).toBe("error");
	});

	test("a tool.end without a start is still recorded", () => {
		// Happens when a client subscribes mid-tool-call.
		const timeline = apply([
			{ type: "tool.end", toolCallId: "c9", toolName: "read", isError: false, output: "x" },
		]);
		expect(timeline.tools.c9?.status).toBe("ok");
	});

	test("an update for an unknown tool call is ignored", () => {
		const timeline = apply([
			{ type: "tool.update", toolCallId: "ghost", toolName: "bash", partialResult: 1 },
		]);
		expect(timeline.tools.ghost).toBeUndefined();
	});
});

describe("immutability", () => {
	test("applying an event does not mutate the previous timeline", () => {
		const before = apply([{ type: "message.start", message: assistant(0) }]);
		const beforeContentLength = before.byId["msg:0"]?.content.length ?? -1;

		applySessionEvent(before, {
			type: "part.delta",
			messageId: "msg:0",
			contentIndex: 0,
			channel: "text",
			delta: "new",
		});

		expect(before.byId["msg:0"]?.content.length).toBe(beforeContentLength);
	});
});

describe("approvals", () => {
	test("a request queues a card and resolution clears it", () => {
		const requested = apply([
			{ type: "approval.gate", enabled: true },
			{
				type: "approval.requested",
				approvalId: "a1",
				toolName: "bash",
				input: { command: "ls" },
				expiresAt: 9,
			},
		]);
		expect(requested.gated).toBe(true);
		expect(requested.approvals).toMatchObject([{ approvalId: "a1", toolName: "bash" }]);

		const resolved = applySessionEvent(requested, {
			type: "approval.resolved",
			approvalId: "a1",
			allowed: true,
		});
		expect(resolved.approvals).toEqual([]);
	});

	test("the same request twice does not queue two cards", () => {
		// Pending approvals are re-announced on subscribe, so this happens for real.
		const event: SessionEvent = {
			type: "approval.requested",
			approvalId: "a1",
			toolName: "bash",
			expiresAt: 9,
		};
		expect(apply([event, event]).approvals).toHaveLength(1);
	});

	test("turning the gate off clears queued cards", () => {
		// The server releases those calls, so leaving cards up invites dead clicks.
		const timeline = apply([
			{ type: "approval.gate", enabled: true },
			{ type: "approval.requested", approvalId: "a1", toolName: "bash", expiresAt: 9 },
			{ type: "approval.gate", enabled: false },
		]);
		expect(timeline.gated).toBe(false);
		expect(timeline.approvals).toEqual([]);
	});
	test("turning the gate off keeps forced project action cards", () => {
		const timeline = apply([
			{
				type: "approval.requested",
				approvalId: "a1",
				toolName: "project_action",
				input: { command: "pnpm test" },
				expiresAt: 9,
			},
			{ type: "approval.gate", enabled: false },
		]);
		expect(timeline.approvals).toHaveLength(1);
	});

	test("resolving one of several leaves the rest", () => {
		const timeline = apply([
			{ type: "approval.requested", approvalId: "a1", toolName: "bash", expiresAt: 9 },
			{ type: "approval.requested", approvalId: "a2", toolName: "write", expiresAt: 9 },
			{ type: "approval.resolved", approvalId: "a1", allowed: false, reason: "no" },
		]);
		expect(timeline.approvals.map((a) => a.approvalId)).toEqual(["a2"]);
	});

	test("resolving something unknown is harmless", () => {
		const timeline = apply([{ type: "approval.resolved", approvalId: "ghost", allowed: true }]);
		expect(timeline.approvals).toEqual([]);
	});

	test("the gate defaults to off", () => {
		expect(emptyTimeline().gated).toBe(false);
	});
});

describe("retries", () => {
	test("a retry is visible while it runs and clears when it ends", () => {
		const retrying = apply([
			{
				type: "retry.start",
				attempt: 2,
				maxAttempts: 5,
				delayMs: 1_000,
				errorMessage: "Anthropic stream error (overloaded)",
			},
		]);
		expect(retrying.retry).toMatchObject({ attempt: 2, maxAttempts: 5 });

		const done = applySessionEvent(retrying, { type: "retry.end", success: true, attempt: 2 });
		expect(done.retry).toBeNull();
	});

	test("a failed retry also clears the indicator", () => {
		// The error surfaces on the message; leaving a stale banner would be wrong.
		const timeline = apply([
			{ type: "retry.start", attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: "boom" },
			{ type: "retry.end", success: false, attempt: 3, finalError: "gave up" },
		]);
		expect(timeline.retry).toBeNull();
	});

	test("a later attempt replaces the earlier one", () => {
		const timeline = apply([
			{ type: "retry.start", attempt: 1, maxAttempts: 3, delayMs: 0, errorMessage: "first" },
			{ type: "retry.start", attempt: 2, maxAttempts: 3, delayMs: 0, errorMessage: "second" },
		]);
		expect(timeline.retry).toMatchObject({ attempt: 2, errorMessage: "second" });
	});
});

/**
 * Reading a conversation back must look like watching it happen.
 *
 * Live, a card is filled in by `tool.start` and `tool.end`. History has no events, so
 * before this the cards came back blank on reload and every result reappeared below as
 * its own block of raw text — the receipt folding, the diffs and the `hub` snapshots all
 * only worked until the page was refreshed.
 */
describe("tool activity rebuilt from history", () => {
	const callMessage = (
		index: number,
		id: string,
		name: string,
		args: Record<string, unknown>,
	): ChatMessage => ({
		role: "assistant",
		id: `msg:${index}`,
		index,
		timestamp: index,
		content: [{ type: "toolCall", id, name, arguments: args, intent: "doing a thing" }],
	});

	const resultMessage = (
		index: number,
		id: string,
		name: string,
		text: string,
		over: { isError?: boolean; details?: unknown; deferred?: boolean } = {},
	): ChatMessage =>
		({
			role: "toolResult",
			id: `msg:${index}`,
			index,
			timestamp: index,
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text }],
			...over,
		}) as ChatMessage;

	test("a call and its result become one activity", () => {
		const timeline = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "bash", { command: "ls" }),
			resultMessage(1, "t1", "bash", "a\nb"),
		]);
		expect(timeline.tools.t1).toMatchObject({
			toolCallId: "t1",
			toolName: "bash",
			arguments: { command: "ls" },
			intent: "doing a thing",
			status: "ok",
			output: "a\nb",
		});
	});

	test("structured details survive, so a diff or a hub snapshot still renders", () => {
		const timeline = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "hub", { op: "wait" }),
			resultMessage(1, "t1", "hub", "## Completed (1)", {
				details: { op: "wait", jobs: [{ id: "Worker", status: "completed" }] },
			}),
		]);
		expect(timeline.tools.t1?.details).toEqual({
			op: "wait",
			jobs: [{ id: "Worker", status: "completed" }],
		});
	});

	test("a failure is marked as one", () => {
		const timeline = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "bash", { command: "cat x" }),
			resultMessage(1, "t1", "bash", "Blocked: use the read tool", { isError: true }),
		]);
		expect(timeline.tools.t1?.status).toBe("error");
	});

	test("a call with no result yet reads as running", () => {
		const timeline = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "bash", { command: "sleep 5" }),
		]);
		expect(timeline.tools.t1?.status).toBe("running");
		expect(timeline.tools.t1?.output).toBeUndefined();
	});

	test("a refetch mid-turn does not reset a call that already answered", () => {
		const live = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "bash", { command: "ls" }),
			resultMessage(1, "t1", "bash", "done"),
		]);
		// The same call read back before its result was written.
		const refetched = applyHistory(live, [callMessage(0, "t1", "bash", { command: "ls" })]);
		expect(refetched.tools.t1?.status).toBe("ok");
		expect(refetched.tools.t1?.output).toBe("done");
	});

	test("a result whose call is off the top of the page still fills a card", () => {
		// History is paged, so the assistant message that opened a call can be missing.
		const timeline = applyHistory(emptyTimeline(), [
			resultMessage(1, "t1", "read", "file contents"),
		]);
		expect(timeline.tools.t1).toMatchObject({
			toolName: "read",
			status: "ok",
			output: "file contents",
		});
	});

	test("history does not disturb activity it says nothing about", () => {
		const live = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "bash", { command: "ls" }),
			resultMessage(1, "t1", "bash", "done"),
		]);
		const later = applyHistory(live, [user(2, "and now?")]);
		expect(later.tools.t1?.output).toBe("done");
	});

	test("a loaded deferred result updates its tool card and survives a history refresh", () => {
		const deferred = resultMessage(1, "t1", "read", "", { deferred: true });
		const timeline = applyHistory(emptyTimeline(), [
			callMessage(0, "t1", "read", { path: "large.txt" }),
			deferred,
		]);
		expect(timeline.tools.t1?.deferred).toBe(true);

		const loaded = applyLoadedToolResult(
			timeline,
			resultMessage(1, "t1", "read", "full contents") as Extract<
				ChatMessage,
				{ role: "toolResult" }
			>,
		);
		expect(loaded.tools.t1).toMatchObject({ output: "full contents", deferred: false });

		const refreshed = applyHistory(loaded, [deferred]);
		expect(refreshed.tools.t1).toMatchObject({ output: "full contents", deferred: false });
	});

	test("a live result survives a re-read that defers its body", () => {
		let live = applySessionEvent(emptyTimeline(), {
			type: "tool.start",
			toolCallId: "t1",
			toolName: "edit",
			arguments: { path: "a.ts" },
		});
		live = applySessionEvent(live, {
			type: "tool.end",
			toolCallId: "t1",
			toolName: "edit",
			isError: false,
			output: "ok",
			details: { diff: "+1|x" },
		});
		const reread = applyHistory(
			live,
			[
				callMessage(0, "t1", "edit", { path: "a.ts" }),
				resultMessage(1, "t1", "edit", "", { deferred: true }),
			],
			[],
			{ replaceMessages: true },
		);
		expect(reread.tools.t1).toMatchObject({ output: "ok", details: { diff: "+1|x" } });
		expect(reread.tools.t1?.deferred).not.toBe(true);
	});
});

describe("model change history", () => {
	test("live model changes are ordered and duplicate event replays are ignored", () => {
		const later = {
			id: "change-later",
			timestamp: 200,
			to: { provider: "openai", id: "gpt-5.6" },
			actor: "you" as const,
		};
		const earlier = {
			id: "change-earlier",
			timestamp: 100,
			to: { provider: "anthropic", id: "claude-sonnet-5" },
			actor: "auto" as const,
		};
		let timeline = applySessionEvent(emptyTimeline(), { type: "model.changed", change: later });
		timeline = applySessionEvent(timeline, { type: "model.changed", change: earlier });
		timeline = applySessionEvent(timeline, { type: "model.changed", change: later });

		expect(timeline.modelChanges).toEqual([earlier, later]);
	});

	test("history model changes merge with live changes without duplication", () => {
		const live = {
			id: "live",
			timestamp: 300,
			to: { provider: "openai", id: "gpt-5.6" },
			actor: "you" as const,
		};
		const persisted = {
			id: "persisted",
			timestamp: 100,
			to: { provider: "anthropic", id: "claude-sonnet-5" },
			actor: "auto" as const,
		};
		const timeline = applyHistory(
			applySessionEvent(emptyTimeline(), { type: "model.changed", change: live }),
			[],
			[persisted, live],
		);

		expect(timeline.modelChanges).toEqual([persisted, live]);
	});
});

describe("a delta that says where it belongs", () => {
	const deltaAt = (offset: number, delta: string): SessionEvent => ({
		type: "part.delta",
		messageId: "msg:1",
		contentIndex: 0,
		channel: "text",
		delta,
		offset,
	});

	test("applying the same delta twice lands on the same text", () => {
		/*
		 * The one event whose repetition corrupts a transcript, because it appends and a
		 * client cannot tell a repeat from a continuation by looking at the text. With an
		 * offset it is a write, which is what lets a page be committed and the events
		 * around it replayed over the top without counting which ones it already carried.
		 */
		let timeline = applySessionEvent(emptyTimeline(), {
			type: "message.start",
			message: assistant(1),
		});
		timeline = applySessionEvent(timeline, deltaAt(0, "hel"));
		timeline = applySessionEvent(timeline, deltaAt(3, "lo"));
		const once = textOf(timeline, 1);

		timeline = applySessionEvent(timeline, deltaAt(0, "hel"));
		timeline = applySessionEvent(timeline, deltaAt(3, "lo"));
		expect(textOf(timeline, 1)).toBe(once);
		expect(once).toBe("hello");
	});

	test("a delta still appends when the server sends no offset", () => {
		// A server that has not been updated must keep working.
		let timeline = applySessionEvent(emptyTimeline(), {
			type: "message.start",
			message: assistant(1),
		});
		timeline = applySessionEvent(timeline, {
			type: "part.delta",
			messageId: "msg:1",
			contentIndex: 0,
			channel: "text",
			delta: "hel",
		});
		timeline = applySessionEvent(timeline, {
			type: "part.delta",
			messageId: "msg:1",
			contentIndex: 0,
			channel: "text",
			delta: "lo",
		});
		expect(textOf(timeline, 1)).toBe("hello");
	});

	test("a fragment past the end leaves a gap rather than being dropped", () => {
		// A hole is visible and a later read heals it; discarding would silently lose
		// everything after it.
		let timeline = applySessionEvent(emptyTimeline(), {
			type: "message.start",
			message: assistant(1),
		});
		timeline = applySessionEvent(timeline, deltaAt(3, "lo"));
		expect(textOf(timeline, 1)).toBe("   lo");
	});
});

describe("three-way history page commits", () => {
	test("a persisted final message replaces a stale reconnect baseline", () => {
		const baseline = applyHistory(emptyTimeline(), [assistant(1, "stale")]);
		const committed = applyHistory(baseline, [assistant(1, "persisted")]);
		expect(committed.byId["msg:1"]?.content).toEqual([{ type: "text", text: "persisted" }]);
	});

	test("fresh history removes messages absent from the authoritative view", () => {
		const baseline = applyHistory(emptyTimeline(), [assistant(0, "old"), assistant(1, "stale")]);
		const fresh = applyHistory(baseline, [assistant(0, "current")], [], {
			replaceMessages: true,
		});

		expect(timelineMessages(fresh)).toEqual([assistant(0, "current")]);
	});
	test("replays a same-revision message end received after the request", () => {
		const page = applyHistory(emptyTimeline(), [assistant(1, "older page")]);
		const committed = replayEventsAfter(
			page,
			[
				{
					revision: "r1",
					sequence: 4,
					snapshot: false,
					ordinal: 8,
					event: { type: "message.end", message: assistant(1, "live final") },
				},
				{
					revision: "r2",
					sequence: 1,
					snapshot: false,
					ordinal: 9,
					event: { type: "message.end", message: assistant(1, "wrong revision") },
				},
			],
			7,
			"r1",
			3,
			3,
		);
		expect(committed.byId["msg:1"]?.content).toEqual([{ type: "text", text: "live final" }]);
	});

	test("does not replay a delta already included in the page sequence", () => {
		const page = applySessionEvent(emptyTimeline(), {
			type: "message.start",
			message: assistant(1, "complete"),
		});
		const committed = replayEventsAfter(
			page,
			[
				{
					revision: "r1",
					sequence: 4,
					snapshot: false,
					ordinal: 8,
					event: {
						type: "part.delta",
						messageId: "msg:1",
						contentIndex: 0,
						channel: "text",
						delta: "complete",
					},
				},
			],
			7,
			"r1",
			4,
			3,
		);
		expect(textOf(committed, 1)).toBe("complete");
	});

	test("a delta the page already contains is not re-appended", () => {
		/*
		 * The page was read after the delta was applied, so its content already holds
		 * that text. `part.delta` appends, so replaying it here would print it twice.
		 */
		const page = applyHistory(emptyTimeline(), [assistant(1, "hello world")]);
		const committed = replayEventsAfter(
			page,
			[
				{
					revision: "r1",
					sequence: 5,
					snapshot: false,
					ordinal: 8,
					event: {
						type: "part.delta",
						messageId: "msg:1",
						contentIndex: 0,
						channel: "text",
						delta: " world",
					},
				},
			],
			7,
			"r1",
			6,
			3,
		);
		expect(textOf(committed, 1)).toBe("hello world");
	});

	test("a tool card from the same window still survives", () => {
		/*
		 * A page carries no `tool.*` events, so this one exists nowhere else. Anchoring
		 * it to the page's position rather than the request's would blank a running card.
		 */
		const page = applyHistory(emptyTimeline(), [assistant(1, "answer")]);
		const committed = replayEventsAfter(
			page,
			[
				{
					revision: "r1",
					sequence: 5,
					snapshot: false,
					ordinal: 8,
					event: {
						type: "tool.start",
						toolCallId: "c1",
						toolName: "bash",
						arguments: { command: "ls" },
					},
				},
			],
			7,
			"r1",
			6,
			3,
		);
		expect(committed.tools.c1).toMatchObject({ toolName: "bash" });
	});

	test("history preserves equal-position bootstrap state from the baseline", () => {
		const baseline = applySessionEvent(
			applySessionEvent(emptyTimeline(), { type: "approval.gate", enabled: true }),
			{ type: "agent.start" },
		);
		const committed = applyHistory(baseline, [user(0, "persisted")]);
		expect(committed.gated).toBe(true);
		expect(committed.streaming).toBe(true);
	});
});

describe("joining the archived and live halves", () => {
	/** An archived message: `compacted:N`, numbered against the whole branch. */
	const archived = (index: number, text: string): ChatMessage => ({
		role: "user",
		id: `compacted:${index}`,
		index,
		timestamp: 1000 + index,
		content: [{ type: "text", text }],
	});

	test("keeps the scrollback a compaction archived", () => {
		/*
		 * The case that was silently broken. After a compaction the live half starts
		 * again at index 0, so its indexes collide with the archived half's, and
		 * matching by index dropped every archived message as a duplicate of a message
		 * it shared nothing with.
		 */
		const live = [
			{ ...user(0, "kept question"), timestamp: 2000 },
			{ ...assistant(1, "kept answer"), timestamp: 2001 },
		];
		const merged = mergeTranscript([archived(0, "old question"), archived(1, "old answer")], live);
		expect(merged.map((message) => message.id)).toEqual([
			"compacted:0",
			"compacted:1",
			"msg:0",
			"msg:1",
		]);
	});

	test("draws a message held by both halves once, preferring the live copy", () => {
		const shared = archived(4, "shared turn");
		const live = [{ ...shared, id: "msg:0", index: 0 }];
		const merged = mergeTranscript([archived(3, "older"), shared], live);
		expect(merged.map((message) => message.id)).toEqual(["compacted:3", "msg:0"]);
	});

	test("two different pictures in the same millisecond stay two", () => {
		const picture = (index: number, data: string, id: string): ChatMessage => ({
			role: "user",
			id: id as ChatMessage["id"],
			index,
			timestamp: 9,
			content: [{ type: "image", mimeType: "image/png", data }],
		});
		const merged = mergeTranscript(
			[picture(1, "AAAA", "compacted:1")],
			[picture(0, "BBBB", "msg:0")],
		);
		expect(merged).toHaveLength(2);
		expect(
			mergeTranscript([picture(1, "AAAA", "compacted:1")], [picture(0, "AAAA", "msg:0")]),
		).toHaveLength(1);
	});

	test("a different message in the same millisecond, even of the same length, is kept", () => {
		const live = [{ ...user(0, "abcd"), timestamp: 5 }];
		const archivedTwin: ChatMessage = { ...archived(3, "wxyz"), timestamp: 5 };
		expect(mergeTranscript([archivedTwin], live).map((message) => message.id)).toEqual([
			"compacted:3",
			"msg:0",
		]);
	});

	test("a helper's notice restamped on disk is drawn once", () => {
		const notice = (id: string, index: number, timestamp: number): ChatMessage => ({
			role: "custom",
			customType: "subagent-notification",
			id: id as ChatMessage["id"],
			index,
			timestamp,
			content: [{ type: "text", text: "helper a1 finished" }],
		});
		expect(mergeTranscript([notice("compacted:2", 2, 10)], [notice("msg:0", 0, 11)])).toHaveLength(
			1,
		);
	});

	test("a result restamped on disk is drawn once, and two that say the same are both drawn", () => {
		const result = (id: string, timestamp: number, watchId: string): ChatMessage => ({
			role: "custom",
			customType: "mica:github-watch-completion",
			id: id as ChatMessage["id"],
			index: 0,
			timestamp,
			content: [{ type: "text", text: "A watch finished." }],
			details: { watchId },
		});
		const merged = mergeTranscript(
			[result("compacted:1", 5, "first"), result("compacted:2", 10, "second")],
			[result("msg:0", 11, "second")],
		);
		expect(merged.map(({ id }) => id as string)).toEqual(["compacted:1", "msg:0"]);
	});
});

describe("a running compaction", () => {
	test("is visible while it runs, and carries what started it", () => {
		const running = apply([{ type: "compaction.start", reason: "threshold" }]);
		expect(running.compaction).toEqual({ reason: "threshold" });
	});

	test("clears however it ends", () => {
		for (const end of [
			{ type: "compaction.end", reason: "manual", aborted: true },
			{ type: "compaction.end", reason: "manual", aborted: false },
			{ type: "compaction.end", reason: "overflow", aborted: false, errorMessage: "no" },
		] as const) {
			const timeline = apply([{ type: "compaction.start", reason: "manual" }, end]);
			expect(timeline.compaction).toBeNull();
		}
	});

	test("nothing is running on a fresh timeline", () => {
		expect(emptyTimeline().compaction).toBeNull();
	});
});
