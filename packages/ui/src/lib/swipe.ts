import { type RefObject, useEffect, useRef } from "react";

/*
 * A horizontal drag that follows the finger, the way a phone's drawer and back swipe
 * answer. Touch events, not pointer events: a vertical scroll has to stay the browser's,
 * and only an uncommitted `touchmove` can still be taken from it.
 */

export type SwipeDrag = {
	/** The length of a full swipe: the width of what is being dragged. */
	width: number;
	move: (offset: number) => void;
	release: (commit: boolean) => void;
};

const SLOP = 10;
const FLICK_VELOCITY = 0.4;
const COMMIT_FRACTION = 0.4;
const VELOCITY_WINDOW_MS = 100;

/* A finger on something that can still scroll that way scrolls it; at its end the swipe passes up. */
function claimedBy(target: Element, root: Element, dx: number): boolean {
	for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
		if (el.matches("input, textarea, [contenteditable], [data-swipe-ignore]")) return true;
		if (el.scrollWidth <= el.clientWidth + 1) continue;
		const overflow = getComputedStyle(el).overflowX;
		if (overflow !== "auto" && overflow !== "scroll") continue;
		if (dx > 0 ? el.scrollLeft > 0 : el.scrollLeft < el.scrollWidth - el.clientWidth - 1)
			return true;
	}
	return false;
}

export function useSwipe(
	rootRef: RefObject<HTMLElement | null>,
	enabled: boolean,
	/** Which drag, if any, a swipe from `target` in `direction` starts. */
	pick: (target: Element, direction: 1 | -1) => SwipeDrag | null,
) {
	const pickRef = useRef(pick);
	pickRef.current = pick;
	useEffect(() => {
		const root = rootRef.current;
		if (!root || !enabled) return;
		let start: { x: number; y: number; target: Element } | null = null;
		let drag: { swipe: SwipeDrag; sign: 1 | -1; origin: number; offset: number } | null = null;
		/* Recent finger positions, for the speed at release. */
		let trail: { x: number; t: number }[] = [];
		const reset = () => {
			start = null;
			drag = null;
		};
		const onStart = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (event.touches.length !== 1 || !touch || !(event.target instanceof Element)) {
				if (drag) drag.swipe.release(false);
				reset();
				return;
			}
			start = { x: touch.clientX, y: touch.clientY, target: event.target };
			trail = [{ x: touch.clientX, t: event.timeStamp }];
		};
		const onMove = (event: TouchEvent) => {
			const touch = event.touches[0];
			if (!start || !touch) return;
			trail.push({ x: touch.clientX, t: event.timeStamp });
			while (trail.length > 2 && event.timeStamp - (trail[1]?.t ?? 0) > VELOCITY_WINDOW_MS)
				trail.shift();
			if (!drag) {
				const dx = touch.clientX - start.x;
				const dy = touch.clientY - start.y;
				if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
				const swipe =
					Math.abs(dx) > Math.abs(dy) * 1.2 &&
					event.cancelable &&
					!claimedBy(start.target, root, dx)
						? pickRef.current(start.target, dx > 0 ? 1 : -1)
						: null;
				if (!swipe) {
					start = null;
					return;
				}
				drag = { swipe, sign: dx > 0 ? 1 : -1, origin: touch.clientX, offset: 0 };
			}
			event.preventDefault();
			drag.offset = Math.min(
				drag.swipe.width,
				Math.max(0, drag.sign * (touch.clientX - drag.origin)),
			);
			drag.swipe.move(drag.offset);
		};
		const onEnd = (event: TouchEvent) => {
			if (drag) {
				const { swipe, sign, offset } = drag;
				const first = trail[0];
				const last = trail.at(-1);
				// A finger that stopped before lifting placed the drawer; it did not throw it.
				const v =
					first && last && event.timeStamp - last.t < VELOCITY_WINDOW_MS
						? (sign * (last.x - first.x)) / Math.max(1, last.t - first.t)
						: 0;
				swipe.release(
					v > FLICK_VELOCITY
						? offset > SLOP
						: v < -FLICK_VELOCITY
							? false
							: offset > swipe.width * COMMIT_FRACTION,
				);
			}
			reset();
		};
		root.addEventListener("touchstart", onStart, { passive: true });
		root.addEventListener("touchmove", onMove, { passive: false });
		root.addEventListener("touchend", onEnd);
		root.addEventListener("touchcancel", onEnd);
		return () => {
			root.removeEventListener("touchstart", onStart);
			root.removeEventListener("touchmove", onMove);
			root.removeEventListener("touchend", onEnd);
			root.removeEventListener("touchcancel", onEnd);
		};
	}, [rootRef, enabled]);
}
