/** A model's effort scale: the mark that shows a step on it, and the rows the model menu lists. */
import type { ModelInfo, ModelRef, ThinkingLevel } from "@mica/protocol";
import { effortLevels, modelKey, modelLabel, resolveModelEffort } from "./models.ts";

/** The mark is always this many squares, at every stop and for every model. */
export const EFFORT_MARK_SQUARES = 4;

/**
 * How many of the four squares are filled. A scale of more than four stops compresses, so
 * neighbouring stops can share a count; the word beside the mark carries the exact stop.
 */
export function effortMarkFill(
	level: ThinkingLevel | undefined,
	levels: readonly ThinkingLevel[],
): number {
	if (level === undefined) return 0;
	const at = levels.indexOf(level);
	if (at < 0) return 0;
	return Math.ceil(((at + 1) / levels.length) * EFFORT_MARK_SQUARES);
}

/**
 * Step effort by one stop, wrapping at both ends.
 *
 * `⌘.` is the whole scale in four presses and the HUD confirms every one, so wrapping
 * costs less than a dead key at the top. A level the model does not advertise is skipped
 * by construction — `levels` is only ever what it advertises.
 */
export function stepEffort(
	current: ThinkingLevel | undefined,
	levels: readonly ThinkingLevel[],
	direction: 1 | -1,
): ThinkingLevel | undefined {
	if (levels.length === 0) return undefined;
	const at = current === undefined ? -1 : levels.indexOf(current);
	if (at < 0) return levels[direction === 1 ? 0 : levels.length - 1];
	return levels[(at + direction + levels.length) % levels.length];
}

/** One row of the palette: a model, and the stop currently chosen for it. */
export type EffortPairing = {
	key: string;
	model: ModelInfo;
	/** `anthropic/claude-opus-5` — the fallback label, and what the filter reads. */
	id: string;
	/** What the row is called: the catalog name, or `provider/id` when it has none. */
	name: string;
	/** Every stop this model advertises, in its own order. The rail walks these. */
	levels: ThinkingLevel[];
	/** The stop the row starts on. `undefined` when the model advertises no scale. */
	level: ThinkingLevel | undefined;
	/** Context window, the only figure in this surface. Absent when unadvertised. */
	contextWindow?: number;
	current: boolean;
	/**
	 * Why this model cannot be chosen — a context window too small to hold the
	 * conversation, today. Shown rather than hidden: the row exists, and saying why it is
	 * out of reach is more use than quietly dropping it.
	 */
	reason?: string;
};

/**
 * One row per model, carrying the stops it advertises.
 *
 * A row is a model, not a model × stop: sixty-three rows for nine models buried the
 * catalog in its own effort scale. The stop is chosen **inside** the row, by the rail on
 * the highlighted one, which is where the old picker put it.
 *
 * The starting stop is `resolveModelEffort`, so a model the session has already run at
 * some effort opens on that effort rather than on the session default.
 */
export function effortPairings(
	models: readonly ModelInfo[],
	current: { model: ModelRef | undefined; level: ThinkingLevel | undefined },
	reasonFor?: (model: ModelInfo) => string | undefined,
	history: ReadonlyMap<string, ThinkingLevel | undefined> = new Map(),
): EffortPairing[] {
	const currentKey = current.model ? modelKey(current.model) : undefined;
	const rows = models.map((model) => {
		const id = modelKey(model);
		const levels = effortLevels(model);
		const reason = reasonFor?.(model);
		return {
			key: id,
			model,
			id,
			name: modelLabel(model),
			levels,
			level: resolveModelEffort(model, levels, current.level, undefined, history),
			contextWindow: model.contextWindow,
			current: id === currentKey,
			...(reason !== undefined ? { reason } : {}),
		};
	});
	/*
	 * Current model first, then the configured order. Not recency: the list is a map, and
	 * a map that moves is not a map.
	 */
	const at = rows.findIndex((row) => row.current);
	if (at > 0) rows.unshift(...rows.splice(at, 1));
	return rows;
}

/**
 * Filter over the model name and `provider/id`.
 *
 * Tokens are space-separated and order-free, so `anth opus` and `opus anth` both reach
 * `anthropic/claude-opus-5`. Every token must be the **prefix of a word**, where
 * `anthropic/claude-opus-5` is the four words `anthropic claude opus 5`.
 *
 * Prefix-of-word rather than a free subsequence, which is what "fuzzy" usually buys: a
 * subsequence lets `op` match `openai/gpt` across the boundary, so a two-letter query
 * keeps almost the whole list and the count in the corner stops meaning anything. Typing
 * more has to narrow, or the filter is decoration.
 *
 * Stops are not matched. Effort is not searched for, it is stepped on the row.
 */
export function filterPairings(rows: readonly EffortPairing[], query: string): EffortPairing[] {
	const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return [...rows];
	return rows.filter((row) => {
		const words = `${row.id} ${row.name}`
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter(Boolean);
		return tokens.every((token) => words.some((word) => word.startsWith(token)));
	});
}
