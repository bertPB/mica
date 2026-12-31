/**
 * What has actually been spent, by day, session, model, or project.
 *
 * The server answers with one row per day, session, and model, which is the finest
 * grouping any of these views needs. Every view here is a sum over those rows, so
 * changing the grouping is arithmetic in the browser rather than another request.
 */
import type { UsageHistoryResult, UsageHistoryRow } from "@mica/protocol";
import { useMemo, useState } from "react";
import { CHART_COLOURS } from "../lib/chart-colours.ts";
import { modelDisplayName, providerName } from "../lib/models.ts";
import { useWidth } from "../lib/use-width.ts";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";

type Props = {
	history: UsageHistoryResult | null;
	loading: boolean;
	error: string | undefined;
	/** Zero is everything there is. The panel holds it, because its refresh asks for the same range. */
	days: number;
	onDays: (days: number) => void;
};

type Grouping = "date" | "session" | "model" | "project";

const RANGES = [
	{ value: 7, label: "7d" },
	{ value: 30, label: "30d" },
	{ value: 90, label: "90d" },
	{ value: 0, label: "All" },
];

const GROUPINGS: { value: Grouping; label: string }[] = [
	{ value: "date", label: "Day" },
	{ value: "session", label: "Session" },
	{ value: "model", label: "Model" },
	{ value: "project", label: "Repository" },
];

const METRICS: { value: Metric; label: string }[] = [
	{ value: "cost", label: "Cost" },
	{ value: "tokens", label: "Tokens" },
];

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

function money(value: number): string {
	return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(3)}`;
}

/** The last path segment is what tells two projects apart on screen. */
function projectName(cwd: string): string {
	return cwd.replace(/\/+$/, "").split("/").pop() || cwd;
}

/** A date without a time is read as UTC, which puts it on the day before in half the world. */
function dayLabel(date: string, format: Intl.DateTimeFormatOptions): string {
	return new Date(`${date}T00:00`).toLocaleDateString(undefined, format);
}

type Bucket = {
	key: string;
	label: string;
	detail?: string;
	input: number;
	output: number;
	reasoning: number;
	cacheWrite: number;
	cost: number;
	messages: number;
};

function identity(
	row: UsageHistoryRow,
	grouping: Grouping,
): { key: string; label: string; detail?: string } {
	switch (grouping) {
		case "date":
			return {
				key: row.date,
				label: dayLabel(row.date, { weekday: "short", day: "numeric", month: "short" }),
			};
		case "model":
			return {
				key: `${row.provider}/${row.model}`,
				label: modelDisplayName(undefined, row.model),
				detail: providerName(row.provider),
			};
		case "project":
			return { key: row.cwd, label: projectName(row.cwd), detail: row.cwd };
		case "session":
			return {
				key: row.sessionId,
				label: row.title ?? row.sessionId.slice(0, 8),
				detail: projectName(row.cwd),
			};
	}
}

function group(rows: UsageHistoryRow[], grouping: Grouping): Bucket[] {
	const buckets = new Map<string, Bucket>();
	for (const row of rows) {
		const { key, label, detail } = identity(row, grouping);
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = {
				key,
				label,
				...(detail ? { detail } : {}),
				input: 0,
				output: 0,
				reasoning: 0,
				cacheWrite: 0,
				cost: 0,
				messages: 0,
			};
			buckets.set(key, bucket);
		}
		bucket.input += row.input;
		bucket.output += row.output;
		bucket.reasoning += row.reasoning;
		bucket.cacheWrite += row.cacheWrite;
		bucket.cost += row.cost;
		bucket.messages += row.messages;
	}
	const list = [...buckets.values()];
	// Days read as a calendar, newest first. Everything else reads as a bill.
	return grouping === "date"
		? list.sort((left, right) => right.key.localeCompare(left.key))
		: list.sort((left, right) => right.cost - left.cost);
}

/**
 * Stacked columns, one per day, split by model.
 *
 * Drawn by hand rather than with a charting library: the server already answers
 * with one row per day and model, so there is nothing left for a library to do
 * except add four hundred kilobytes and a styling argument.
 */
const OTHER_COLOUR = "var(--non-text)";
/** Models drawn in their own colour. Everything past this is one "other" band. */
const COLUMN_SERIES = 6;

const HEIGHT = 190;
const PAD_LEFT = 52;
const PAD_BOTTOM = 22;
const PAD_TOP = 8;

type Metric = "cost" | "tokens";

/**
 * Cache reads are left out of every token figure here.
 *
 * They are an order of magnitude larger than everything else and cost a tenth as
 * much, so counting them makes one long session look like a month of work. Cost is
 * where they show up, because cost is what they were.
 */
function metricValue(
	row: Pick<UsageHistoryRow, "cost" | "input" | "output" | "cacheWrite">,
	metric: Metric,
): number {
	return metric === "cost" ? row.cost : row.input + row.output + row.cacheWrite;
}

function axisLabel(value: number, metric: Metric): string {
	return metric === "cost" ? money(value) : compact.format(value);
}

function SpendColumns({ rows, metric }: { rows: UsageHistoryRow[]; metric: Metric }) {
	const [measure, width] = useWidth(720);
	const chart = useMemo(() => {
		const totals = new Map<string, number>();
		for (const row of rows) {
			const key = row.model;
			totals.set(key, (totals.get(key) ?? 0) + metricValue(row, metric));
		}
		const ranked = [...totals.entries()].sort((left, right) => right[1] - left[1]);
		const named = ranked.slice(0, COLUMN_SERIES).map(([model]) => model);
		const series = [...named, ...(ranked.length > COLUMN_SERIES ? ["other"] : [])];
		const days = new Map<string, Map<string, number>>();
		for (const row of rows) {
			const band = named.includes(row.model) ? row.model : "other";
			const day = days.get(row.date) ?? new Map<string, number>();
			day.set(band, (day.get(band) ?? 0) + metricValue(row, metric));
			days.set(row.date, day);
		}
		const dates = [...days.keys()].sort();
		const peak = Math.max(
			...dates.map((date) => [...(days.get(date)?.values() ?? [])].reduce((a, b) => a + b, 0)),
			0,
		);
		return { series, days, dates, peak };
	}, [rows, metric]);

	if (chart.dates.length === 0 || chart.peak <= 0) return null;

	const plotWidth = width - PAD_LEFT;
	const plotHeight = HEIGHT - PAD_BOTTOM - PAD_TOP;
	const step = plotWidth / chart.dates.length;
	const barWidth = Math.max(2, Math.min(28, step - 3));
	const colourOf = (band: string) =>
		band === "other"
			? OTHER_COLOUR
			: (CHART_COLOURS[chart.series.indexOf(band) % CHART_COLOURS.length] ?? OTHER_COLOUR);
	// Four gridlines read as a scale without becoming a ladder.
	const gridlines = [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
		fraction,
		value: chart.peak * fraction,
		y: PAD_TOP + plotHeight * (1 - fraction),
	}));
	const labelEvery = Math.max(1, Math.ceil((chart.dates.length * 56) / plotWidth));
	const bandName = (band: string) =>
		band === "other" ? "Other" : modelDisplayName(undefined, band);

	return (
		<figure className="usage-chart" ref={measure}>
			<svg width={width} height={HEIGHT} role="img" aria-label="Spend per day by model">
				{gridlines.map((line) => (
					<g key={line.fraction}>
						<line className="usage-chart__grid" x1={PAD_LEFT} x2={width} y1={line.y} y2={line.y} />
						<text className="usage-chart__axis" x={PAD_LEFT - 8} y={line.y + 4} textAnchor="end">
							{metric === "cost" ? "$" : null}
							{compact.format(line.value)}
						</text>
					</g>
				))}
				{chart.dates.map((date, index) => {
					const day = chart.days.get(date);
					if (!day) return null;
					const x = PAD_LEFT + index * step + (step - barWidth) / 2;
					let y = PAD_TOP + plotHeight;
					return (
						<g key={date}>
							{chart.series.map((band) => {
								const value = day.get(band) ?? 0;
								if (value <= 0) return null;
								const height = (value / chart.peak) * plotHeight;
								y -= height;
								return (
									<rect
										key={band}
										x={x}
										y={y}
										width={barWidth}
										height={height}
										fill={colourOf(band)}
										rx={1}
									>
										<title>{`${bandName(band)}: ${axisLabel(value, metric)}`}</title>
									</rect>
								);
							})}
							{index % labelEvery === 0 ? (
								<text
									className="usage-chart__axis"
									x={x + barWidth / 2}
									y={HEIGHT - 5}
									textAnchor="middle"
								>
									{dayLabel(date, { day: "numeric", month: "short" })}
								</text>
							) : null}
						</g>
					);
				})}
			</svg>
			<figcaption className="usage-chart__legend">
				{chart.series.map((band) => (
					<span key={band}>
						<span className="usage-chart__swatch" style={{ background: colourOf(band) }} />
						{bandName(band)}
					</span>
				))}
			</figcaption>
		</figure>
	);
}

export function UsageHistoryView({ history, loading, error, days, onDays }: Props) {
	const [grouping, setGrouping] = useState<Grouping>("date");
	const [metric, setMetric] = useState<Metric>("cost");

	const rows = history?.rows ?? [];
	const buckets = useMemo(() => group(rows, grouping), [rows, grouping]);
	const total = useMemo(
		() =>
			buckets.reduce(
				(sum, bucket) => ({
					input: sum.input + bucket.input,
					output: sum.output + bucket.output,
					cacheWrite: sum.cacheWrite + bucket.cacheWrite,
					cost: sum.cost + bucket.cost,
					messages: sum.messages + bucket.messages,
				}),
				{ input: 0, output: 0, cacheWrite: 0, cost: 0, messages: 0 },
			),
		[buckets],
	);
	/** The biggest bucket sets the width of every share bar in the table. */
	const peak = useMemo(
		() =>
			buckets.reduce(
				(max, bucket) =>
					Math.max(
						max,
						metric === "cost" ? bucket.cost : bucket.input + bucket.output + bucket.cacheWrite,
					),
				0,
			),
		[buckets, metric],
	);

	return (
		<div className="usage-history">
			<div className="usage-history__controls">
				<SegmentedControl options={RANGES} value={days} onChange={onDays} />
				<SegmentedControl options={GROUPINGS} value={grouping} onChange={setGrouping} />
				<SegmentedControl options={METRICS} value={metric} onChange={setMetric} />
			</div>

			{error ? (
				<p className="dialog__error" role="alert">
					{error}
				</p>
			) : null}

			<SpendColumns rows={rows} metric={metric} />

			{buckets.length === 0 ? (
				loading ? (
					<LoadingLine />
				) : (
					<p className="usage-panel__state">Nothing spent in this range</p>
				)
			) : (
				<table className="usage-table usage-table--figures">
					<thead>
						<tr>
							<th scope="col">{GROUPINGS.find((option) => option.value === grouping)?.label}</th>
							<th scope="col">Cost</th>
							<th scope="col">Input</th>
							<th scope="col">Output</th>
							<th scope="col">Cache write</th>
							<th scope="col">Messages</th>
						</tr>
					</thead>
					<tbody>
						{buckets.map((bucket) => (
							<tr key={bucket.key}>
								<th scope="row" title={bucket.detail ?? bucket.label}>
									{/* The bar is the ranking; the number beside it is the exact figure. */}
									<span
										className="usage-table__share"
										style={{
											width: `${peak > 0 ? (metricValue(bucket, metric) / peak) * 100 : 0}%`,
										}}
									/>
									{bucket.label}
									{bucket.detail ? <small>{bucket.detail}</small> : null}
								</th>
								<td>{money(bucket.cost)}</td>
								<td>{compact.format(bucket.input)}</td>
								<td>{compact.format(bucket.output)}</td>
								<td>{compact.format(bucket.cacheWrite)}</td>
								<td>{compact.format(bucket.messages)}</td>
							</tr>
						))}
					</tbody>
					<tfoot>
						<tr>
							<th scope="row">Total</th>
							<td>{money(total.cost)}</td>
							<td>{compact.format(total.input)}</td>
							<td>{compact.format(total.output)}</td>
							<td>{compact.format(total.cacheWrite)}</td>
							<td>{compact.format(total.messages)}</td>
						</tr>
					</tfoot>
				</table>
			)}
		</div>
	);
}
