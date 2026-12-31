/**
 * Turn a provider's own quota payload into the neutral report clients read.
 *
 * Each provider answers in its own shape, and neither shape leaves this file. What
 * crosses the protocol boundary is a list of limits with a percentage, a reset time,
 * and a status, which is all any panel needs to draw a bar.
 *
 * Payloads are parsed defensively rather than trusted. These are live third-party
 * responses: a field can be null, absent, or renamed without notice, and a missing
 * limit must drop out of the list rather than take the whole report down with it.
 */
import type { UsageLimit, UsageReport, UsageStatus } from "@mica/protocol";

function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Provider reset stamps are ISO strings here and epoch seconds there. */
function isoToMs(value: unknown): number | undefined {
	const text = stringValue(value);
	if (text === undefined) return undefined;
	const parsed = Date.parse(text);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Describe a window by how long it runs, because that is what a reader recognises. */
function durationLabel(seconds: number): string {
	if (seconds % 86_400 === 0) {
		const days = seconds / 86_400;
		return days === 1 ? "1 day" : `${days} days`;
	}
	const hours = Math.round(seconds / 3_600);
	if (hours >= 1) return hours === 1 ? "1 hour" : `${hours} hours`;
	const minutes = Math.max(1, Math.round(seconds / 60));
	return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

// -----------------------------------------------------------------------------
// Anthropic
// -----------------------------------------------------------------------------

/**
 * Anthropic answers twice over. There are named buckets at the top level, and a
 * `limits` array that says the same thing in a self-describing way. The array is
 * preferred because it names each limit and carries the model a scoped limit applies
 * to. Several bucket names are internal codewords that mean nothing here, and reading
 * the array avoids having to guess at them.
 *
 * A limit is named by what it limits, and qualified by which slice of it a row shows.
 * The client reads the two apart: `window.label` is the name it prints, and only a
 * trailing parenthetical on `label` becomes the qualifier after it. Putting the whole
 * thing in both fields prints the name twice and loses the qualifier, so the two are
 * built separately here.
 */
const ANTHROPIC_NAMES: Record<string, string> = {
	session: "Session",
	weekly_all: "Weekly",
	weekly_scoped: "Weekly",
	weekly_opus: "Weekly",
	weekly_sonnet: "Weekly",
};

const ANTHROPIC_QUALIFIERS: Record<string, string> = {
	session: "5 hours",
	weekly_opus: "Opus",
	weekly_sonnet: "Sonnet",
};

function withQualifier(name: string, qualifier: string | undefined): string {
	return qualifier === undefined ? name : `${name} (${qualifier})`;
}

function anthropicName(kind: string): string {
	return ANTHROPIC_NAMES[kind] ?? kind.replaceAll("_", " ");
}

/** `severity` is the provider's own judgement, so it is read rather than recomputed. */
function anthropicStatus(severity: string | undefined, locked: boolean): UsageStatus {
	if (locked) return "exhausted";
	if (severity === undefined) return "unknown";
	if (severity === "normal") return "ok";
	if (severity === "warning") return "warning";
	if (/critical|exceed|exhaust|locked|blocked/.test(severity)) return "exhausted";
	return "unknown";
}

function anthropicLimitsFromArray(entries: unknown): UsageLimit[] {
	if (!Array.isArray(entries)) return [];
	const limits: UsageLimit[] = [];
	for (const [index, raw] of entries.entries()) {
		const entry = recordOf(raw);
		if (entry === undefined) continue;
		const kind = stringValue(entry.kind);
		const percent = finiteNumber(entry.percent);
		if (kind === undefined || percent === undefined) continue;

		const model = recordOf(recordOf(entry.scope)?.model);
		const modelName = stringValue(model?.display_name);
		const modelId = stringValue(model?.id);
		const resetsAt = isoToMs(entry.resets_at);

		limits.push({
			// `kind` repeats across scoped limits, so the position keeps ids unique.
			id: `${kind}-${index}`,
			/*
			 * A scoped weekly limit is named for the model it covers. Without it two rows
			 * both read "Weekly" and nothing on screen tells them apart.
			 */
			label: withQualifier(anthropicName(kind), ANTHROPIC_QUALIFIERS[kind] ?? modelName),
			scope: { provider: "anthropic", ...(modelId !== undefined ? { modelId } : {}) },
			window: {
				id: kind,
				label: anthropicName(kind),
				...(resetsAt !== undefined ? { resetsAt } : {}),
			},
			amount: { usedFraction: percent / 100, unit: "percent" },
			status: anthropicStatus(stringValue(entry.severity), false),
		});
	}
	return limits;
}

/** Fall back to the named buckets when the self-describing array is missing. */
function anthropicLimitsFromBuckets(payload: Record<string, unknown>): UsageLimit[] {
	const limits: UsageLimit[] = [];
	for (const [key, name, qualifier] of [
		["five_hour", "Session", "5 hours"],
		["seven_day", "Weekly", undefined],
		["seven_day_opus", "Weekly", "Opus"],
		["seven_day_sonnet", "Weekly", "Sonnet"],
	] as const) {
		const bucket = recordOf(payload[key]);
		if (bucket === undefined) continue;
		const utilization = finiteNumber(bucket.utilization);
		if (utilization === undefined) continue;
		const resetsAt = isoToMs(bucket.resets_at);
		const locked = stringValue(bucket.locked_reason) !== undefined;
		limits.push({
			id: key,
			label: withQualifier(name, qualifier),
			scope: { provider: "anthropic" },
			window: { id: key, label: name, ...(resetsAt !== undefined ? { resetsAt } : {}) },
			amount: { usedFraction: utilization / 100, unit: "percent" },
			status: anthropicStatus(locked ? "locked" : "normal", locked),
		});
	}
	return limits;
}

/**
 * Money is reported only when the account has it switched on.
 *
 * The neutral unit for money is `usd`, and this account bills in euro, so the
 * currency is named in the label rather than silently relabelled.
 */
function anthropicSpendLimit(payload: Record<string, unknown>): UsageLimit | undefined {
	const spend = recordOf(payload.spend);
	if (spend === undefined || spend.enabled !== true) return undefined;
	const used = recordOf(spend.used);
	const amountMinor = finiteNumber(used?.amount_minor);
	if (amountMinor === undefined) return undefined;
	const exponent = finiteNumber(used?.exponent) ?? 2;
	const currency = stringValue(used?.currency);
	const percent = finiteNumber(spend.percent);
	return {
		id: "spend",
		label: currency === undefined ? "Credit spend" : `Credit spend (${currency})`,
		scope: { provider: "anthropic" },
		amount: {
			used: amountMinor / 10 ** exponent,
			...(percent !== undefined ? { usedFraction: percent / 100 } : {}),
			unit: "usd",
		},
		status: anthropicStatus(stringValue(spend.severity), spend.spend_limit_reached === true),
	};
}

export function mapAnthropicUsage(payload: unknown, fetchedAt: number): UsageReport | undefined {
	const record = recordOf(payload);
	if (record === undefined) return undefined;

	const fromArray = anthropicLimitsFromArray(record.limits);
	const limits = fromArray.length > 0 ? fromArray : anthropicLimitsFromBuckets(record);
	const spend = anthropicSpendLimit(record);
	if (spend !== undefined) limits.push(spend);
	if (limits.length === 0) return undefined;

	return { provider: "anthropic", fetchedAt, limits };
}

// -----------------------------------------------------------------------------
// OpenAI Codex
// -----------------------------------------------------------------------------

/**
 * Codex reports a primary and a secondary window per limit, and which is which
 * changes by limit: a five-hour window is primary for one and secondary for the
 * next. Only the length of the window is meaningful, so that is what is shown.
 */
function codexWindows(
	rateLimit: Record<string, unknown> | undefined,
	idPrefix: string,
	labelPrefix: string,
	modelId: string | undefined,
	fetchedAt: number,
): UsageLimit[] {
	if (rateLimit === undefined) return [];
	const limitReached = rateLimit.limit_reached === true || rateLimit.allowed === false;
	const limits: UsageLimit[] = [];
	for (const slot of ["primary_window", "secondary_window"] as const) {
		const window = recordOf(rateLimit[slot]);
		if (window === undefined) continue;
		const usedPercent = finiteNumber(window.used_percent);
		if (usedPercent === undefined) continue;

		const windowSeconds = finiteNumber(window.limit_window_seconds);
		const resetAtSeconds = finiteNumber(window.reset_at);
		const resetAfterSeconds = finiteNumber(window.reset_after_seconds);
		const span = windowSeconds === undefined ? undefined : durationLabel(windowSeconds);
		const label = withQualifier(labelPrefix, span);
		/*
		 * `reset_at` is epoch seconds. `reset_after_seconds` is the same instant said
		 * as a countdown, and is used only when the absolute stamp is missing.
		 */
		const resetsAt =
			resetAtSeconds !== undefined
				? resetAtSeconds * 1_000
				: resetAfterSeconds !== undefined
					? fetchedAt + resetAfterSeconds * 1_000
					: undefined;

		limits.push({
			id: `${idPrefix}-${slot}`,
			label,
			scope: { provider: "openai-codex", ...(modelId !== undefined ? { modelId } : {}) },
			window: {
				id: `${idPrefix}-${slot}`,
				label: labelPrefix,
				...(windowSeconds !== undefined ? { durationMs: windowSeconds * 1_000 } : {}),
				...(resetsAt !== undefined ? { resetsAt } : {}),
			},
			amount: { usedFraction: usedPercent / 100, unit: "percent" },
			status: limitReached ? "exhausted" : "ok",
		});
	}
	return limits;
}

export function mapCodexUsage(payload: unknown, fetchedAt: number): UsageReport | undefined {
	const record = recordOf(payload);
	if (record === undefined) return undefined;

	const limits = codexWindows(
		recordOf(record.rate_limit),
		"rate-limit",
		"Usage",
		undefined,
		fetchedAt,
	);

	const additional = Array.isArray(record.additional_rate_limits)
		? record.additional_rate_limits
		: [];
	for (const [index, raw] of additional.entries()) {
		const entry = recordOf(raw);
		if (entry === undefined) continue;
		const name = stringValue(entry.limit_name) ?? stringValue(entry.metered_feature);
		limits.push(
			...codexWindows(
				recordOf(entry.rate_limit),
				`additional-${index}`,
				name ?? "Additional limit",
				stringValue(entry.normal_model_slug),
				fetchedAt,
			),
		);
	}
	if (limits.length === 0) return undefined;

	const resetCreditCount = finiteNumber(recordOf(record.rate_limit_reset_credits)?.available_count);
	const planType = stringValue(record.plan_type);
	const email = stringValue(record.email);
	const accountId = stringValue(record.account_id);
	const metadata = {
		...(email !== undefined ? { email } : {}),
		...(accountId !== undefined ? { accountId } : {}),
		...(planType !== undefined ? { planType } : {}),
	};

	return {
		provider: "openai-codex",
		fetchedAt,
		limits,
		...(resetCreditCount !== undefined
			? { resetCredits: { availableCount: Math.max(0, Math.trunc(resetCreditCount)) } }
			: {}),
		...(Object.keys(metadata).length > 0 ? { metadata } : {}),
	};
}
