import { describe, expect, test } from "bun:test";
import { type ChatMessage, type ModelChange, SUBAGENT_NOTICE_TYPE } from "@mica/protocol";
import type { ToolActivity } from "./timeline.ts";
import {
	groupTurns,
	interleaveModelChanges,
	transcriptBlocks,
	turnElapsed,
	turnMessages,
} from "./turns.ts";

let next = 0;
const at = (): number => {
	next += 1;
	return next;
};

function said(text: string, extra: object = {}): ChatMessage {
	const index = at();
	return {
		role: "user",
		id: `msg:${index}`,
		index,
		timestamp: index * 1000,
		content: [{ type: "text", text }],
		...extra,
	};
}

function assistant(content: ChatMessage["content"], extra: object = {}): ChatMessage {
	const index = at();
	return {
		role: "assistant",
		id: `msg:${index}`,
		index,
		timestamp: index * 1000,
		content,
		...extra,
	};
}

const step = (name: string): ChatMessage =>
	assistant([{ type: "toolCall", id: `call_${next + 1}`, name, arguments: {} }]);

const answered = (text: string, extra: object = {}): ChatMessage =>
	assistant([{ type: "text", text }], extra);

/** A message that says something and makes a call, the shape omp writes most often. */
const spoke = (text: string, name: string): ChatMessage =>
	assistant([
		{ type: "text", text },
		{ type: "toolCall", id: `call_${next + 1}`, name, arguments: {} },
	]);

/** A message whose only words are a reasoning block, plus a call. */
const reasoned = (thinking: string, name: string): ChatMessage =>
	assistant([
		{ type: "thinking", thinking },
		{ type: "toolCall", id: `call_${next + 1}`, name, arguments: {} },
	]);

function result(toolCallId: string): ChatMessage {
	const index = at();
	return {
		role: "toolResult",
		id: `msg:${index}`,
		index,
		timestamp: index * 1000,
		toolCallId,
		toolName: "bash",
		isError: false,
		content: [{ type: "text", text: "output" }],
	};
}

function helperNotice(): ChatMessage {
	const index = at();
	return {
		role: "custom",
		customType: SUBAGENT_NOTICE_TYPE,
		display: true,
		id: `msg:${index}`,
		index,
		timestamp: index * 1000,
		content: [{ type: "text", text: "done" }],
		details: { id: "a1", status: "completed" },
	};
}

const noTools: Record<string, ToolActivity> = {};
const turnsOf = (messages: readonly ChatMessage[], changes: readonly ModelChange[] = []) =>
	groupTurns(interleaveModelChanges(transcriptBlocks(messages, noTools), changes));

describe("grouping a turn of calls", () => {
	test("consecutive calls become one run", () => {
		const blocks = transcriptBlocks(
			[said("go"), step("bash"), step("todo"), step("bash"), answered("done")],
			noTools,
		);

		expect(blocks.map((block) => block.kind)).toEqual(["message", "run", "message"]);
		const run = blocks[1];
		if (run?.kind !== "run") throw new Error("expected a run of calls");
		expect(run.calls.map((call) => call.part.name)).toEqual(["bash", "todo", "bash"]);
	});

	test("keeps a live run key while the call id fills in", () => {
		const named = step("bash");
		const partial: ChatMessage = {
			...named,
			content: [{ type: "toolCall", id: "", name: "", arguments: {} }],
		};
		const runId = (message: ChatMessage) => {
			const block = transcriptBlocks([message], noTools)[0];
			return block?.kind === "run" ? block.id : undefined;
		};

		expect(runId(partial)).toBe(named.id);
		expect(runId(named)).toBe(named.id);
	});

	test("a step that ended on a provider error gets its own block", () => {
		const failure = { stopReason: "error", errorMessage: "flagged" };
		const failed = { ...step("bash"), ...failure } as ChatMessage;
		const thought = assistant([{ type: "thinking", thinking: "hmm" }], failure);

		for (const message of [failed, thought]) {
			const blocks = transcriptBlocks([said("go"), step("bash"), message], noTools, true);
			expect(blocks.some((block) => block.kind === "message" && block.message === message)).toBe(
				true,
			);
		}
	});

	test("a sentence ends a run and the next call starts another", () => {
		// Prose between two calls is the agent explaining itself, which is worth reading.
		const blocks = transcriptBlocks(
			[said("go"), step("bash"), answered("here is why"), step("todo")],
			noTools,
		);

		expect(blocks.map((block) => block.kind)).toEqual(["message", "run", "message", "run"]);
	});

	test("a call carried by a sentence is drawn as words and folded as work", () => {
		/*
		 * The common shape: the agent says what it is about to do and calls the tool in
		 * the same message. The sentence is read, the call belongs in the row under it.
		 */
		const mixed = spoke("Now the fix.", "edit");
		const blocks = transcriptBlocks([said("go"), mixed, step("bash")], noTools);

		expect(blocks.map((block) => block.kind)).toEqual(["message", "message", "run"]);
		const words = blocks[1];
		if (words?.kind !== "message") throw new Error("expected the sentence");
		expect(words.foldsCalls).toBe(true);
		const run = blocks[2];
		if (run?.kind !== "run") throw new Error("expected a run of calls");
		expect(run.calls.map((call) => call.part.name)).toEqual(["edit", "bash"]);
	});

	test("a reasoning block the reader has hidden leaves its calls in the run", () => {
		const thought = reasoned("weighing it up", "read");
		const shown = transcriptBlocks([said("go"), thought, step("bash")], noTools);
		expect(shown.map((block) => block.kind)).toEqual(["message", "message", "run"]);

		// Hidden, the message draws nothing, so it must not open a block of its own.
		const hidden = transcriptBlocks([said("go"), thought, step("bash")], noTools, true);
		expect(hidden.map((block) => block.kind)).toEqual(["message", "run"]);
		const run = hidden[1];
		if (run?.kind !== "run") throw new Error("expected a run of calls");
		expect(run.calls).toHaveLength(2);
	});

	test("a navigation target keeps its hidden reasoning without revealing the others", () => {
		const target = reasoned("target reasoning", "read");
		const other = reasoned("other reasoning", "read");
		const blocks = transcriptBlocks([target, other], noTools, true, target.id);

		expect(blocks.flatMap((block) => (block.kind === "message" ? [block.message.id] : []))).toEqual(
			[target.id],
		);
	});

	test("a tool result a card already shows does not break the run", () => {
		const first = step("bash");
		const callId = first.content[0]?.type === "toolCall" ? first.content[0].id : "";
		const tools: Record<string, ToolActivity> = {
			[callId]: { toolCallId: callId, toolName: "bash", arguments: {}, status: "ok", output: "ok" },
		};
		const blocks = transcriptBlocks([said("go"), first, result(callId), step("todo")], tools);

		expect(blocks.map((block) => block.kind)).toEqual(["message", "run"]);
	});

	test("a tool result no card shows stands on its own and breaks the run", () => {
		// History read off disk carries no tool events, so this message is the only record.
		const blocks = transcriptBlocks(
			[said("go"), step("bash"), result("call_missing"), step("todo")],
			noTools,
		);

		expect(blocks.map((block) => block.kind)).toEqual(["message", "run", "message", "run"]);
	});

	test("a message with nothing in it leaves no row and does not break the run", () => {
		const blocks = transcriptBlocks(
			[said("go"), step("bash"), assistant([]), step("todo")],
			noTools,
		);

		expect(blocks.map((block) => block.kind)).toEqual(["message", "run"]);
	});
});

describe("grouping what the user asked with what came of it", () => {
	test("a turn runs from one prompt to the next", () => {
		const first = said("first");
		const second = said("second");
		const turns = turnsOf([first, step("bash"), answered("one"), second, answered("two")]);

		expect(turns.map((turn) => turn.prompt?.id)).toEqual([first.id, second.id]);
		expect(turns.map((turn) => turn.items.length)).toEqual([3, 2]);
	});

	test("a message that steered the turn stays inside it", () => {
		const turns = turnsOf([
			said("go"),
			step("bash"),
			said("also the tests", { steering: true }),
			answered("done"),
		]);

		expect(turns).toHaveLength(1);
		expect(turns[0]?.items).toHaveLength(4);
	});

	test("a helper that reports back does not start a turn", () => {
		expect(
			turnsOf([said("go"), answered("started"), helperNotice(), answered("done")]),
		).toHaveLength(1);
	});

	test("work before the first prompt is a turn without one", () => {
		const turns = turnsOf([answered("left over"), said("go"), answered("done")]);

		expect(turns).toHaveLength(2);
		expect(turns[0]?.prompt).toBeUndefined();
	});

	test("a turn keeps its key when older history joins it from the front", () => {
		const start = [said("go"), step("bash")];
		const rest = [answered("half way"), answered("done")];

		expect(turnsOf([...start, ...rest])[0]?.key).toBe(turnsOf(rest)[0]?.key);
	});

	test("lists a message once for its words and once for its calls", () => {
		const mixed = spoke("Now the fix.", "edit");
		const [turn] = turnsOf([said("go"), mixed]);
		if (!turn) throw new Error("expected a turn");

		expect(turnMessages(turn).filter((message) => message === mixed)).toHaveLength(2);
	});
});

describe("timing a turn", () => {
	test("runs from the prompt to the end of the last answer", () => {
		const turns = turnsOf([
			said("go"),
			step("bash"),
			answered("done", { durationMs: 4_500 }),
			said("and this"),
			answered("yes"),
		]);

		expect(turns.map(turnElapsed)).toEqual([6_500, 1_000]);
	});

	test("says nothing about a turn nobody answered", () => {
		const [turn] = turnsOf([said("go")]);
		if (!turn) throw new Error("expected a turn");

		expect(turnElapsed(turn)).toBeUndefined();
	});
});

describe("drawing a model change where it happened", () => {
	const change = (id: string, timestamp: number): ModelChange => ({
		id,
		timestamp,
		to: { provider: "openai", id: "gpt-5.6-luna" },
		actor: "you",
	});

	test("a change lands between the blocks it happened between", () => {
		const messages = [said("go"), answered("one"), answered("two")];
		const blocks = transcriptBlocks(messages, noTools);
		// Between the two answers, so it belongs after the first and before the second.
		const between = (messages[1]?.timestamp ?? 0) + 1;
		const items = interleaveModelChanges(blocks, [change("mid", between)]);

		expect(items.map((item) => item.kind)).toEqual(["block", "block", "change", "block"]);
	});

	test("a change during a run ends it, so later calls are drawn below the switch", () => {
		const messages = [said("go"), step("bash"), step("read"), step("edit")];
		const between = (messages[2]?.timestamp ?? 0) + 1;
		const items = interleaveModelChanges(transcriptBlocks(messages, noTools), [
			change("mid", between),
		]);

		expect(
			items.map((item) =>
				item.kind === "change"
					? "change"
					: item.block.kind === "run"
						? item.block.calls.map(({ part }) => part.name)
						: "message",
			),
		).toEqual(["message", ["bash", "read"], "change", ["edit"]]);
	});

	test("a change newer than everything still draws, at the end", () => {
		const messages = [said("go"), answered("one")];
		const blocks = transcriptBlocks(messages, noTools);
		const newest = change("now", (messages[1]?.timestamp ?? 0) + 1000);
		const items = interleaveModelChanges(blocks, [newest]);

		expect(items[items.length - 1]).toEqual({ kind: "change", change: newest });
	});

	test("changes after the first prompt are drawn exactly once", () => {
		const prompt = said("go");
		const blocks = transcriptBlocks([prompt, answered("one"), answered("two")], noTools);
		const changes = [
			change("a", prompt.timestamp),
			change("b", prompt.timestamp + 1500),
			change("c", prompt.timestamp + 99000),
		];
		const items = interleaveModelChanges(blocks, changes);

		expect(items.filter((item) => item.kind === "change")).toHaveLength(3);
		expect(items.filter((item) => item.kind === "block")).toHaveLength(blocks.length);
	});

	test("hides setup model and thinking changes before the first prompt", () => {
		const prompt = said("go");
		const setup = change("setup", prompt.timestamp - 2);
		const thinking: ModelChange = {
			...change("thinking", prompt.timestamp - 1),
			thinkingLevel: "high",
		};
		const later = change("later", prompt.timestamp + 1);
		const blocks = transcriptBlocks([prompt, answered("one")], noTools);
		expect(
			interleaveModelChanges(blocks, [setup, thinking, later]).filter(
				(item) => item.kind === "change",
			),
		).toEqual([{ kind: "change", change: later }]);
		expect(interleaveModelChanges([], [setup])).toEqual([]);
	});

	test("no changes leaves the blocks alone", () => {
		const blocks = transcriptBlocks([said("go"), answered("one")], noTools);

		expect(interleaveModelChanges(blocks, [])).toEqual(
			blocks.map((block) => ({ kind: "block", block })),
		);
	});
});
