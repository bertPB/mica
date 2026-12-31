import { clsx } from "clsx";
import type { ReactNode } from "react";
import { CaretDownGlyph, CaretRightGlyph } from "./icons.tsx";

/** One line about something that happened in a turn. The whole line opens what it names. */
export function WorkRow({
	glyph,
	label,
	children,
	time,
	tone,
	expanded,
	onOpen,
}: {
	glyph: ReactNode;
	label: ReactNode;
	/** What it happened to. Wraps, because a verdict can be a sentence. */
	children?: ReactNode;
	time?: ReactNode;
	tone?: "failed" | "waiting" | undefined;
	/** Set on a line that unfolds in place instead of opening something elsewhere. */
	expanded?: boolean | undefined;
	onOpen?: (() => void) | undefined;
}) {
	const copy = (
		<>
			<span className="work-row__glyph" aria-hidden="true">
				{glyph}
			</span>
			<span className="work-row__copy">
				<span className="work-row__label">{label}</span>
				{children ? <> {children}</> : null}
			</span>
			{time ? <span className="work-row__time">{time}</span> : null}
		</>
	);
	const className = clsx("work-row", tone && `work-row--${tone}`);
	return onOpen ? (
		<button type="button" className={className} aria-expanded={expanded} onClick={onOpen}>
			{copy}
			{expanded === undefined ? (
				<CaretRightGlyph className="work-row__caret" size={10} />
			) : (
				<CaretDownGlyph className="turn-fold__caret" size={10} />
			)}
		</button>
	) : (
		<div className={className}>{copy}</div>
	);
}

/** The mark of work in progress: one drifting facet on a raised strip. */
export function LiveRow({
	verb,
	children,
	time,
}: {
	verb: string;
	children?: ReactNode;
	time?: string | undefined;
}) {
	return (
		<div className="live-row" role="status">
			<span className="live-row__mark status-dot--ambient" aria-hidden="true" />
			<span className="live-row__verb">{verb}</span>
			{children}
			{time ? <span className="live-row__time">{time}</span> : null}
		</div>
	);
}
