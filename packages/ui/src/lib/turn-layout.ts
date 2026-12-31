/**
 * Where everything in the transcript goes: which rows share a card, how much room is left
 * between them, and which turns the reader folded to one strip.
 *
 * The stack at the top has to know the distances too, so they live here and not in a
 * stylesheet.
 */
import { readNotice } from "./notices.ts";
import { type TranscriptItem, type Turn, transcriptItemKey } from "./turns.ts";

export type TurnGeometry = {
	/** Above every turn. */
	turn: number;
	/** Between the user's message, the agent's card and a rule, inside one turn. */
	part: number;
	/** How far down each folded turn starts below the one it lies on. */
	step: number;
	/** The most strips on screen. Older turns wait behind the one at the top. */
	strips: number;
};

export const DESKTOP_TURNS: TurnGeometry = { turn: 26, part: 12, step: 34, strips: 4 };
export const PHONE_TURNS: TurnGeometry = { turn: 18, part: 8, step: 42, strips: 2 };

/** Turns the reader folded where they stand, by key. */
export type FoldedTurns = ReadonlySet<string>;

export const NO_FOLDS: FoldedTurns = new Set();

/** Which part of the agent's card a row draws. */
export type SheetPart = "only" | "first" | "middle" | "last";

export type TranscriptRow =
	| { kind: "item"; key: string; item: TranscriptItem; gap: number; sheet?: SheetPart }
	| { kind: "activity"; key: string; gap: number; sheet: SheetPart }
	| { kind: "fold"; key: string; turn: Turn; gap: number; depth: number };

export type LayoutInput = {
	turns: readonly Turn[];
	folded: FoldedTurns;
	/** A message that opens a new turn is on its way, so the newest turn here can fold too. */
	pending: boolean;
	/** The agent works and nothing in the newest turn shows it yet. */
	activity: boolean;
	geometry: TurnGeometry;
};

/** One card of the agent's: its first row, the room above that, and the row after its last. */
export type TurnCard = { row: number; gap: number; end: number };

/** A turn, the row it starts with, and what it is drawn as. */
export type TurnStart = {
	turn: Turn;
	row: number;
	gap: number;
	folded: boolean;
	cards: readonly TurnCard[];
};

export type TurnLayout = {
	rows: TranscriptRow[];
	starts: TurnStart[];
	/** Room above whatever follows the last row. */
	tailGap: number;
};

function rowPart(item: TranscriptItem): "slip" | "rule" | "sheet" {
	if (item.kind === "change") return "rule";
	if (item.block.kind === "run") return "sheet";
	const { message } = item.block;
	if (message.role === "user") return "slip";
	return message.role === "custom" && readNotice(message)?.kind === "compaction" ? "rule" : "sheet";
}

function sheetPart(joinsPrevious: boolean, joinsNext: boolean): SheetPart {
	if (joinsPrevious) return joinsNext ? "middle" : "last";
	return joinsNext ? "first" : "only";
}

/** Every row of an open turn, in one card for each stretch of the agent's work. */
function openRows(turn: Turn, activity: boolean, geometry: TurnGeometry): TranscriptRow[] {
	const parts = turn.items.map(rowPart);
	const rows: TranscriptRow[] = turn.items.map((item, index) => {
		const kind = parts[index];
		const joins = kind === "sheet" && parts[index - 1] === "sheet";
		const next = parts[index + 1] ?? (activity ? "sheet" : undefined);
		return {
			kind: "item",
			key: transcriptItemKey(item),
			item,
			gap: index === 0 ? geometry.turn : joins ? 0 : geometry.part,
			...(kind === "sheet" ? { sheet: sheetPart(joins, next === "sheet") } : {}),
		};
	});
	if (activity) {
		const joins = parts.at(-1) === "sheet";
		rows.push({
			kind: "activity",
			key: "activity",
			gap: joins ? 0 : geometry.part,
			sheet: sheetPart(joins, false),
		});
	}
	return rows;
}

function cardsOf(rows: readonly TranscriptRow[], first: number): TurnCard[] {
	const cards: TurnCard[] = [];
	for (const [index, row] of rows.entries()) {
		if (row.kind === "fold" || !row.sheet) continue;
		const end = first + index + 1;
		const card = cards.at(-1);
		if (card && (row.sheet === "middle" || row.sheet === "last")) card.end = end;
		else cards.push({ row: first + index, gap: row.gap, end });
	}
	return cards;
}

export function layoutTurns({
	turns,
	folded,
	pending,
	activity,
	geometry,
}: LayoutInput): TurnLayout {
	const foldable = pending ? turns.length : turns.length - 1;
	const open = turns.map((turn, index) => index >= foldable || !folded.has(turn.key));
	const rows: TranscriptRow[] = [];
	const starts: TurnStart[] = [];
	for (const [index, turn] of turns.entries()) {
		// Strips next to each other lie on one another.
		const gap = !open[index] && open[index - 1] === false ? 0 : geometry.turn;
		if (open[index]) {
			const opened = openRows(turn, activity && index === turns.length - 1, geometry);
			const cards = cardsOf(opened, rows.length);
			starts.push({ turn, row: rows.length, gap, folded: false, cards });
			rows.push(...opened);
			continue;
		}
		starts.push({ turn, row: rows.length, gap, folded: true, cards: [] });
		const next = open.indexOf(true, index);
		rows.push({
			kind: "fold",
			key: `fold:${turn.key}`,
			turn,
			gap,
			depth: (next < 0 ? turns.length : next) - index,
		});
	}
	return { rows, starts, tailGap: pending ? geometry.turn : geometry.part };
}

/** How far a folded turn is set in from both edges together, less for each one below it. */
export function foldInset(depth: number): number {
	return Math.round(110 * (1 - 0.75 ** depth));
}

/** Characters on a line of the reading column, and the height of that line. */
const LINE = { characters: 80, height: 24 };

/**
 * A row's height before it is drawn.
 *
 * Every row that turns out taller or shorter while the reader scrolls back moves the scroll
 * position under them, and on a phone that ends the flick, so a rough height is worth having.
 */
export function estimateRow(row: TranscriptRow, step: number): number {
	if (row.kind === "fold") return row.gap + step;
	if (row.kind === "activity" || row.item.kind === "change" || row.item.block.kind === "run")
		return row.gap + 36;
	const lines = row.item.block.message.content
		.flatMap((part) => (part.type === "text" ? part.text.split("\n") : []))
		.reduce((total, line) => total + Math.ceil(line.length / LINE.characters), 0);
	return row.gap + 24 + lines * LINE.height;
}

/** Unfold the turn that holds a row, if it is folded. */
export function revealTurn(
	turns: readonly Turn[],
	folded: FoldedTurns,
	key: string | undefined,
): FoldedTurns {
	const turn = turns.find((candidate) =>
		candidate.items.some((item) => transcriptItemKey(item) === key),
	);
	if (!turn || !folded.has(turn.key)) return folded;
	return new Set([...folded].filter((held) => held !== turn.key));
}
