import { clsx } from "clsx";
import type { ComponentProps, ReactNode } from "react";
import { formatDurationMs } from "../lib/active-work.ts";
import { Tooltip } from "./ui/Tooltip.tsx";
import { WorkRow } from "./WorkRow.tsx";

/** A line of work as the transcript draws it, with room at the end for what can be done to it. */
export function ActiveWorkRow({
	state,
	elapsedMs,
	control,
	...row
}: Omit<ComponentProps<typeof WorkRow>, "time"> & {
	/** The state in a word, where the mark does not already say it. */
	state?: string | undefined;
	elapsedMs?: number | undefined;
	control?: ReactNode;
}) {
	const elapsed = formatDurationMs(elapsedMs);
	return (
		<div className="active-work__row">
			<WorkRow
				{...row}
				time={
					state && elapsed ? (
						<>
							<span className="active-work__state">{state}</span>
							{elapsed}
						</>
					) : (
						(state ?? elapsed)
					)
				}
			/>
			<div className="active-work__slot">{control}</div>
		</div>
	);
}

export function RowControl({
	label,
	quiet,
	className,
	...button
}: Omit<ComponentProps<"button">, "aria-label"> & {
	label: string;
	/** Out of the way until the row is pointed at. */
	quiet?: boolean;
}) {
	return (
		<Tooltip content={label} delay={200}>
			<button
				type="button"
				className={clsx("icon-btn", quiet && "active-work__dismiss", className)}
				aria-label={label}
				{...button}
			/>
		</Tooltip>
	);
}
