import type { UsageLimit, UsageReport } from "@mica/protocol";
import { providerName } from "../lib/models.ts";
import { usagePercent } from "../lib/usage.ts";

const DAY_MS = 86_400_000;
/** From here on, when the limit clears can change what to start now. */
const HIGH_PERCENT = 80;

type Fullest = { limit: UsageLimit; percent: number };

/** The limit that will stop work first. A provider reports several, and most move together. */
function fullest(report: UsageReport): Fullest | undefined {
	return report.limits.reduce<Fullest | undefined>((held, limit) => {
		const percent = usagePercent(limit.amount);
		return percent === undefined || (held && held.percent >= percent) ? held : { limit, percent };
	}, undefined);
}

function resetLabel(at: number, now: number): string {
	const left = at - now;
	const format: Intl.DateTimeFormatOptions =
		left < DAY_MS
			? { hour: "2-digit", minute: "2-digit" }
			: left < 6 * DAY_MS
				? { weekday: "long" }
				: { day: "numeric", month: "long" };
	return `resets ${left < DAY_MS ? "at " : ""}${new Intl.DateTimeFormat(undefined, format).format(at)}`;
}

/** How much of each provider's limit is gone, under the box where work is about to start. */
export function SessionUsageBlock({ reports }: { reports: UsageReport[] | undefined }) {
	const now = Date.now();
	const rows = (reports ?? []).flatMap((report) => {
		const found = fullest(report);
		if (!found) return [];
		const high = found.percent >= HIGH_PERCENT;
		const resetsAt = found.limit.window?.resetsAt;
		return [
			{
				provider: report.provider,
				// A provider over its limit reports more than 100, which a bar cannot show.
				percent: Math.min(100, Math.round(found.percent)),
				high,
				reset: high && resetsAt !== undefined && resetsAt > now ? resetLabel(resetsAt, now) : null,
			},
		];
	});
	if (rows.length === 0) return null;
	return (
		<section className="session-start-view__usage" aria-label="Usage">
			<span>Usage</span>
			{rows.map((row) => (
				<div className="session-start-view__usage-row" key={row.provider} data-high={row.high}>
					<b>{providerName(row.provider)}</b>
					<span className="meter" data-high={row.high} aria-hidden="true">
						<span style={{ width: `${row.percent}%` }} />
					</span>
					<em>{row.percent}%</em>
					{row.reset ? <span>{row.reset}</span> : null}
				</div>
			))}
		</section>
	);
}
