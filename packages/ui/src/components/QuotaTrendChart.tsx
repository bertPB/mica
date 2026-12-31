/**
 * The quota readings as a picture.
 *
 * A reading is a fraction of a window at a moment, and a window resets. Drawn as one
 * line per limit, the resets are the vertical drops and the work between them is the
 * climb, which is the shape a person actually wants from this file. The old view
 * printed one row per interval, so a day of sampling was several hundred rows of text.
 *
 * Drawn by hand, like the spend chart, for the same reason: the arithmetic is a scale
 * and a path string.
 */
import type { QuotaSample, TurnUsageRecord } from "@mica/protocol";
import { useMemo, useState } from "react";
import { CHART_COLOURS } from "../lib/chart-colours.ts";
import { providerName } from "../lib/models.ts";
import { forecastWindow } from "../lib/quota-forecast.ts";
import { useWidth } from "../lib/use-width.ts";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";

const HEIGHT = 230;
const PAD_LEFT = 42;
const PAD_RIGHT = 8;
const PAD_TOP = 8;
const PAD_BOTTOM = 22;

/**
 * A fall this large is a reset rather than a correction.
 *
 * Providers do round their fractions, so a reading can dip a hair without the window
 * having turned over. Two points either side of a real reset are decades apart in
 * this number, so the threshold is not delicate.
 */
const RESET_DROP = 0.03;

const HOUR = 3_600_000;
/** Hours back from now, and zero for everything there is. */
const RANGES = [
	{ value: 12, label: "12h" },
	{ value: 24, label: "24h" },
	{ value: 24 * 7, label: "7d" },
	{ value: 0, label: "All" },
];

type Point = { at: number; fraction: number; resetsAt?: number };

type Series = {
	key: string;
	label: string;
	provider: string;
	colour: string;
	points: Point[];
	/** Where the line breaks because the window turned over. */
	breaks: number[];
};
/**
 * Short rolling windows, left out.
 *
 * A five-hour window turns over several times a day, so its line is a row of teeth
 * that says nothing a week later, and it crowds out the weekly windows that decide
 * whether work can continue. The reading is still on the gauges in the "now" view.
 */
const SHORT_WINDOW = /\b\d+\s*hours?\b/i;

function buildSeries(samples: readonly QuotaSample[], since: number): Series[] {
	const collected = new Map<string, Series>();
	const ordered = [...samples].sort((left, right) => left.at - right.at);
	for (const sample of ordered) {
		if (sample.at < since) continue;
		for (const limit of sample.limits) {
			if (limit.usedFraction === undefined) continue;
			if (SHORT_WINDOW.test(limit.label)) continue;
			const key = `${sample.provider}:${limit.id}`;
			let series = collected.get(key);
			if (!series) {
				series = {
					key,
					label: limit.label,
					provider: sample.provider,
					colour: CHART_COLOURS[collected.size % CHART_COLOURS.length] ?? "currentColor",
					points: [],
					breaks: [],
				};
				collected.set(key, series);
			}
			const previous = series.points.at(-1);
			if (previous && previous.fraction - limit.usedFraction > RESET_DROP) {
				series.breaks.push(series.points.length);
			}
			series.points.push({
				at: sample.at,
				fraction: limit.usedFraction,
				...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
			});
		}
	}
	return [...collected.values()].filter((series) => series.points.length > 1);
}

/**
 * Where a window is heading, measured against time actually spent working.
 *
 * The arithmetic lives in `quota-forecast.ts`; this only feeds it the readings since
 * the last reset. Wall-clock extrapolation used to live here and counted the hours
 * you were asleep as hours of spend.
 */
function outlook(series: Series, turns: readonly TurnUsageRecord[], now: number) {
	const last = series.points.at(-1);
	if (!last?.resetsAt) return undefined;
	const since = series.points.slice(series.breaks.at(-1) ?? 0);
	return forecastWindow({ since, resetsAt: last.resetsAt, turns, now });
}

function formatWhen(at: number): string {
	return new Date(at).toLocaleString(undefined, {
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function percent(fraction: number): string {
	return `${Math.round(fraction * 100)}%`;
}

export function QuotaTrendChart({
	samples,
	turns,
	now,
}: {
	samples: QuotaSample[];
	turns: TurnUsageRecord[];
	now: number;
}) {
	const [measure, width] = useWidth(720);
	const [hours, setHours] = useState(24);
	const [hidden, setHidden] = useState<Set<string>>(new Set());

	const series = useMemo(
		() => buildSeries(samples, hours === 0 ? 0 : now - hours * HOUR),
		[samples, hours, now],
	);
	const shown = series.filter((entry) => !hidden.has(entry.key));
	/*
	 * Measured over every reading, not the ones on screen.
	 *
	 * A weekly window is built over days, so a rate taken from the last twelve hours of
	 * it would be whatever happened this morning. Narrowing the range is a question
	 * about the picture, not about the arithmetic.
	 */
	const full = useMemo(() => buildSeries(samples, 0), [samples]);
	const outlooks = useMemo(
		() => new Map(full.map((entry) => [entry.key, outlook(entry, turns, now)])),
		[full, turns, now],
	);

	const forecast = series.some((entry) => outlooks.get(entry.key) !== undefined);
	const severalProviders = new Set(series.map((entry) => entry.provider)).size > 1;

	const controls = <SegmentedControl options={RANGES} value={hours} onChange={setHours} />;

	if (series.length === 0) {
		return (
			<>
				{controls}
				<p className="usage-panel__state">No readings in this range</p>
			</>
		);
	}

	const times = shown.flatMap((entry) => entry.points.map((point) => point.at));
	// The axis has to reach whatever is drawn ahead of now: a projection, and the reset
	// marker it runs towards.
	const ends = shown.flatMap((entry) => {
		const ahead = outlooks.get(entry.key);
		const resetsAt = entry.points.at(-1)?.resetsAt;
		return [...(ahead ? [ahead.until] : []), ...(resetsAt ? [resetsAt] : [])];
	});
	const from = Math.min(...(times.length > 0 ? times : [now]));
	const to = Math.max(...(times.length > 0 ? times : [now]), ...ends, now);
	const span = Math.max(1, to - from);
	const plotWidth = width - PAD_LEFT - PAD_RIGHT;
	const plotHeight = HEIGHT - PAD_TOP - PAD_BOTTOM;
	const x = (at: number) => PAD_LEFT + ((at - from) / span) * plotWidth;
	// Fixed at the window's own limit. A scale that grew past 100% was drawing a
	// quota a plan cannot have, and squashed every real line into the bottom third.
	const y = (fraction: number) => PAD_TOP + (1 - Math.min(fraction, 1)) * plotHeight;

	const paths = (entry: Series): string[] => {
		const segments: string[] = [];
		let cursor = 0;
		for (const index of [...entry.breaks, entry.points.length]) {
			const slice = entry.points.slice(cursor, index);
			cursor = index;
			if (slice.length < 2) continue;
			segments.push(
				slice
					.map(
						(point, position) => `${position === 0 ? "M" : "L"}${x(point.at)} ${y(point.fraction)}`,
					)
					.join(" "),
			);
		}
		return segments;
	};

	return (
		<>
			{controls}
			<figure className="usage-chart" ref={measure}>
				<svg width={width} height={HEIGHT} role="img" aria-label="Quota readings over time">
					{[0, 0.25, 0.5, 0.75, 1].map((fraction) => (
						<g key={fraction}>
							<line
								className="usage-chart__grid"
								x1={PAD_LEFT}
								x2={width - PAD_RIGHT}
								y1={y(fraction)}
								y2={y(fraction)}
							/>
							<text
								className="usage-chart__axis"
								x={PAD_LEFT - 8}
								y={y(fraction) + 4}
								textAnchor="end"
							>
								{percent(fraction)}
							</text>
						</g>
					))}
					{/* Now, so the dashed projections are visibly the part that has not happened. */}
					<line
						className="usage-chart__now"
						x1={x(now)}
						x2={x(now)}
						y1={PAD_TOP}
						y2={PAD_TOP + plotHeight}
					/>
					{shown.map((entry) => {
						const ahead = outlooks.get(entry.key);
						const last = entry.points.at(-1);
						return (
							<g key={entry.key}>
								{paths(entry).map((path) => (
									<path
										key={path.slice(0, 32)}
										className="usage-chart__line"
										d={path}
										stroke={entry.colour}
									/>
								))}
								{/*
								 * The band between a quiet day and a busy one, drawn behind the line
								 * it belongs to so the single dashed path is read as one outcome of
								 * several rather than as a prediction.
								 */}
								{ahead && last ? (
									<polygon
										className="usage-chart__band"
										fill={entry.colour}
										points={[
											`${x(last.at)},${y(last.fraction)}`,
											`${x(last.resetsAt ?? ahead.until)},${y(ahead.high)}`,
											`${x(last.resetsAt ?? ahead.until)},${y(ahead.low)}`,
										].join(" ")}
									/>
								) : null}
								{ahead && last ? (
									<path
										className="usage-chart__line usage-chart__line--forecast"
										d={`M${x(last.at)} ${y(last.fraction)} L${x(ahead.until)} ${y(ahead.untilFraction)}`}
										stroke={entry.colour}
									/>
								) : null}
								{/* Where this window turns over, in its own colour. */}
								{last?.resetsAt && last.resetsAt > from ? (
									<line
										className="usage-chart__reset"
										x1={x(last.resetsAt)}
										x2={x(last.resetsAt)}
										y1={PAD_TOP}
										y2={PAD_TOP + plotHeight}
										stroke={entry.colour}
									/>
								) : null}
							</g>
						);
					})}
					{[from, from + span / 2, to].map((at) => (
						<text
							key={at}
							className="usage-chart__axis"
							x={x(at)}
							y={HEIGHT - 5}
							textAnchor={at === from ? "start" : at === to ? "end" : "middle"}
						>
							{formatWhen(at)}
						</text>
					))}
				</svg>
			</figure>

			<table className="usage-table">
				<thead>
					<tr>
						<th scope="col">Limit</th>
						<th scope="col">Now</th>
						<th scope="col">Resets</th>
						{forecast ? <th scope="col">By then, at your pace</th> : null}
						{forecast ? <th scope="col">Quiet to busy days</th> : null}
					</tr>
				</thead>
				<tbody>
					{series.map((entry) => {
						const last = entry.points.at(-1);
						const ahead = outlooks.get(entry.key);
						const visible = !hidden.has(entry.key);
						return (
							<tr key={entry.key} data-hidden={visible ? undefined : "true"}>
								<th scope="row">
									<button
										type="button"
										className="usage-chart__series"
										aria-pressed={visible}
										onClick={() =>
											setHidden((current) => {
												const next = new Set(current);
												if (next.has(entry.key)) next.delete(entry.key);
												else next.add(entry.key);
												return next;
											})
										}
									>
										<span className="usage-chart__swatch" style={{ background: entry.colour }} />
										{entry.label}
										{severalProviders ? <small>{providerName(entry.provider)}</small> : null}
									</button>
								</th>
								<td>{last ? percent(last.fraction) : null}</td>
								<td>{last?.resetsAt ? formatWhen(last.resetsAt) : null}</td>
								{ahead ? (
									<>
										<td>
											{ahead.exhaustsAt
												? `Gone ${formatWhen(ahead.exhaustsAt)}`
												: percent(ahead.atReset)}
										</td>
										<td>{`${percent(ahead.low)} to ${percent(ahead.high)}`}</td>
									</>
								) : null}
							</tr>
						);
					})}
				</tbody>
			</table>
		</>
	);
}
