import { describe, expect, test } from "bun:test";
import type { UsageAmount, UsageScope } from "@mica/protocol";
import {
	formatFetchedAge,
	formatUsageAccountLabel,
	formatUsageAmount,
	formatUsagePercent,
	formatUsageRemaining,
	formatUsageReset,
	formatUsageStatus,
	formatUsageUnit,
	formatUsageUsed,
	latestUsageFetchedAt,
	usagePercent,
} from "./usage.ts";

const amount = (overrides: Partial<UsageAmount> = {}): UsageAmount => ({
	unit: "tokens",
	...overrides,
});

const scope = (overrides: Partial<UsageScope> = {}): UsageScope => ({
	provider: "provider",
	...overrides,
});

describe("usage amount formatting", () => {
	test("formats provider units and currency distinctly", () => {
		expect(formatUsageUnit("tokens")).toBe("tokens");
		expect(formatUsageUnit("usd")).toBe("USD");
		expect(formatUsageUnit("unknown")).toBe("units");
		expect(formatUsageUsed(amount({ unit: "usd", used: 0.125 }))).toBe("$0.125");
	});

	test("derives used percentage from fractions before absolute counters", () => {
		const value = amount({ used: 1, limit: 100, usedFraction: 0.375 });
		expect(usagePercent(value)).toBe(37.5);
		expect(formatUsagePercent(value)).toBe("37.5%");
	});

	test("preserves provider-reported overage instead of hiding it at 100%", () => {
		const value = amount({ usedFraction: 1.25, limit: 100 });
		expect(usagePercent(value)).toBe(125);
		expect(formatUsagePercent(value)).toBe("125%");
	});

	test("derives remaining from a limit and never invents missing data", () => {
		expect(formatUsageRemaining(amount({ used: 2_500, limit: 10_000 }))).toBe("7,500 tokens");
		expect(formatUsageAmount(amount({ used: 2_500, limit: 10_000 }))).toBe(
			"2,500 tokens of 10,000 tokens",
		);
		expect(formatUsageRemaining(amount())).toBe("—");
		expect(formatUsagePercent(amount({ unit: "requests", remaining: 0, limit: 5 }))).toBe("100%");
		expect(formatUsageUsed(amount({ usedFraction: 0.25, limit: 8_000 }))).toBe("2,000 tokens");
		expect(formatUsageRemaining(amount({ usedFraction: 0.25, limit: 8_000 }))).toBe("6,000 tokens");
	});
});

describe("usage labels", () => {
	test("formats status and account identity from allowlisted fields", () => {
		expect(formatUsageStatus("exhausted")).toBe("Exhausted");
		expect(formatUsageStatus(undefined)).toBe("Unknown");
		expect(formatUsageAccountLabel(scope({ accountId: "acct-1" }))).toBe("acct-1");
		expect(formatUsageAccountLabel(scope({ shared: true }))).toBe("Shared account");
		expect(formatUsageAccountLabel(scope(), { email: "person@example.com" })).toBe(
			"person@example.com",
		);
	});

	test("uses reset labels and bounded countdowns", () => {
		const now = Date.parse("2026-08-10T12:00:00.000Z");
		expect(
			formatUsageReset({ id: "daily", label: "Daily", resetsAt: now + 2 * 60 * 60 * 1_000 }, now),
		).toBe("Resets in 2h");
		expect(formatUsageReset({ id: "daily", label: "Daily", resetLabel: "tomorrow" }, now)).toBe(
			"tomorrow",
		);
		expect(formatUsageReset({ id: "daily", label: "Daily" }, now)).toBeUndefined();
		expect(formatUsageReset(undefined, now)).toBeUndefined();
	});
});

describe("fetched age", () => {
	const now = Date.parse("2026-08-22T08:00:00.000Z");

	test("omits missing timestamps and keeps recent fetches current", () => {
		expect(formatFetchedAge(undefined, now)).toBe("");
		expect(formatFetchedAge(now + 1_000, now)).toBe("just now");
		expect(formatFetchedAge(now - 59_000, now)).toBe("just now");
	});

	test("formats older fetches as a relative age", () => {
		expect(formatFetchedAge(now - 3 * 60 * 1_000, now)).toBe("3m ago");
	});
});

test("latestUsageFetchedAt ignores invalid timestamps", () => {
	expect(
		latestUsageFetchedAt([
			{ provider: "one", fetchedAt: 100, limits: [] },
			{ provider: "two", fetchedAt: 250, limits: [] },
		]),
	).toBe(250);
});
