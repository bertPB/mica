import type { SessionStats } from "@mica/protocol";
import { type ReactNode, type RefObject, useCallback, useEffect, useState } from "react";
import { formatFetchedAge, sessionUsage } from "../lib/usage.ts";
import { useStore } from "../store.ts";
import { RefreshGlyph, ResetGlyph } from "./icons.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const count = new Intl.NumberFormat("en-US");

function clampToken(value: number): number {
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

/**
 * A session's tokens, without the cache reads.
 *
 * A long session reads its cached prompt back on every turn, so cache reads run to
 * hundreds of millions and drown every other figure in the same bar. They are the
 * cheapest tokens there are and they are counted in the cost, which is the number
 * that answers what they were worth.
 */
export function sessionTokenTotal(tokens: SessionStats["tokens"]): number {
	return clampToken(tokens.cacheWrite) + clampToken(tokens.input) + clampToken(tokens.output);
}

function capitalise(text: string): string {
	return text.replace(/^./, (letter) => letter.toUpperCase());
}

/** One labelled figure. There is no row for a figure that is zero or was never recorded. */
function Row({
	label,
	value,
	kind,
	nested,
	hot,
}: {
	label: string;
	value: ReactNode;
	/** The part of the token bar this row names. */
	kind?: "input" | "output" | "cache-write";
	/** Counted in the row above. */
	nested?: boolean;
	hot?: boolean;
}) {
	if (!value) return null;
	return (
		<div className="stats-panel__row" data-nested={nested}>
			<dt>
				{kind ? <span className={`stats-panel__swatch stats-panel__part--${kind}`} /> : null}
				{label}
			</dt>
			<dd data-high={hot}>{typeof value === "number" ? count.format(value) : value}</dd>
		</div>
	);
}

type StatsPanelContentProps = {
	stats: SessionStats | undefined;
	fetchedAt: number | undefined;
	refreshing: boolean;
	rememberedApprovals: number;
	onRefresh: () => void;
	onForgetApprovals: () => void;
};

export function StatsPanelContent({
	stats,
	fetchedAt,
	refreshing,
	rememberedApprovals,
	onRefresh,
	onForgetApprovals,
}: StatsPanelContentProps) {
	const recorded = useStore((state) =>
		state.selectedSessionId ? state.states[state.selectedSessionId] : undefined,
	);
	const age = formatFetchedAge(fetchedAt);
	const usage = stats
		? sessionUsage(stats, recorded?.usageRequests, recorded?.usageAggregate)
		: undefined;
	const context =
		stats?.contextUsage && stats.contextUsage.contextWindow > 0 ? stats.contextUsage : undefined;
	const contextHot = context !== undefined && context.percent >= 80;
	const cache = stats?.cacheHealth;
	const parts = usage
		? (
				[
					["cache-write", "Written to cache", clampToken(usage.tokens.cacheWrite)],
					["input", "Input", clampToken(usage.tokens.input)],
					["output", "Output", clampToken(usage.tokens.output)],
				] as const
			).filter(([, , value]) => value > 0)
		: [];
	const cacheRead = clampToken(usage?.tokens.cacheRead ?? 0);

	return (
		<>
			<header className="stats-panel__head">
				<h2>Session stats</h2>
				{age ? <span className="stats-panel__age">{age}</span> : null}
				<Tooltip content="Refresh" delay={200}>
					<button
						type="button"
						className="icon-btn"
						aria-label="Refresh session stats"
						onClick={onRefresh}
						disabled={refreshing}
					>
						<RefreshGlyph />
					</button>
				</Tooltip>
			</header>

			{!stats || !usage ? (
				refreshing ? (
					<LoadingLine />
				) : (
					<p className="stats-panel__state">No session stats yet</p>
				)
			) : (
				<div className="stats-panel__body">
					<dl>
						<Row
							label="API-equivalent cost"
							value={
								usage.cost > 0
									? `${usage.partialCost ? "At least " : ""}$${usage.cost.toFixed(2)}`
									: null
							}
						/>
						<Row label="Messages" value={stats.totalMessages} />
						<Row label="Tool calls" value={stats.toolCalls} />
					</dl>

					{context ? (
						<section>
							<dl>
								<Row label="Context" value={`${Math.round(context.percent)}%`} hot={contextHot} />
							</dl>
							<span className="meter" data-high={contextHot}>
								<span style={{ width: `${Math.min(100, Math.max(0, context.percent))}%` }} />
							</span>
							<dl>
								<Row label="Used" value={context.tokens} />
								<Row label="Window" value={context.contextWindow} />
							</dl>
						</section>
					) : null}

					{parts.length > 0 ? (
						<section>
							<dl>
								<Row label="Tokens" value={sessionTokenTotal(usage.tokens)} />
							</dl>
							<span className="meter stats-panel__parts">
								{parts.map(([kind, , value]) => (
									<span
										key={kind}
										className={`stats-panel__part--${kind}`}
										style={{
											width: `${((value / sessionTokenTotal(usage.tokens)) * 100).toFixed(2)}%`,
										}}
									/>
								))}
							</span>
							<dl>
								{parts.map(([kind, label, value]) => (
									<Row key={kind} kind={kind} label={label} value={value} />
								))}
								<Row nested label="Reasoning" value={clampToken(usage.tokens.reasoning)} />
							</dl>
						</section>
					) : null}

					{cache?.context ? (
						<section>
							<h3>In the context, estimated</h3>
							<dl>
								<Row label="Instructions" value={cache.context.instructions} />
								<Row label="Tools" value={cache.context.tools} />
								<Row label="Conversation" value={cache.context.conversation} />
								<Row label="Inherited handoff" value={cache.context.inheritedHandoff} />
							</dl>
						</section>
					) : null}

					{cacheRead > 0 || (cache && cache.retention !== "unknown") ? (
						<section>
							<h3>Prompt cache</h3>
							<dl>
								<Row label="Tokens read" value={cacheRead} />
								<Row
									label="Kept for"
									value={
										cache?.ttlMs
											? `${cache.ttlMs / 60_000} minutes`
											: cache?.retention === "none"
												? "Not kept"
												: null
									}
								/>
								<Row
									label="Cost to rebuild, estimated"
									value={
										cache?.estimatedRebuildCost ? `$${cache.estimatedRebuildCost.toFixed(3)}` : null
									}
								/>
								<Row label="Last lost to" value={cache?.reason && capitalise(cache.reason.name)} />
							</dl>
						</section>
					) : null}

					{rememberedApprovals > 0 ? (
						<div className="stats-panel__approvals">
							<span>
								{rememberedApprovals === 1
									? "1 remembered approval"
									: `${rememberedApprovals} remembered approvals`}
							</span>
							<Tooltip content="Forget remembered approvals" delay={200}>
								<button
									type="button"
									className="icon-btn"
									aria-label="Forget remembered approvals"
									onClick={onForgetApprovals}
								>
									<ResetGlyph />
								</button>
							</Tooltip>
						</div>
					) : null}
				</div>
			)}
		</>
	);
}

type StatsPanelProps = {
	open: boolean;
	anchorRef: RefObject<HTMLElement | null>;
	stats: SessionStats | undefined;
	onRefresh: () => Promise<void>;
	rememberedApprovals: number;
	onForgetApprovals: () => void;
	onClose: () => void;
};

export function StatsPanel({
	open,
	anchorRef,
	stats,
	onRefresh,
	rememberedApprovals,
	onForgetApprovals,
	onClose,
}: StatsPanelProps) {
	const [refreshing, setRefreshing] = useState(true);
	const [fetchedAt, setFetchedAt] = useState<number>();
	const refresh = useCallback(async () => {
		setRefreshing(true);
		try {
			await onRefresh();
			setFetchedAt(Date.now());
		} catch {
			// Keep the current stats and last successful fetch age after a failed refresh.
		} finally {
			setRefreshing(false);
		}
	}, [onRefresh]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	return (
		<Popover
			open={open}
			anchorRef={anchorRef}
			onClose={onClose}
			placement="bottom-end"
			className="stats-panel__popover"
		>
			<StatsPanelContent
				stats={stats}
				fetchedAt={fetchedAt}
				refreshing={refreshing}
				rememberedApprovals={rememberedApprovals}
				onRefresh={() => void refresh()}
				onForgetApprovals={onForgetApprovals}
			/>
		</Popover>
	);
}
