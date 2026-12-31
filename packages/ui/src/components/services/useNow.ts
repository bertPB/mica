import { useEffect, useState } from "react";

/**
 * The clock, re-read on an interval, for uptimes and "ago" facts.
 *
 * Thirty seconds by default: a `12m` uptime does not need to tick, and a row that
 * re-rendered every second would make the popover the busiest thing on screen.
 */
export function useNow(intervalMs = 30_000): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
		return () => window.clearInterval(timer);
	}, [intervalMs]);
	return now;
}
