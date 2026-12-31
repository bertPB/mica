import { type RefObject, useLayoutEffect, useRef } from "react";
import { motionTiming } from "./motion.ts";

type Slide = { from: DOMRect; animation: Animation };

/**
 * Slides the plate under a choice from the last one to the new one.
 *
 * The plate is the `::before` of whichever element matches, so it belongs to its row: a list
 * that scrolls or reorders carries it along, and at rest there is nothing to keep in step.
 */
export function useSlidingPlate(root: RefObject<HTMLElement | null>, selector: string): void {
	const held = useRef<{ element: HTMLElement; slide?: Slide } | null>(null);
	useLayoutEffect(() => {
		const element = root.current?.querySelector<HTMLElement>(selector) ?? null;
		const last = held.current;
		if (last?.element === element) return;
		held.current = element && { element };
		if (!element || !last?.element.isConnected || !root.current) return;
		const view = root.current.getBoundingClientRect();
		const to = element.getBoundingClientRect();
		const from = shown(last.element, last.slide);
		// From just outside at most, when the last choice was scrolled away.
		const top = Math.min(view.bottom, Math.max(view.top - from.height, from.top));
		const grows = from.width !== to.width || from.height !== to.height;
		const animation = element.animate(
			{
				transform: [`translate(${from.left - to.left}px, ${top - to.top}px)`, "none"],
				// Without these the browser moves it apart from the page, which a new session keeps busy.
				...(grows
					? {
							width: [`${from.width}px`, `${to.width}px`],
							height: [`${from.height}px`, `${to.height}px`],
						}
					: {}),
			},
			{ pseudoElement: "::before", ...motionTiming("slide") },
		);
		held.current = {
			element,
			slide: { from: new DOMRect(from.left, top, from.width, from.height), animation },
		};
	});
}

/** Where the plate of an element is on screen, also while it is still on its way there. */
function shown(element: HTMLElement, slide: Slide | undefined): DOMRect {
	const to = element.getBoundingClientRect();
	const progress = slide?.animation.effect?.getComputedTiming().progress;
	if (!slide || progress === null || progress === undefined) return to;
	const at = (from: number, end: number): number => from + (end - from) * progress;
	return new DOMRect(
		at(slide.from.left, to.left),
		at(slide.from.top, to.top),
		at(slide.from.width, to.width),
		at(slide.from.height, to.height),
	);
}
