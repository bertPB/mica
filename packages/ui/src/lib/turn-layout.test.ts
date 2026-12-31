import { describe, expect, test } from "bun:test";
import type { ChatMessage, ModelChange } from "@mica/protocol";
import {
	type LayoutInput,
	layoutTurns,
	NO_FOLDS,
	revealTurn,
	type TranscriptRow,
	type TurnGeometry,
} from "./turn-layout.ts";
import { groupTurns, interleaveModelChanges, transcriptBlocks } from "./turns.ts";

const GEOMETRY: TurnGeometry = { turn: 26, part: 12, step: 40, strips: 4 };

function user(index: number, extra: object = {}): ChatMessage {
	return {
		role: "user",
		id: `msg:${index}`,
		index,
		timestamp: index * 1000,
		content: [{ type: "text", text: `ask ${index}` }],
		...extra,
	};
}

function agent(index: number, content?: ChatMessage["content"]): ChatMessage {
	return {
		role: "assistant",
		id: `msg:${index}`,
		index,
		timestamp: index * 1000,
		content: content ?? [{ type: "text", text: `answer ${index}` }],
	};
}

const tool = (index: number): ChatMessage =>
	agent(index, [{ type: "toolCall", id: `call_${index}`, name: "bash", arguments: {} }]);

function input(
	messages: readonly ChatMessage[],
	extra: Partial<LayoutInput> = {},
	changes: readonly ModelChange[] = [],
): LayoutInput {
	return {
		turns: groupTurns(interleaveModelChanges(transcriptBlocks(messages, {}), changes)),
		folded: NO_FOLDS,
		pending: false,
		activity: false,
		geometry: GEOMETRY,
		...extra,
	};
}

/** `count` turns of one question and one answer. */
const asked = (count: number): ChatMessage[] =>
	Array.from({ length: count }, (_, turn) => [user(turn * 2 + 1), agent(turn * 2 + 2)]).flat();

const folding = (from: LayoutInput, ...indexes: number[]): LayoutInput => ({
	...from,
	folded: new Set(indexes.map((index) => from.turns[index]?.key ?? "")),
});

const shape = (rows: readonly TranscriptRow[]) =>
	rows.map((row) =>
		row.kind === "fold" ? `fold ${row.depth} +${row.gap}` : `${row.sheet ?? "bare"} +${row.gap}`,
	);

describe("laying out the turns", () => {
	test("the agent's work between two messages of yours is one card", () => {
		const { rows, starts } = layoutTurns(
			input([
				user(1),
				agent(2),
				tool(3),
				agent(4),
				user(5, { steering: true }),
				agent(6),
				user(7),
				agent(8),
			]),
		);

		expect(shape(rows)).toEqual([
			"bare +26",
			"first +12",
			"middle +0",
			"last +0",
			"bare +12",
			"only +12",
			"bare +26",
			"only +12",
		]);
		expect(starts.map(({ row, gap }) => [row, gap])).toEqual([
			[0, 26],
			[6, 26],
		]);
		expect(starts.map(({ cards }) => cards)).toEqual([
			[
				{ row: 1, gap: 12, end: 4 },
				{ row: 5, gap: 12, end: 6 },
			],
			[{ row: 7, gap: 12, end: 8 }],
		]);
	});

	test("a model change splits the card", () => {
		const change: ModelChange = {
			id: "c1",
			timestamp: 2_500,
			to: { provider: "openai", id: "gpt" },
			actor: "you",
		};
		const { rows } = layoutTurns(input([user(1), agent(2), agent(3)], {}, [change]));

		expect(shape(rows)).toEqual(["bare +26", "only +12", "bare +12", "only +12"]);
	});

	test("the line that says the agent works closes the card it belongs to", () => {
		const waiting = layoutTurns(input([user(1)], { activity: true })).rows;
		const working = layoutTurns(input([user(1), tool(2)], { activity: true })).rows;

		expect(shape(waiting)).toEqual(["bare +26", "only +12"]);
		expect(shape(working)).toEqual(["bare +26", "first +12", "last +0"]);
	});

	test("turns folded next to each other lie on one another", () => {
		const { rows, starts } = layoutTurns(folding(input(asked(5)), 0, 1, 3));

		expect(shape(rows)).toEqual([
			"fold 2 +26",
			"fold 1 +0",
			"bare +26",
			"only +12",
			"fold 1 +26",
			"bare +26",
			"only +12",
		]);
		expect(starts.map(({ row, gap }) => [row, gap])).toEqual([
			[0, 26],
			[1, 0],
			[2, 26],
			[4, 26],
			[5, 26],
		]);
	});

	test("the newest turn never folds, until another one is on its way", () => {
		const from = folding(input(asked(2)), 0, 1);

		expect(layoutTurns(from).rows.at(-1)?.kind).toBe("item");
		expect(layoutTurns({ ...from, pending: true }).rows.at(-1)?.kind).toBe("fold");
	});

	test("a search result opens the folded turn it is in", () => {
		const from = folding(input(asked(3)), 0, 1);

		const opened = revealTurn(from.turns, from.folded, "message:msg:2");
		expect([...opened]).toEqual([from.turns[1]?.key ?? ""]);
		// Nothing changes for a row that is already on the page.
		expect(revealTurn(from.turns, from.folded, "message:msg:6")).toBe(from.folded);
		expect(revealTurn(from.turns, from.folded, undefined)).toBe(from.folded);
	});
});
