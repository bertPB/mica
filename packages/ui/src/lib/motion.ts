import type { Transition } from "motion/react";

/*
 * Everything that moves is a spring that never overshoots. CSS owns the times, so Motion,
 * the Web Animations API and a stylesheet cannot drift apart when one is tuned.
 */
const ROLES = {
	pop: { token: "--motion-pop", fallback: 280 },
	slide: { token: "--motion-slide", fallback: 360 },
	move: { token: "--motion-move", fallback: 460 },
	pane: { token: "--motion-pane", fallback: 550 },
	leave: { token: "--motion-leave", fallback: 120 },
} as const;

export type MotionRole = keyof typeof ROLES;
export type SpringRole = Exclude<MotionRole, "leave">;

/** `--ease-spring` draws the spring from its start to this many radians of it. */
const SPRING_RADIANS = 8;
/** What Motion takes for the visual duration of a spring, in the same radians. */
const VISUAL_RADIANS = (2 * Math.PI) / 1.2;

const durations = new Map<MotionRole, number>();
const transitions = new Map<MotionRole, Transition>();

function token(name: string): string {
	if (typeof document === "undefined") return "";
	return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function motionDurationMs(role: MotionRole): number {
	const known = durations.get(role);
	if (known !== undefined) return known;
	const value = token(ROLES[role].token);
	const amount = Number.parseFloat(value) * (value.endsWith("ms") ? 1 : 1000);
	const duration = Number.isFinite(amount) ? amount : ROLES[role].fallback;
	durations.set(role, duration);
	return duration;
}

/** A role for the Web Animations API. */
export function motionTiming(role: MotionRole): { duration: number; easing: string } {
	const curve = token(role === "leave" ? "--ease-enter" : "--ease-spring");
	// `animate` throws on a curve the browser does not know, as Safari before 17.2 on `linear()`.
	const easing = CSS.supports("transition-timing-function", curve) ? curve : "ease-out";
	return { duration: motionDurationMs(role), easing };
}

/** Where something is once `slid`, which is it or what it lies in, has come to rest. */
export function restingBox(element: Element, slid: Element = element): DOMRect {
	const { e, f } = new DOMMatrix(getComputedStyle(slid).transform);
	const { x, y, width, height } = element.getBoundingClientRect();
	return new DOMRect(x - e, y - f, width, height);
}

/** How fast a spring closes in, in radians a second. */
export function springRate(role: SpringRole): number {
	return SPRING_RADIANS / (motionDurationMs(role) / 1000);
}

/** The same spring a frame at a time, for an end that moves: how far it still is, and how fast it goes. */
export function springStep(
	away: number,
	velocity: number,
	rate: number,
	seconds: number,
): [away: number, velocity: number] {
	const pull = velocity + rate * away;
	const fade = Math.exp(-rate * seconds);
	return [(away + pull * seconds) * fade, (velocity - rate * pull * seconds) * fade];
}

export function motionTransition(role: MotionRole): Transition {
	const known = transitions.get(role);
	if (known) return known;
	const transition: Transition =
		role === "leave"
			? { type: "tween", duration: motionDurationMs(role) / 1000, ease: "easeOut" }
			: { type: "spring", visualDuration: VISUAL_RADIANS / springRate(role), bounce: 0 };
	transitions.set(role, transition);
	return transition;
}
