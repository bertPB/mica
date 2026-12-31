import { describe, expect, test } from "bun:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { SessionEvent } from "@mica/protocol";
import { SessionEventAssembler } from "./events.ts";

/** A base Pi assistant message part way through being written. */
function partial(text: string): Record<string, unknown> {
	return { role: "assistant", content: [{ type: "text", text }], timestamp: 1 };
}

function update(text: string, inner: Record<string, unknown>): AgentSessionEvent {
	return {
		type: "message_update",
		message: partial(text),
		assistantMessageEvent: inner,
	} as unknown as AgentSessionEvent;
}

describe("SessionEventAssembler on a streamed reply", () => {
	test("forwards every token once, and the whole message only at a part's edges", () => {
		const events: SessionEvent[] = [];
		const assembler = new SessionEventAssembler((event) => events.push(event));
		assembler.seed(4);

		assembler.handle({
			type: "message_start",
			message: partial(""),
		} as unknown as AgentSessionEvent);
		assembler.handle(update("", { type: "text_start", contentIndex: 0 }));
		const tokens = 400;
		let text = "";
		for (let index = 0; index < tokens; index += 1) {
			text += "x";
			assembler.handle(update(text, { type: "text_delta", contentIndex: 0, delta: "x" }));
		}
		assembler.handle(update(text, { type: "text_end", contentIndex: 0 }));
		assembler.handle({
			type: "message_end",
			message: partial(text),
		} as unknown as AgentSessionEvent);

		const kinds = events.map((event) => event.type);
		expect(kinds.filter((kind) => kind === "part.delta")).toHaveLength(tokens);
		// A snapshot per token carried the whole message so far each time: quadratic
		// bytes for one reply. Now only the start and the end of a part carry one.
		expect(kinds.filter((kind) => kind === "message.snapshot")).toHaveLength(2);

		const end = events.find((event) => event.type === "part.end");
		if (end?.type !== "part.end") throw new Error("no part.end was emitted");
		expect(end.part).toEqual({ type: "text", text });
		expect(end.messageId).toBe("msg:4");

		const last = events.at(-1);
		if (last?.type !== "message.end") throw new Error("the reply did not end");
		expect(last.message.content).toEqual([{ type: "text", text }]);
	});

	test("a part opens empty even when base Pi's partial already holds its first tokens", () => {
		const events: SessionEvent[] = [];
		const assembler = new SessionEventAssembler((event) => events.push(event));
		assembler.handle({
			type: "message_start",
			message: partial("Yes"),
		} as unknown as AgentSessionEvent);
		assembler.handle(update("Yes, I", { type: "text_start", contentIndex: 0 }));
		const snapshot = events.at(-1);
		if (snapshot?.type !== "message.snapshot") throw new Error("no snapshot at the part's start");
		expect(snapshot.message.content).toEqual([{ type: "text", text: "" }]);
	});

	test("a tool call's arguments are kept current through its deltas", () => {
		const events: SessionEvent[] = [];
		const assembler = new SessionEventAssembler((event) => events.push(event));
		const call = (args: Record<string, unknown>) => ({
			role: "assistant",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: args }],
			timestamp: 1,
		});
		assembler.handle({ type: "message_start", message: call({}) } as unknown as AgentSessionEvent);
		assembler.handle({
			type: "message_update",
			message: call({}),
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0 },
		} as unknown as AgentSessionEvent);
		assembler.handle({
			type: "message_update",
			message: call({ path: "a.ts" }),
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"path":"a.ts"}' },
		} as unknown as AgentSessionEvent);
		const toolcalls = events.filter((event) => event.type === "part.toolcall");
		expect(toolcalls.at(-1)).toMatchObject({ name: "read", arguments: { path: "a.ts" } });
	});
});

describe("SessionEventAssembler on compaction", () => {
	const run = (...raw: Record<string, unknown>[]): SessionEvent[] => {
		const events: SessionEvent[] = [];
		const assembler = new SessionEventAssembler((event) => events.push(event));
		for (const event of raw) assembler.handle(event as unknown as AgentSessionEvent);
		return events;
	};

	test("reports the start, and resets the transcript before reporting the end", () => {
		const events = run(
			{ type: "compaction_start", reason: "threshold" },
			{
				type: "compaction_end",
				reason: "threshold",
				aborted: false,
				result: { summary: "a summary", details: { mica: { method: "snapcompact" } } },
			},
		);
		expect(events.map((event) => event.type)).toEqual([
			"compaction.start",
			"transcript.reset",
			"compaction.end",
		]);
		expect(events[0]).toEqual({ type: "compaction.start", reason: "threshold" });
		expect(events[2]).toEqual({
			type: "compaction.end",
			reason: "threshold",
			aborted: false,
			method: "snapcompact",
		});
	});

	test("a cancelled compaction leaves the transcript alone and carries no message", () => {
		const events = run({
			type: "compaction_end",
			reason: "manual",
			aborted: true,
			result: undefined,
		});
		expect(events).toEqual([{ type: "compaction.end", reason: "manual", aborted: true }]);
	});

	test("a failure carries its message, which used to be silent", () => {
		const events = run({
			type: "compaction_end",
			reason: "overflow",
			aborted: false,
			result: undefined,
			errorMessage: "the summariser refused",
		});
		expect(events).toEqual([
			{
				type: "compaction.end",
				reason: "overflow",
				aborted: false,
				errorMessage: "the summariser refused",
			},
		]);
	});

	test("an unknown reason is still reported rather than dropped", () => {
		const events = run({ type: "compaction_start", reason: "something-new" });
		expect(events).toEqual([{ type: "compaction.start", reason: "threshold" }]);
	});

	test("base Pi's own summary reports no method", () => {
		const events = run({
			type: "compaction_end",
			reason: "manual",
			aborted: false,
			result: { summary: "a summary" },
		});
		expect(events.at(-1)).toEqual({ type: "compaction.end", reason: "manual", aborted: false });
	});
});
