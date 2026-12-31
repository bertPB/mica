import { describe, expect, test } from "bun:test";
import { mapAnthropicUsage, mapCodexUsage } from "./providers.ts";

/*
 * Both payloads were captured from the live endpoints, with the identity fields
 * replaced. They are kept whole rather than trimmed to what each test reads, because
 * the null-heavy parts are exactly where a careless mapper invents a limit.
 */
const ANTHROPIC = {
	five_hour: {
		utilization: 11,
		resets_at: "2026-09-06T13:50:00.372210+00:00",
		limit_dollars: null,
		used_dollars: null,
		remaining_dollars: null,
		locked_reason: null,
	},
	seven_day: {
		utilization: 12,
		resets_at: "2026-09-07T21:00:00.372264+00:00",
		limit_dollars: null,
		used_dollars: null,
		remaining_dollars: null,
		locked_reason: null,
	},
	seven_day_opus: null,
	seven_day_sonnet: null,
	tangelo: null,
	iguana_necktie: null,
	nimbus_quill: {
		utilization: 0,
		resets_at: null,
		limit_dollars: null,
		used_dollars: null,
		remaining_dollars: null,
		locked_reason: null,
	},
	limits: [
		{
			kind: "session",
			group: "session",
			percent: 11,
			severity: "normal",
			resets_at: "2026-09-06T13:50:00.372210+00:00",
			scope: null,
			is_active: false,
		},
		{
			kind: "weekly_all",
			group: "weekly",
			percent: 12,
			severity: "normal",
			resets_at: "2026-09-07T21:00:00.372264+00:00",
			scope: null,
			is_active: true,
		},
		{
			kind: "weekly_scoped",
			group: "weekly",
			percent: 0,
			severity: "normal",
			resets_at: null,
			scope: { model: { id: null, display_name: "Fable" }, surface: null },
			is_active: false,
		},
	],
	spend: {
		used: { amount_minor: 0, currency: "EUR", exponent: 2 },
		limit: null,
		percent: 0,
		severity: "normal",
		enabled: false,
		spend_limit_reached: true,
	},
	member_dashboard_available: false,
};

const CODEX = {
	user_id: "user-REDACTED",
	account_id: "account-REDACTED",
	email: "person@example.com",
	plan_type: "prolite",
	rate_limit: {
		allowed: true,
		limit_reached: false,
		primary_window: {
			used_percent: 41,
			limit_window_seconds: 604_800,
			reset_after_seconds: 77_694,
			reset_at: 1_788_767_668,
		},
		secondary_window: null,
	},
	code_review_rate_limit: null,
	additional_rate_limits: [
		{
			limit_name: "GPT-5.3-Codex-Spark",
			metered_feature: "codex_bengalfox",
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: {
					used_percent: 0,
					limit_window_seconds: 18_000,
					reset_after_seconds: 18_000,
					reset_at: 1_788_707_974,
				},
				secondary_window: {
					used_percent: 5,
					limit_window_seconds: 604_800,
					reset_after_seconds: 313_556,
					reset_at: 1_789_003_530,
				},
			},
			normal_model_slug: null,
		},
	],
	rate_limit_reset_credits: { available_count: 3, applicable_available_count: 0 },
};

const FETCHED_AT = 1_788_690_000_000;

describe("mapAnthropicUsage", () => {
	test("reads the self-describing array rather than the codeword buckets", () => {
		const report = mapAnthropicUsage(ANTHROPIC, FETCHED_AT);
		expect(report?.limits.map((limit) => [limit.window?.label, limit.label])).toEqual([
			["Session", "Session (5 hours)"],
			["Weekly", "Weekly"],
			// Two weekly rows, told apart by the model the scoped one covers.
			["Weekly", "Weekly (Fable)"],
		]);
		// `nimbus_quill` is a bucket with a real number in it and no meaning here.
		expect(JSON.stringify(report)).not.toContain("nimbus_quill");
	});

	test("carries a percentage as the ratio the client renders", () => {
		const report = mapAnthropicUsage(ANTHROPIC, FETCHED_AT);
		expect(report?.limits[0]?.amount).toEqual({ usedFraction: 0.11, unit: "percent" });
		expect(report?.limits[0]?.window?.resetsAt).toBe(
			Date.parse("2026-09-06T13:50:00.372210+00:00"),
		);
	});

	test("falls back to the named buckets when the array is missing", () => {
		const { limits: _dropped, ...withoutArray } = ANTHROPIC;
		const report = mapAnthropicUsage(withoutArray, FETCHED_AT);
		expect(report?.limits.map((limit) => limit.id)).toEqual(["five_hour", "seven_day"]);
		expect(report?.limits.map((limit) => limit.window?.label)).toEqual(["Session", "Weekly"]);
		expect(report?.limits[1]?.amount.usedFraction).toBe(0.12);
	});

	test("leaves out money the account has switched off", () => {
		const report = mapAnthropicUsage(ANTHROPIC, FETCHED_AT);
		expect(report?.limits.some((limit) => limit.id === "spend")).toBe(false);
	});

	test("reports money in its own currency once it is on", () => {
		const enabled = { ...ANTHROPIC, spend: { ...ANTHROPIC.spend, enabled: true, percent: 25 } };
		const spend = mapAnthropicUsage(enabled, FETCHED_AT)?.limits.find(
			(limit) => limit.id === "spend",
		);
		expect(spend?.label).toBe("Credit spend (EUR)");
		expect(spend?.amount.used).toBe(0);
		// `spend_limit_reached` is set, and that outranks a `normal` severity.
		expect(spend?.status).toBe("exhausted");
	});

	test("returns nothing when there is no limit to show", () => {
		expect(mapAnthropicUsage({ limits: [], five_hour: null }, FETCHED_AT)).toBeUndefined();
		expect(mapAnthropicUsage(null, FETCHED_AT)).toBeUndefined();
	});
});

describe("mapCodexUsage", () => {
	test("names each window by how long it runs", () => {
		const report = mapCodexUsage(CODEX, FETCHED_AT);
		expect(report?.limits.map((limit) => [limit.window?.label, limit.label])).toEqual([
			["Usage", "Usage (7 days)"],
			["GPT-5.3-Codex-Spark", "GPT-5.3-Codex-Spark (5 hours)"],
			["GPT-5.3-Codex-Spark", "GPT-5.3-Codex-Spark (7 days)"],
		]);
	});

	test("turns epoch seconds into the millisecond stamp the client reads", () => {
		const report = mapCodexUsage(CODEX, FETCHED_AT);
		expect(report?.limits[0]?.amount.usedFraction).toBe(0.41);
		expect(report?.limits[0]?.window?.resetsAt).toBe(1_788_767_668_000);
		expect(report?.limits[0]?.window?.durationMs).toBe(604_800_000);
	});

	test("counts a countdown from the fetch, not from now", () => {
		const countdownOnly = {
			...CODEX,
			additional_rate_limits: [],
			rate_limit: {
				allowed: true,
				limit_reached: false,
				primary_window: { used_percent: 5, limit_window_seconds: 3_600, reset_after_seconds: 600 },
				secondary_window: null,
			},
		};
		const report = mapCodexUsage(countdownOnly, FETCHED_AT);
		expect(report?.limits[0]?.window?.resetsAt).toBe(FETCHED_AT + 600_000);
	});

	/*
	 * `limit_reached` is stated once for the limit and belongs to both of its windows.
	 * The fixture needs a real secondary window, or a mapper that marked the primary
	 * one alone would pass.
	 */
	test("marks every window of a limit that is spent", () => {
		const reached = {
			...CODEX,
			additional_rate_limits: [],
			rate_limit: {
				allowed: false,
				limit_reached: true,
				primary_window: {
					used_percent: 100,
					limit_window_seconds: 18_000,
					reset_at: 1_788_707_974,
				},
				secondary_window: {
					used_percent: 90,
					limit_window_seconds: 604_800,
					reset_at: 1_789_003_530,
				},
			},
		};
		const spent = mapCodexUsage(reached, FETCHED_AT);
		expect(spent?.limits.map((limit) => limit.status)).toEqual(["exhausted", "exhausted"]);
		expect(mapCodexUsage(CODEX, FETCHED_AT)?.limits[0]?.status).toBe("ok");
	});

	test("keeps the plan and the saved reset credits", () => {
		const report = mapCodexUsage(CODEX, FETCHED_AT);
		expect(report?.metadata?.planType).toBe("prolite");
		expect(report?.metadata?.email).toBe("person@example.com");
		expect(report?.resetCredits).toEqual({ availableCount: 3 });
	});

	test("returns nothing when no window carries a number", () => {
		expect(mapCodexUsage({ plan_type: "prolite", rate_limit: null }, FETCHED_AT)).toBeUndefined();
	});
});
