import type {
	QuotaSample,
	TurnUsageRecord,
	UsageHistoryResult,
	UsageLimit,
	UsageReport,
} from "@mica/protocol";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ConnectionStatus } from "../lib/client.ts";
import { providerName } from "../lib/models.ts";
import { quotaIntervals, quotaTrendSummaries } from "../lib/quota-trend.ts";
import {
	formatFetchedAge,
	formatUsagePercent,
	formatUsageReset,
	latestUsageFetchedAt,
	usagePercent,
} from "../lib/usage.ts";
import { CaretDownGlyph, CloseGlyph, RefreshGlyph } from "./icons.tsx";
import { QuotaTrendChart } from "./QuotaTrendChart.tsx";
import { UsageHistoryView } from "./UsageHistoryView.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Modal } from "./ui/Modal.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Props = {
	status: ConnectionStatus;
	reports: UsageReport[] | undefined;
	loading: boolean;
	error: string | undefined;
	onRefresh: (force?: boolean) => void;
	onClose: () => void;
	/**
	 * The stored series of readings, and every session's turns to put beside it.
	 *
	 * Absent until the trend view is opened, which is also what asks for them.
	 */
	samples?: QuotaSample[];
	sampleTurns?: TurnUsageRecord[];
	samplesLoading?: boolean;
	samplesError?: string | undefined;
	onLoadSamples?: () => void;
	/**
	 * Spend read back from the transcripts, for the spend view.
	 *
	 * Absent until that view asks for it.
	 */
	history?: UsageHistoryResult | null;
	historyLoading?: boolean;
	historyError?: string | undefined;
	onLoadHistory?: (days?: number) => void;
};

function cleanText(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

function comparableText(value: string): string {
	return value.toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
}

function providerIdentity(report: UsageReport): {
	org: string | undefined;
	plan: string | undefined;
} {
	const plan = [
		report.metadata?.planType,
		report.metadata?.plan,
		report.metadata?.currentTierName,
		report.metadata?.currentTierId,
	]
		.map(cleanText)
		.find((value): value is string => value !== undefined);
	const org = cleanText(report.metadata?.orgName);
	if (org && plan && org.toLowerCase() === plan.toLowerCase()) return { org: undefined, plan };
	return { org, plan };
}

function splitLabelSuffix(label: string | undefined): {
	base: string;
	qualifier: string | undefined;
} {
	const clean = cleanText(label) ?? "";
	const match = clean.match(/\s*\(([^()]*)\)\s*$/);
	if (!match || match.index === undefined) return { base: clean, qualifier: undefined };
	return {
		base: clean.slice(0, match.index).trim(),
		qualifier: cleanText(match[1]),
	};
}

function titleCaseTier(value: string | undefined): string | undefined {
	const clean = cleanText(value);
	if (!clean) return undefined;
	return clean
		.replace(/[-_]+/g, " ")
		.split(/\s+/)
		.map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1).toLowerCase()}`)
		.join(" ");
}

function limitIdentity(
	limit: UsageLimit,
	provider: string,
): {
	name: string;
	qualifier: string | undefined;
} {
	if (!limit.window) return { name: cleanText(limit.label) ?? "Usage", qualifier: undefined };

	const label = splitLabelSuffix(limit.label);
	const name = cleanText(limit.window.label) ?? (label.base || "Usage");
	let qualifier = label.qualifier;
	if (!qualifier) {
		const tier = titleCaseTier(limit.scope.tier);
		if (
			tier &&
			comparableText(tier) !== comparableText(provider) &&
			comparableText(tier) !== comparableText(name)
		) {
			qualifier = tier;
		}
	}
	if (qualifier && comparableText(qualifier) === comparableText(name)) qualifier = undefined;
	return { name, qualifier };
}

function UsageLimitRow({ limit, provider }: { limit: UsageLimit; provider: string }) {
	const identity = limitIdentity(limit, provider);
	const percent = usagePercent(limit.amount);
	if (percent === undefined) return null;
	const hot = percent >= 80;
	const reset = formatUsageReset(limit.window);

	return (
		<li>
			<div className="usage-panel__limit" data-high={hot}>
				<span>
					{identity.name}
					{identity.qualifier ? <small>{identity.qualifier}</small> : null}
				</span>
				<b>{formatUsagePercent(limit.amount)}</b>
			</div>
			<span className="meter" data-high={hot}>
				<span style={{ width: `${Math.min(100, percent)}%` }} />
			</span>
			{reset ? <p className="usage-panel__reset">{reset}</p> : null}
		</li>
	);
}

function UsageReportBlock({ report }: { report: UsageReport }) {
	const { org, plan } = providerIdentity(report);
	const credits = report.resetCredits?.availableCount ?? 0;
	return (
		<section className="usage-panel__report">
			<header>
				<h3>{providerName(report.provider)}</h3>
				{org ? <span>{org}</span> : null}
				{plan ? <span>{titleCaseTier(plan)}</span> : null}
			</header>
			<ul>
				{report.limits.map((limit) => (
					<UsageLimitRow key={limit.id} limit={limit} provider={report.provider} />
				))}
				{credits > 0 ? (
					<li className="usage-panel__limit">
						<span>Saved reset credits</span>
						<b>{credits}</b>
					</li>
				) : null}
			</ul>
		</section>
	);
}

/**
 * A movement in the reading, at the precision the reading itself carries.
 *
 * Two decimals because a single interval moves the number by a fraction of a point.
 * Rounding to whole percent would print `0%` for almost every honest interval.
 */
function formatFraction(fraction: number): string {
	return `${(fraction * 100).toFixed(2)}%`;
}

function formatCount(tokens: number): string {
	if (tokens < 1000) return `${Math.round(tokens)}`;
	if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
	return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/** Why a pair of readings says nothing about the work between them. */
const PROBLEM_LABELS = {
	reset: "Limit reset",
	overlapped: "Sessions overlapped",
	idle: "Nothing ran",
	unread: "No reading",
} as const;

const PROBLEMS = Object.keys(PROBLEM_LABELS) as (keyof typeof PROBLEM_LABELS)[];

/**
 * The readings beside the tokens, and nothing derived from putting them together.
 *
 * No rate, no coefficient, no per-turn share. Whether the two move together at all is
 * the question this view exists to let somebody look at, and a fitted number printed
 * here would answer it before it had been asked.
 */
export function QuotaTrend({
	samples,
	turns,
	loading,
	error,
}: {
	samples: QuotaSample[];
	turns: TurnUsageRecord[];
	loading: boolean;
	error: string | undefined;
}) {
	const intervals = useMemo(() => quotaIntervals(samples, turns), [samples, turns]);
	const summaries = useMemo(() => quotaTrendSummaries(intervals), [intervals]);
	const problems = PROBLEMS.filter((problem) =>
		summaries.some((summary) => summary.rejected[problem] > 0),
	);

	if (error) {
		return (
			<p className="dialog__error" role="alert">
				{error}
			</p>
		);
	}
	if (samples.length === 0 && loading) return <LoadingLine />;
	if (intervals.length === 0) {
		return (
			<p className="usage-panel__state">
				One reading is taken after each turn, and a trend needs two.
			</p>
		);
	}

	return (
		<>
			<QuotaTrendChart samples={samples} turns={turns} now={Date.now()} />
			{/*
			 * Attribution, folded away. How much of the series could be compared at all is worth
			 * keeping, but it is a question about the measurement rather than about the account.
			 */}
			<details className="usage-panel__attribution">
				<summary className="text-btn">
					Movement beside the tokens used
					<CaretDownGlyph size={10} />
				</summary>
				<table className="usage-table">
					<thead>
						<tr>
							<th scope="col">Limit</th>
							<th scope="col">Moved</th>
							<th scope="col">Tokens</th>
							<th scope="col">Comparable</th>
							{problems.map((problem) => (
								<th scope="col" key={problem}>
									{PROBLEM_LABELS[problem]}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{summaries.map((summary) => (
							<tr key={summary.limitId}>
								<th scope="row">{summary.label}</th>
								<td>{summary.usable > 0 ? formatFraction(summary.deltaFraction) : null}</td>
								<td>
									{summary.usable > 0
										? formatCount(
												summary.tokens.input + summary.tokens.output + summary.tokens.cacheWrite,
											)
										: null}
								</td>
								<td>{`${summary.usable} of ${summary.intervals}`}</td>
								{problems.map((problem) => (
									<td key={problem}>{summary.rejected[problem] || null}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</details>
			{/* Only this server's sessions are measured, and the reading moves for every client. */}
			<p className="usage-panel__state">
				Other apps on the same subscription move these readings too.
			</p>
		</>
	);
}

export function UsagePanel({
	status,
	reports,
	loading,
	error,
	onRefresh,
	onClose,
	samples,
	sampleTurns,
	samplesLoading,
	samplesError,
	onLoadSamples,
	history,
	historyLoading,
	historyError,
	onLoadHistory,
}: Props) {
	const [view, setView] = useState<"now" | "trend" | "spend">("now");
	const [days, setDays] = useState(30);
	const loadHistory = useCallback(() => onLoadHistory?.(days || undefined), [days, onLoadHistory]);
	/*
	 * Asked for when their view is opened, not when the panel is. Both are on disk and
	 * cost a read, so somebody who only wants the gauges never pays for them.
	 */
	useEffect(() => {
		if (view === "trend") onLoadSamples?.();
		if (view === "spend") loadHistory();
	}, [loadHistory, onLoadSamples, view]);
	/*
	 * The quota belongs to the machine, not to a session, so opening the panel is the
	 * whole trigger. The server holds a recent answer, so this costs nothing when the
	 * panel is opened twice.
	 */
	useEffect(() => {
		if (status === "open") onRefresh();
	}, [onRefresh, status]);

	const visibleReports = reports ?? [];
	const latestFetchedAt = latestUsageFetchedAt(visibleReports);
	const hasReports = visibleReports.length > 0;
	const busy = view === "spend" ? historyLoading === true : loading;

	return (
		<Modal
			width="usage"
			onClose={onClose}
			className="dialog usage-panel"
			role="dialog"
			aria-modal="true"
			aria-label="Usage"
			aria-busy={busy}
		>
			<header className="dialog__head">
				<h2 className="dialog__title">Usage</h2>
				{latestFetchedAt !== undefined && view === "now" ? (
					<span className="usage-panel__age">{formatFetchedAge(latestFetchedAt)}</span>
				) : null}
				<div className="dialog__actions">
					<Tooltip content="Refresh" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Refresh"
							onClick={() => (view === "spend" ? loadHistory() : onRefresh(true))}
							disabled={busy}
						>
							<RefreshGlyph />
						</button>
					</Tooltip>
					<Tooltip content="Close" delay={200}>
						<button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
							<CloseGlyph />
						</button>
					</Tooltip>
				</div>
			</header>

			{onLoadSamples || onLoadHistory ? (
				<SegmentedControl
					className="usage-panel__views"
					options={[
						{ value: "now", label: "Now" },
						...(onLoadSamples ? [{ value: "trend", label: "Trend" } as const] : []),
						...(onLoadHistory ? [{ value: "spend", label: "Spend" } as const] : []),
					]}
					value={view}
					onChange={setView}
				/>
			) : null}

			<div className="usage-panel__body">
				{error && view === "now" ? (
					<p className="dialog__error" role="alert">
						{error}
					</p>
				) : null}
				{view === "spend" ? (
					<UsageHistoryView
						history={history ?? null}
						loading={historyLoading === true}
						error={historyError}
						days={days}
						onDays={setDays}
					/>
				) : view === "trend" ? (
					<QuotaTrend
						samples={samples ?? []}
						turns={sampleTurns ?? []}
						loading={samplesLoading === true}
						error={samplesError}
					/>
				) : (
					<>
						{error || hasReports ? null : loading ? (
							<LoadingLine />
						) : (
							<p className="usage-panel__state">No provider reports its limits</p>
						)}
						<div className="usage-panel__reports">
							{visibleReports.map((report) => (
								<UsageReportBlock key={report.provider} report={report} />
							))}
						</div>
					</>
				)}
			</div>
		</Modal>
	);
}
