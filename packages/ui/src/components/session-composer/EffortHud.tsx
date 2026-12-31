import { useEffect, useRef, useState } from "react";
import { useParting } from "../../lib/parting.ts";
import { EffortMark } from "./EffortMark.tsx";

/** What one `⌘.` press put on screen. */
export type EffortHudEntry = {
	stop: string;
	fill: number;
	/** A run is in flight, so the change lands on the turn after it. */
	nextTurn: boolean;
};

const HOLD_MS = 900;

/**
 * The confirmation for `⌘.`.
 *
 * `signal` is a **fresh object per press**, which is what fires it. Identity rather than a
 * counter, so stepping to the same stop twice still confirms and the effect can depend on
 * exactly the thing that changed. A second press inside the hold resets the timer and
 * swaps the content in place rather than replaying the entry: re-entering on every press
 * of a key meant to be pressed four times in a row would strobe.
 */
export function EffortHud({ signal }: { signal: EffortHudEntry | null }) {
	const [shown, setShown] = useState<EffortHudEntry | null>(null);

	useEffect(() => {
		if (signal === null) return;
		setShown(signal);
		const timer = window.setTimeout(() => setShown(null), HOLD_MS);
		return () => window.clearTimeout(timer);
	}, [signal]);

	return shown === null ? null : <Hud {...shown} />;
}

function Hud({ stop, fill, nextTurn }: EffortHudEntry) {
	const hud = useRef<HTMLDivElement>(null);
	useParting(hud, "leave");
	return (
		<div ref={hud} className="effort-hud" role="status" aria-live="polite">
			<EffortMark fill={fill} />
			<span className="effort-hud__stop">{stop}</span>
			{nextTurn ? <span className="effort-hud__note">from the next turn</span> : null}
		</div>
	);
}
