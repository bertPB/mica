import type {
	SessionStats,
	UsageAmount,
	UsageMetadata,
	UsageReport,
	UsageScope,
	UsageStatus,
	UsageUnit,
	UsageWindow,
} from "@mica/protocol";
import {
	aggregateRequestUsage,
	type RequestUsageRecord,
	type RootUsageAggregate,
} from "@mica/protocol";

const UNIT_LABELS: Record<UsageUnit, string> = {
	percent: "%",
	tokens: "tokens",
	requests: "requests",
	usd: "USD",
	minutes: "minutes",
	bytes: "bytes",
	unknown: "units",
};

const STATUS_LABELS: Record<UsageStatus, string> = {
	ok: "OK",
	warning: "Warning",
	exhausted: "Exhausted",
	unknown: "Unknown",
};

/** Keep provider units readable without exposing provider-specific meter names. */
export function formatUsageUnit(unit: UsageUnit): string {
	return UNIT_LABELS[unit] ?? UNIT_LABELS.unknown;
}

function finite(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value);
}

function numberLabel(value: number, maximumFractionDigits = 2): string {
	return value.toLocaleString(undefined, { maximumFractionDigits });
}

/** Format one amount in the unit advertised by the provider. */
export function formatUsageValue(value: number | undefined, unit: UsageUnit): string {
	if (!finite(value)) return "—";
	if (unit === "usd") return `$${numberLabel(value, value >= 1 ? 2 : 4)}`;
	if (unit === "percent") return `${numberLabel(value, 1)}%`;
	if (unit === "minutes") return `${numberLabel(value, 1)} min`;
	return `${numberLabel(value)} ${formatUsageUnit(unit)}`;
}

/** Return the used side of a limit, or a clear unavailable marker. */
export function formatUsageUsed(amount: UsageAmount): string {
	if (finite(amount.used)) return formatUsageValue(amount.used, amount.unit);
	const usedRatio = fractionAsRatio(amount.usedFraction);
	if (usedRatio !== undefined && finite(amount.limit)) {
		return formatUsageValue(amount.limit * usedRatio, amount.unit);
	}
	const percent = usagePercent(amount);
	return amount.unit === "percent" && percent !== undefined ? `${numberLabel(percent, 1)}%` : "—";
}

/** Return the remaining side of a limit, or a clear unavailable marker. */
export function formatUsageRemaining(amount: UsageAmount): string {
	if (finite(amount.remaining)) return formatUsageValue(amount.remaining, amount.unit);
	const remainingRatio = fractionAsRatio(amount.remainingFraction);
	if (remainingRatio !== undefined && finite(amount.limit)) {
		return formatUsageValue(Math.max(0, amount.limit * remainingRatio), amount.unit);
	}
	const usedRatio = fractionAsRatio(amount.usedFraction);
	if (usedRatio !== undefined && finite(amount.limit)) {
		return formatUsageValue(Math.max(0, amount.limit * (1 - usedRatio)), amount.unit);
	}
	if (finite(amount.limit) && finite(amount.used)) {
		return formatUsageValue(Math.max(0, amount.limit - amount.used), amount.unit);
	}
	return "—";
}

function fractionAsPercent(value: number | undefined): number | undefined {
	if (!finite(value)) return undefined;
	// A fraction is a ratio, so values above one remain visible as provider-reported
	// overage instead of being mistaken for an already-percent value.
	return Math.max(0, value * 100);
}
function fractionAsRatio(value: number | undefined): number | undefined {
	const percent = fractionAsPercent(value);
	return percent === undefined ? undefined : percent / 100;
}

/** Derive a percentage without treating reasoning/cache counters as quota. */
export function usagePercent(amount: UsageAmount): number | undefined {
	const fromUsedFraction = fractionAsPercent(amount.usedFraction);
	if (fromUsedFraction !== undefined) return fromUsedFraction;
	const fromRemainingFraction = fractionAsPercent(amount.remainingFraction);
	if (fromRemainingFraction !== undefined) return Math.max(0, 100 - fromRemainingFraction);
	if (amount.unit === "percent" && finite(amount.used)) return Math.max(0, amount.used);
	if (finite(amount.used) && finite(amount.limit) && amount.limit > 0) {
		return Math.max(0, (amount.used / amount.limit) * 100);
	}
	if (finite(amount.remaining) && finite(amount.limit) && amount.limit > 0) {
		return Math.max(0, (1 - amount.remaining / amount.limit) * 100);
	}
	return undefined;
}

/** Format the percentage used by a provider limit. */
export function formatUsagePercent(amount: UsageAmount): string {
	const percent = usagePercent(amount);
	return percent === undefined ? "—" : `${numberLabel(percent, 1)}%`;
}

/** Format both sides of an amount for compact limit rows. */
export function formatUsageAmount(amount: UsageAmount): string {
	const used = formatUsageUsed(amount);
	const remaining = formatUsageRemaining(amount);
	if (used !== "—" && finite(amount.limit))
		return `${used} of ${formatUsageValue(amount.limit, amount.unit)}`;
	if (remaining !== "—") return `${remaining} remaining`;
	return used;
}

function asTime(value: number | string | undefined): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

function durationLabel(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	if (hours < 24) return restMinutes > 0 ? `${hours}h ${restMinutes}m` : `${hours}h`;
	const days = Math.floor(hours / 24);
	const restHours = hours % 24;
	return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`;
}

/** When a limit clears, or nothing when the provider does not say. */
export function formatUsageReset(
	window: UsageWindow | undefined,
	now = Date.now(),
): string | undefined {
	const target = asTime(window?.resetsAt);
	if (target === undefined) return window?.resetLabel?.trim() || undefined;
	const remaining = target - now;
	return remaining <= 0 ? "Reset due" : `Resets in ${durationLabel(remaining)}`;
}

/** Convert an optional protocol status into a user-facing label. */
export function formatUsageStatus(status: UsageStatus | undefined): string {
	return STATUS_LABELS[status ?? "unknown"] ?? STATUS_LABELS.unknown;
}

function cleanLabel(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/** Pick an account-like identifier without ever reading raw provider metadata. */
export function formatUsageAccountLabel(
	scope: Pick<UsageScope, "accountId" | "projectId" | "orgId" | "tier" | "shared"> | undefined,
	metadata?: Pick<
		UsageMetadata,
		"email" | "accountId" | "projectId" | "orgId" | "orgName" | "currentTierName" | "currentTierId"
	>,
): string {
	const value =
		cleanLabel(scope?.accountId) ??
		cleanLabel(scope?.orgId) ??
		cleanLabel(scope?.projectId) ??
		cleanLabel(scope?.tier) ??
		cleanLabel(metadata?.accountId) ??
		cleanLabel(metadata?.orgId) ??
		cleanLabel(metadata?.projectId) ??
		cleanLabel(metadata?.orgName) ??
		cleanLabel(metadata?.email) ??
		cleanLabel(metadata?.currentTierName) ??
		cleanLabel(metadata?.currentTierId);
	if (value) return value;
	return scope?.shared ? "Shared account" : "Provider account";
}

/** Short age text for the latest successful report fetch. */
export function formatFetchedAge(fetchedAt: number | undefined, now = Date.now()): string {
	const timestamp = asTime(fetchedAt);
	if (timestamp === undefined) return "";
	const age = now - timestamp;
	if (age < 60_000) return "just now";
	return `${durationLabel(age)} ago`;
}

/** Return the latest valid fetch timestamp in a collection of reports. */
export function latestUsageFetchedAt(reports: UsageReport[]): number | undefined {
	const timestamps = reports
		.map((report) => asTime(report.fetchedAt))
		.filter((value): value is number => value !== undefined);
	return timestamps.length > 0 ? Math.max(...timestamps) : undefined;
}

// Concise aliases keep call sites readable when rendering a row.
export const formatUnit = formatUsageUnit;
export const formatUsed = formatUsageUsed;
export const formatRemaining = formatUsageRemaining;
export const formatPercent = formatUsagePercent;
export const formatResetCountdown = formatUsageReset;
export const formatStatus = formatUsageStatus;
export const formatAccountLabel = formatUsageAccountLabel;

export type SessionUsage = Pick<SessionStats, "tokens" | "cost"> & {
	/** Some requests had no price, so the cost is what the others add up to. */
	partialCost: boolean;
};

/**
 * What a session and its helpers used. A session from before requests were recorded one
 * by one only has the totals Pi keeps, which leave its helpers out.
 */
export function sessionUsage(
	stats: Pick<SessionStats, "tokens" | "cost">,
	records: readonly RequestUsageRecord[] = [],
	aggregate?: RootUsageAggregate,
): SessionUsage {
	const totals =
		aggregate ??
		(records[0] ? aggregateRequestUsage(records[0].rootSessionId, records) : undefined);
	if (!totals) return { tokens: stats.tokens, cost: stats.cost, partialCost: false };
	return {
		tokens: { ...totals.tokens, reasoning: totals.tokens.reasoning ?? 0 },
		cost: totals.knownCost,
		partialCost: totals.unknownCostRequests > 0,
	};
}
