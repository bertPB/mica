/**
 * Where a quota window is heading, measured against time actually spent working.
 *
 * The first version of this took the fraction, divided by wall-clock time since the
 * reset, and extended the line. That counts the hours you were asleep as hours of
 * spend, so a window filled in one evening reads as a gentle slope and a window
 * opened ten minutes ago reads as four hundred percent.
 *
 * This measures the climb per *active* minute instead, where active means a turn was
 * running, and then asks how many active minutes are likely left before the reset
 * based on how much of a day you usually work. Both halves come from the turn ledger,
 * which is already on the client for the trend view.
 *
 * The answer is a band rather than a number. A quiet day and a heavy day differ by
 * more than any single figure can honestly express, so the quartiles of your recent
 * daily activity become the edges.
 */
import type { TurnUsageRecord } from "@mica/protocol";

const MINUTE = 60_000;
const DAY = 86_400_000;

/**
 * Turns are bucketed rather than summed.
 *
 * Two turns in different sessions can run at the same moment, and adding their
 * durations would count that minute twice. A bucket is active if anything ran in it,
 * which is the question being asked.
 */
const BUCKET_MS = 5 * MINUTE;

/** Milliseconds in `[from, to)` during which at least one turn was running. */
export function activeMs(
	turns: readonly TurnUsageRecord[],
	from: number,
	to: number,
	bucketMs: number = BUCKET_MS,
): number {
	if (to <= from) return 0;
	const buckets = new Set<number>();
	for (const turn of turns) {
		const start = Math.max(turn.startedAt, from);
		const end = Math.min(turn.endedAt, to);
		if (end < start) continue;
		for (
			let bucket = Math.floor(start / bucketMs);
			// The window is half-open, so a turn ending exactly on `to` does not light
			// the bucket after it.
			bucket <= Math.floor(Math.max(start, end - 1) / bucketMs);
			bucket += 1
		) {
			buckets.add(bucket);
		}
	}
	return buckets.size * bucketMs;
}

/**
 * How much of each recent day was spent working, newest day last.
 *
 * Days with nothing in them count as zero rather than being skipped: a week with two
 * idle days really is a slower week, and dropping them would forecast every week as
 * though it were made only of working days.
 */
export function activityRatios(turns: readonly TurnUsageRecord[], now: number, days = 7): number[] {
	const ratios: number[] = [];
	for (let index = days; index >= 1; index -= 1) {
		const to = now - (index - 1) * DAY;
		ratios.push(activeMs(turns, to - DAY, to) / DAY);
	}
	return ratios;
}

/** Linear-interpolated quantile of an unsorted sample. */
function quantile(values: readonly number[], fraction: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((left, right) => left - right);
	const position = (sorted.length - 1) * fraction;
	const lower = sorted[Math.floor(position)] ?? 0;
	const upper = sorted[Math.ceil(position)] ?? lower;
	return lower + (upper - lower) * (position - Math.floor(position));
}

export type QuotaForecast = {
	/** Where the window lands at its reset at the typical pace. Uncapped. */
	atReset: number;
	/** The same at a quiet pace and a busy one. */
	low: number;
	high: number;
	/** When it would reach 100% at the typical pace, when that happens before the reset. */
	exhaustsAt?: number;
	/** Where a drawn projection should stop, and at what height. */
	until: number;
	untilFraction: number;
	/** Fraction of a day spent working, at the typical pace. Shown so the input is visible. */
	typicalRatio: number;
};

export type ForecastInput = {
	/** Readings since the last reset, oldest first. */
	since: readonly { at: number; fraction: number }[];
	resetsAt: number;
	turns: readonly TurnUsageRecord[];
	now: number;
};

/**
 * Project one window forward.
 *
 * Nothing is claimed without at least twenty minutes of measured activity and an
 * actual rise: below that the rate is noise, and a rate of zero says the window is
 * where it will stay, which the current reading already says.
 */
export function forecastWindow(input: ForecastInput): QuotaForecast | undefined {
	const first = input.since[0];
	const last = input.since.at(-1);
	if (!first || !last || input.resetsAt <= last.at) return undefined;
	const worked = activeMs(input.turns, first.at, last.at);
	const climb = last.fraction - first.fraction;
	if (worked < 20 * MINUTE || climb <= 0) return undefined;

	const ratios = activityRatios(input.turns, input.now);
	const typical = quantile(ratios, 0.5);
	if (typical <= 0) return undefined;
	const quiet = quantile(ratios, 0.25);
	const busy = quantile(ratios, 0.75);

	const perActiveMs = climb / worked;
	const remaining = input.resetsAt - last.at;
	const at = (ratio: number) => last.fraction + perActiveMs * remaining * ratio;
	const atReset = at(typical);

	if (atReset <= 1) {
		return {
			atReset,
			low: at(quiet),
			high: at(busy),
			until: input.resetsAt,
			untilFraction: atReset,
			typicalRatio: typical,
		};
	}
	const exhaustsAt = last.at + (1 - last.fraction) / (perActiveMs * typical);
	return {
		atReset,
		low: at(quiet),
		high: at(busy),
		exhaustsAt,
		until: exhaustsAt,
		untilFraction: 1,
		typicalRatio: typical,
	};
}
