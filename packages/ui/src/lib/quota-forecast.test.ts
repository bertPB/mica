import { describe, expect, test } from "bun:test";
import type { TurnUsageRecord } from "@mica/protocol";
import { activeMs, activityRatios, forecastWindow } from "./quota-forecast.ts";

const HOUR = 3_600_000;
const DAY = 86_400_000;

function turn(startedAt: number, endedAt: number, sessionId = "s1"): TurnUsageRecord {
	return { turnId: `${startedAt}`, sessionId, cwd: "/work", startedAt, endedAt };
}

describe("activeMs", () => {
	test("counts a minute once when two sessions ran through it", () => {
		const both = [turn(0, 10 * 60_000, "a"), turn(60_000, 5 * 60_000, "b")];
		expect(activeMs(both, 0, HOUR)).toBe(activeMs(both.slice(0, 1), 0, HOUR));
	});

	test("clips to the window asked about", () => {
		expect(activeMs([turn(0, 10 * HOUR)], 2 * HOUR, 3 * HOUR)).toBe(HOUR);
	});
});

describe("activityRatios", () => {
	test("counts an idle day as zero rather than skipping it", () => {
		const now = 10 * DAY;
		const ratios = activityRatios([turn(now - HOUR, now - HOUR + 30 * 60_000)], now, 3);
		expect(ratios).toHaveLength(3);
		expect(ratios[0]).toBe(0);
		expect(ratios[1]).toBe(0);
		expect(ratios[2]).toBeGreaterThan(0);
	});
});

describe("forecastWindow", () => {
	/*
	 * Two hours of work moved the window ten points, and the person works two hours a
	 * day. A day of reset left is therefore another ten points, not the two hundred a
	 * wall-clock rate would extrapolate from a two-hour sample.
	 */
	const now = 30 * DAY;
	const workedFrom = now - 2 * HOUR;
	const turns = [
		turn(workedFrom, now),
		...Array.from({ length: 6 }, (_, index) =>
			turn(now - (index + 1) * DAY - 2 * HOUR, now - (index + 1) * DAY),
		),
	];

	test("projects from active time, not wall clock", () => {
		const forecast = forecastWindow({
			since: [
				{ at: workedFrom, fraction: 0.4 },
				{ at: now, fraction: 0.5 },
			],
			resetsAt: now + DAY,
			turns,
			now,
		});
		expect(forecast).toBeDefined();
		expect(forecast?.atReset).toBeCloseTo(0.6, 2);
		expect(forecast?.low).toBeLessThanOrEqual(forecast?.atReset ?? 0);
		expect(forecast?.high).toBeGreaterThanOrEqual(forecast?.atReset ?? 0);
		expect(forecast?.exhaustsAt).toBeUndefined();
	});

	test("says when it runs out instead of claiming more than a full window", () => {
		const forecast = forecastWindow({
			since: [
				{ at: workedFrom, fraction: 0.4 },
				{ at: now, fraction: 0.9 },
			],
			resetsAt: now + DAY,
			turns,
			now,
		});
		expect(forecast?.atReset).toBeGreaterThan(1);
		expect(forecast?.exhaustsAt).toBeGreaterThan(now);
		expect(forecast?.untilFraction).toBe(1);
	});

	test("claims nothing without enough measured activity", () => {
		expect(
			forecastWindow({
				since: [
					{ at: now - 5 * 60_000, fraction: 0.4 },
					{ at: now, fraction: 0.5 },
				],
				resetsAt: now + DAY,
				turns: [turn(now - 5 * 60_000, now)],
				now,
			}),
		).toBeUndefined();
	});
});
