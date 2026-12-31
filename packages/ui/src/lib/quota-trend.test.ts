import { describe, expect, test } from "bun:test";
import type { QuotaSample, TurnUsageRecord } from "@mica/protocol";
import { quotaIntervals, quotaTrendSummaries, usableIntervals } from "./quota-trend.ts";

function sample(at: number, usedFraction?: number, provider = "anthropic"): QuotaSample {
	return {
		at,
		provider,
		limits: [
			{
				id: "five_hour",
				label: "Session",
				...(usedFraction === undefined ? {} : { usedFraction }),
			},
		],
	};
}

function turn(
	turnId: string,
	startedAt: number,
	endedAt: number,
	options: { sessionId?: string; cacheRead?: number; provider?: string } = {},
): TurnUsageRecord {
	return {
		turnId,
		sessionId: options.sessionId ?? "s1",
		cwd: "/work",
		startedAt,
		endedAt,
		activeModel: { provider: options.provider ?? "anthropic", id: "claude-fable-5-1" },
		tokens: {
			input: 10,
			output: 5,
			reasoning: 0,
			cacheRead: options.cacheRead ?? 1_000,
			cacheWrite: 0,
			total: 1_015 + (options.cacheRead ?? 1_000) - 1_000,
		},
	};
}

describe("quotaIntervals", () => {
	test("builds one interval per pair of readings", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.2), sample(3_000, 0.3)],
			[turn("t1", 1_100, 1_200), turn("t2", 2_100, 2_200)],
		);

		expect(intervals).toHaveLength(2);
		expect(intervals[0]).toMatchObject({ from: 1_000, to: 2_000, delta: 0.1, turnIds: ["t1"] });
	});

	test("counts only turns that both started and finished inside", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.2)],
			[
				turn("inside", 1_100, 1_900, { cacheRead: 5_000 }),
				turn("straddles-start", 900, 1_500),
				turn("straddles-end", 1_800, 2_500),
			],
		);

		expect(intervals[0]?.turnIds).toEqual(["inside"]);
		expect(intervals[0]?.tokens.cacheRead).toBe(5_000);
	});

	/*
	 * A window reset makes the reading fall for a reason no turn caused. Comparing
	 * across it would credit the turns inside with a negative movement.
	 */
	test("rejects an interval the window reset inside", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.9), sample(2_000, 0.05)],
			[turn("t1", 1_100, 1_200)],
		);

		expect(intervals[0]?.problem).toBe("reset");
		expect(usableIntervals(intervals)).toEqual([]);
	});

	/*
	 * The rule that answers the objection this whole approach exists for: when two
	 * sessions ran at once, no single session's tokens explain the movement.
	 */
	test("rejects an interval where two sessions ran at the same time", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.2)],
			[
				turn("mine", 1_100, 1_500, { sessionId: "s1" }),
				turn("theirs", 1_400, 1_800, { sessionId: "s2" }),
			],
		);

		expect(intervals[0]?.problem).toBe("overlapped");
	});

	test("accepts two sessions that ran one after the other", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.2)],
			[
				turn("first", 1_100, 1_200, { sessionId: "s1" }),
				turn("second", 1_300, 1_400, { sessionId: "s2" }),
			],
		);

		expect(intervals[0]?.problem).toBeUndefined();
		expect(intervals[0]?.sessionIds).toEqual(["s1", "s2"]);
	});

	/*
	 * One session runs one turn at a time, so its turns cannot really overlap. But a
	 * turn that ends on the same millisecond the next begins counts as an overlap under
	 * inclusive bounds, and rejecting that would throw away ordinary back-to-back work.
	 */
	test("accepts touching turns of one session, which only overlap on a boundary", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.2)],
			[
				turn("first", 1_100, 1_500, { sessionId: "s1" }),
				turn("second", 1_500, 1_800, { sessionId: "s1" }),
			],
		);

		expect(intervals[0]?.problem).toBeUndefined();
		expect(intervals[0]?.turnIds).toEqual(["first", "second"]);
	});

	test("rejects an interval with nothing to attribute a move to", () => {
		const intervals = quotaIntervals([sample(1_000, 0.1), sample(2_000, 0.2)], []);

		expect(intervals[0]?.problem).toBe("idle");
	});

	test("rejects an interval whose reading the provider did not give", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000)],
			[turn("t1", 1_100, 1_200)],
		);

		expect(intervals[0]?.problem).toBe("unread");
		expect(intervals[0]?.delta).toBeUndefined();
	});

	/*
	 * Two providers sampled at the same moment are two series. A limit id is unique
	 * only inside one of them, so pairing across providers would compare unrelated
	 * numbers.
	 */
	test("keeps each provider's series apart", () => {
		const intervals = quotaIntervals(
			[
				sample(1_000, 0.1, "anthropic"),
				sample(1_000, 0.5, "openai-codex"),
				sample(2_000, 0.2, "anthropic"),
			],
			[turn("t1", 1_100, 1_200)],
		);

		expect(intervals).toHaveLength(1);
		expect(intervals[0]?.delta).toBeCloseTo(0.1, 10);
	});

	/*
	 * Found by driving this: a turn served by one provider was credited to every
	 * provider's limits, so an Anthropic window appeared to move on tokens a Codex
	 * model had spent.
	 */
	test("credits a turn only to the provider that served it", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.12)],
			[turn("codex", 1_100, 1_200, { provider: "openai-codex" })],
		);

		expect(intervals[0]?.turnIds).toEqual([]);
		expect(intervals[0]?.problem).toBe("idle");
	});

	test("follows a fallback to the provider that actually answered", () => {
		const fallen: TurnUsageRecord = {
			...turn("fallback", 1_100, 1_200),
			configuredModel: { provider: "anthropic", id: "claude-fable-5-1" },
			activeModel: { provider: "openai-codex", id: "gpt-5.3-codex-spark" },
		};

		expect(quotaIntervals([sample(1_000, 0.1), sample(2_000, 0.12)], [fallen])[0]?.turnIds).toEqual(
			[],
		);
	});
	test("has nothing to say about a single reading", () => {
		expect(quotaIntervals([sample(1_000, 0.1)], [turn("t1", 1_100, 1_200)])).toEqual([]);
	});
});

describe("quotaTrendSummaries", () => {
	test("totals only the usable intervals, and says why the rest went", () => {
		const intervals = quotaIntervals(
			[sample(1_000, 0.1), sample(2_000, 0.2), sample(3_000, 0.05), sample(4_000, 0.1)],
			[
				turn("t1", 1_100, 1_200, { cacheRead: 2_000 }),
				turn("t2", 2_100, 2_200, { cacheRead: 3_000 }),
				turn("t3", 3_100, 3_200, { cacheRead: 4_000 }),
			],
		);

		const [summary] = quotaTrendSummaries(intervals);
		expect(summary?.intervals).toBe(3);
		expect(summary?.usable).toBe(2);
		expect(summary?.rejected.reset).toBe(1);
		// The reset interval's tokens are excluded along with its movement.
		expect(summary?.tokens.cacheRead).toBe(6_000);
		expect(summary?.deltaFraction).toBeCloseTo(0.15, 10);
	});

	test("reports a limit whose every interval was rejected", () => {
		const intervals = quotaIntervals([sample(1_000, 0.1), sample(2_000, 0.2)], []);

		const [summary] = quotaTrendSummaries(intervals);
		expect(summary?.usable).toBe(0);
		expect(summary?.rejected.idle).toBe(1);
		expect(summary?.deltaFraction).toBe(0);
	});
});
