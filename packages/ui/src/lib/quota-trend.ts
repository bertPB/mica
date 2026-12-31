/**
 * Put the quota readings and the turn ledger on one timeline.
 *
 * A reading says what the whole subscription had used at a moment. A turn record says
 * what one turn spent. Neither can be turned into the other, so the only honest join
 * is by time: between two readings, what ran, and how far did the reading move.
 *
 * Everything here is derived rather than stored. Whether turns overlapped is interval
 * intersection over spans the ledger already holds, so nothing has to be written down
 * at the time and nothing has to be trusted afterwards.
 *
 * The rejection rules matter more than the arithmetic. An interval is only worth
 * comparing when the movement it shows can be attributed to the turns inside it, and
 * three things break that. Each one is marked rather than dropped, so a view can show
 * how much of the series was usable instead of quietly presenting the remainder.
 */
import type { QuotaSample, TurnUsageRecord } from "@mica/protocol";

/** Why an interval cannot be compared. Absent when it can. */
export type QuotaIntervalProblem =
	/** The window reset inside it, so the reading fell for a reason no turn caused. */
	| "reset"
	/** Turns from more than one session ran, so no one session's tokens explain the move. */
	| "overlapped"
	/** Nothing ran, so there is nothing to attribute a move to. */
	| "idle"
	/** One of the two readings did not carry a fraction. */
	| "unread";

export type QuotaTokenSums = {
	input: number;
	output: number;
	reasoning: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
};

export type QuotaInterval = {
	limitId: string;
	label: string;
	/** The two readings this interval lies between. */
	from: number;
	to: number;
	/** Where the reading stood at each end, when both were given. */
	fromFraction?: number;
	toFraction?: number;
	/** How far it moved. Absent when either end was unread. */
	delta?: number;
	/** Turns that both started and finished inside the interval. */
	turnIds: string[];
	sessionIds: string[];
	tokens: QuotaTokenSums;
	/** Absent when the interval can be compared. */
	problem?: QuotaIntervalProblem;
};

const zeroTokens = (): QuotaTokenSums => ({
	input: 0,
	output: 0,
	reasoning: 0,
	cacheRead: 0,
	cacheWrite: 0,
	total: 0,
});

/** Whether two turns were ever running at the same moment. */
function overlaps(left: TurnUsageRecord, right: TurnUsageRecord): boolean {
	return left.startedAt <= right.endedAt && right.startedAt <= left.endedAt;
}

/**
 * Whether turns from more than one session were running together.
 *
 * Two turns of the *same* session cannot overlap, and two turns of different sessions
 * that ran at separate times are both attributable. What breaks an interval is
 * concurrency across sessions, because then no single session's tokens explain the
 * movement.
 */
function hasCrossSessionOverlap(turns: readonly TurnUsageRecord[]): boolean {
	for (let index = 0; index < turns.length; index += 1) {
		for (let other = index + 1; other < turns.length; other += 1) {
			const left = turns[index];
			const right = turns[other];
			if (!left || !right) continue;
			if (left.sessionId === right.sessionId) continue;
			if (overlaps(left, right)) return true;
		}
	}
	return false;
}

function readingOf(sample: QuotaSample, limitId: string): number | undefined {
	return sample.limits.find((limit) => limit.id === limitId)?.usedFraction;
}

function labelOf(samples: readonly QuotaSample[], limitId: string): string {
	for (const sample of samples) {
		const found = sample.limits.find((limit) => limit.id === limitId);
		if (found) return found.label;
	}
	return limitId;
}

/**
 * Which provider actually served a turn.
 *
 * The active model, not the configured one. A fallback runs the turn somewhere else,
 * and it is the provider that served it whose quota moved.
 */
function servedBy(turn: TurnUsageRecord): string | undefined {
	return (turn.activeModel ?? turn.configuredModel)?.provider;
}

/**
 * Build one interval per pair of consecutive readings, per limit.
 *
 * `samples` must be oldest first, which is the order the store answers in. Readings
 * are grouped by provider first: two providers sampled at the same moment are two
 * separate series, and a limit id is only unique inside one of them.
 *
 * A turn only counts towards the provider that served it. Without that, a turn on one
 * provider was credited to every provider's limits at once, which showed Anthropic's
 * window moving on tokens a Codex model had spent.
 */
export function quotaIntervals(
	samples: readonly QuotaSample[],
	turns: readonly TurnUsageRecord[],
): QuotaInterval[] {
	const byProvider = new Map<string, QuotaSample[]>();
	for (const sample of samples) {
		const existing = byProvider.get(sample.provider);
		if (existing) existing.push(sample);
		else byProvider.set(sample.provider, [sample]);
	}

	const intervals: QuotaInterval[] = [];
	for (const series of byProvider.values()) {
		for (let index = 1; index < series.length; index += 1) {
			const from = series[index - 1];
			const to = series[index];
			if (!from || !to) continue;
			/*
			 * Every limit either reading mentions, not only the ones both do. A limit that
			 * appears part way through is a real series with a shorter start, and dropping
			 * it would hide it entirely.
			 */
			const limitIds = new Set([
				...from.limits.map((limit) => limit.id),
				...to.limits.map((limit) => limit.id),
			]);
			for (const limitId of limitIds) {
				const fromFraction = readingOf(from, limitId);
				const toFraction = readingOf(to, limitId);
				const inside = turns.filter(
					(turn) =>
						turn.startedAt >= from.at &&
						turn.endedAt <= to.at &&
						servedBy(turn) === series[0]?.provider,
				);
				const tokens = inside.reduce((sums, turn) => {
					const spent = turn.tokens;
					if (!spent) return sums;
					sums.input += spent.input;
					sums.output += spent.output;
					sums.reasoning += spent.reasoning;
					sums.cacheRead += spent.cacheRead;
					sums.cacheWrite += spent.cacheWrite;
					sums.total += spent.total;
					return sums;
				}, zeroTokens());

				const delta =
					fromFraction === undefined || toFraction === undefined
						? undefined
						: toFraction - fromFraction;
				const problem: QuotaIntervalProblem | undefined =
					delta === undefined
						? "unread"
						: delta < 0
							? "reset"
							: inside.length === 0
								? "idle"
								: hasCrossSessionOverlap(inside)
									? "overlapped"
									: undefined;

				intervals.push({
					limitId,
					label: labelOf(samples, limitId),
					from: from.at,
					to: to.at,
					...(fromFraction === undefined ? {} : { fromFraction }),
					...(toFraction === undefined ? {} : { toFraction }),
					...(delta === undefined ? {} : { delta }),
					turnIds: inside.map((turn) => turn.turnId),
					sessionIds: [...new Set(inside.map((turn) => turn.sessionId))],
					tokens,
					...(problem ? { problem } : {}),
				});
			}
		}
	}
	intervals.sort(
		(left, right) => left.from - right.from || left.limitId.localeCompare(right.limitId),
	);
	return intervals;
}

/** The intervals a comparison may use, which is every one with no problem against it. */
export function usableIntervals(intervals: readonly QuotaInterval[]): QuotaInterval[] {
	return intervals.filter((interval) => interval.problem === undefined);
}

export type QuotaTrendSummary = {
	limitId: string;
	label: string;
	/** Intervals for this limit, and how many of them can be compared. */
	intervals: number;
	usable: number;
	/** Total movement and tokens across the usable ones only. */
	deltaFraction: number;
	tokens: QuotaTokenSums;
	/** How many readings were dropped, by reason, so a view can say why. */
	rejected: Record<QuotaIntervalProblem, number>;
};

/**
 * What can be said per limit, without fitting anything.
 *
 * Deliberately totals rather than a rate. A rate implies the relationship is a line
 * through the origin, and whether it is at all is the question phase two asks of this
 * data rather than something to assume while gathering it.
 */
export function quotaTrendSummaries(intervals: readonly QuotaInterval[]): QuotaTrendSummary[] {
	const byLimit = new Map<string, QuotaInterval[]>();
	for (const interval of intervals) {
		const existing = byLimit.get(interval.limitId);
		if (existing) existing.push(interval);
		else byLimit.set(interval.limitId, [interval]);
	}

	const summaries: QuotaTrendSummary[] = [];
	for (const [limitId, group] of byLimit) {
		const usable = usableIntervals(group);
		const tokens = usable.reduce((sums, interval) => {
			sums.input += interval.tokens.input;
			sums.output += interval.tokens.output;
			sums.reasoning += interval.tokens.reasoning;
			sums.cacheRead += interval.tokens.cacheRead;
			sums.cacheWrite += interval.tokens.cacheWrite;
			sums.total += interval.tokens.total;
			return sums;
		}, zeroTokens());
		const rejected: Record<QuotaIntervalProblem, number> = {
			reset: 0,
			overlapped: 0,
			idle: 0,
			unread: 0,
		};
		for (const interval of group) {
			if (interval.problem) rejected[interval.problem] += 1;
		}
		summaries.push({
			limitId,
			label: group[0]?.label ?? limitId,
			intervals: group.length,
			usable: usable.length,
			deltaFraction: usable.reduce((total, interval) => total + (interval.delta ?? 0), 0),
			tokens,
			rejected,
		});
	}
	summaries.sort((left, right) => left.limitId.localeCompare(right.limitId));
	return summaries;
}
