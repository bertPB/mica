import { type RefObject, useLayoutEffect } from "react";
import { ghostOf } from "./ghost.ts";
import { type MotionRole, motionTiming } from "./motion.ts";

/** What a stylesheet moves on the way out. */
function look(element: Element): Keyframe {
	const { opacity, transform, translate, scale } = getComputedStyle(element);
	return { opacity, transform, translate, scale, offset: 0 };
}

function part(element: HTMLElement, role: MotionRole): void {
	const ghost = ghostOf(element);
	const from = [element, ...element.children].map(look);
	const scrolled = [...element.querySelectorAll("*")].flatMap((child, index) =>
		child.scrollTop > 0 ? [{ index, top: child.scrollTop }] : [],
	);
	const { previousSibling: before, parentElement: host } = element;
	queueMicrotask(() => {
		// StrictMode takes an effect down while its element stays.
		if (element.isConnected) return;
		// In its own place, so what opened in the same step lies over it.
		if (before?.isConnected) before.after(ghost);
		else host?.append(ghost);
		const inside = ghost.querySelectorAll("*");
		for (const { index, top } of scrolled) inside.item(index).scrollTop = top;
		const timing = motionTiming(role);
		for (const [index, moving] of [ghost, ...ghost.children].entries())
			moving.animate([from[index] ?? {}], timing);
		setTimeout(() => ghost.remove(), timing.duration);
	});
}

/**
 * The way out of a dialog, a sheet or a menu.
 *
 * The layer itself is gone the moment its owner drops it, so nothing waits for it, and no
 * owner has to keep a closed one mounted. A copy stays behind and goes from how the layer
 * looked to how the stylesheet draws it under `data-ghost`.
 */
export function useParting(layer: RefObject<HTMLElement | null>, role: MotionRole): void {
	useLayoutEffect(() => {
		const element = layer.current;
		if (element) return () => part(element, role);
	}, [layer, role]);
}
