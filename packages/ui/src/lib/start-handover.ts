import { motionTiming } from "./motion.ts";

/**
 * The move between the new session screen and its first message, both ways.
 *
 * Each half is measured before React changes the layout and played once it has: `send`
 * and `restore` read where things are now and return what to play after the commit.
 */
export type Handover = (root: HTMLElement, composer: HTMLElement) => void;

type Point = { x: number; y: number };

const BUBBLE = ".message-view__user-bubble";
/** What only the new session page has, which fades as the box leaves it. */
const SCENERY = ".crystal-field, .session-composer__tray, .session-start-view__usage";
const CONTENT = ".session-start-view__content";
const FLYING = `${BUBBLE}[data-handover]`;

/** Where an element's first line of text starts, in the root's coordinates. */
function textOrigin(element: Element, root: HTMLElement): Point {
	const box = element.getBoundingClientRect();
	const base = root.getBoundingClientRect();
	const style = getComputedStyle(element);
	return {
		x:
			box.left -
			base.left +
			Number.parseFloat(style.borderLeftWidth) +
			Number.parseFloat(style.paddingLeft),
		y:
			box.top -
			base.top +
			root.scrollTop +
			Number.parseFloat(style.borderTopWidth) +
			Number.parseFloat(style.paddingTop),
	};
}

/** A copy drawn in the root where the element is now, so it can outlive the element. */
function copyOf(element: HTMLElement, root: HTMLElement, zIndex = "20"): HTMLElement {
	const box = element.getBoundingClientRect();
	const base = root.getBoundingClientRect();
	const style = getComputedStyle(element);
	const copy = element.cloneNode(true) as HTMLElement;
	copy.setAttribute("aria-hidden", "true");
	copy.dataset.handover = "";
	Object.assign(copy.style, {
		position: "absolute",
		zIndex,
		left: `${box.left - base.left}px`,
		top: `${box.top - base.top + root.scrollTop}px`,
		width: `${box.width}px`,
		maxWidth: "none",
		boxSizing: "border-box",
		margin: "0",
		pointerEvents: "none",
		visibility: "visible",
		opacity: style.opacity,
		borderStyle: style.borderStyle,
	});
	root.append(copy);
	return copy;
}

/** The composer had box `from` before the layout changed; move and size it from there. */
function settle(composer: HTMLElement, from: DOMRect): void {
	const now = composer.getBoundingClientRect();
	const x = from.left - now.left;
	const y = from.top - now.top;
	if (Math.hypot(x, y) < 1 && Math.abs(from.width - now.width) < 1) return;
	composer.animate(
		[
			{ transform: `translate(${x}px, ${y}px)`, width: `${from.width}px` },
			{ transform: "none", width: `${now.width}px` },
		],
		motionTiming("move"),
	);
}

/** The bubble drawn as plain text, so the travel starts and ends looking like the field. */
function asText(textarea: HTMLElement) {
	return {
		backgroundColor: "transparent",
		borderColor: "transparent",
		color: getComputedStyle(textarea).color,
	};
}

function asBubble(bubble: HTMLElement) {
	const style = getComputedStyle(bubble);
	return {
		backgroundColor: style.backgroundColor,
		borderColor: style.borderTopColor,
		color: style.color,
	};
}

/** Measure the centred screen; play the prompt into its bubble and dock the composer. */
export function send(root: HTMLElement, composer: HTMLElement): Handover {
	const from = composer.getBoundingClientRect();
	const textarea = composer.querySelector("textarea");
	const origin = textarea ? textOrigin(textarea, root) : null;
	for (const element of root.querySelectorAll<HTMLElement>(SCENERY)) {
		const copy = copyOf(element, root, "0");
		copy.animate([{ opacity: 1 }, { opacity: 0 }], {
			...motionTiming("leave"),
			fill: "forwards",
		}).onfinish = () => copy.remove();
	}
	return (docked, dockedComposer) => {
		settle(dockedComposer, from);
		for (const stale of docked.querySelectorAll(FLYING)) stale.remove();
		const bubble = docked.querySelector<HTMLElement>(`article ${BUBBLE}`);
		if (!bubble || !textarea || !origin) return;
		const target = textOrigin(bubble, docked);
		const copy = copyOf(bubble, docked);
		bubble.style.visibility = "hidden";
		copy.animate(
			[
				{
					transform: `translate(${origin.x - target.x}px, ${origin.y - target.y}px)`,
					...asText(textarea),
				},
				{ transform: "none", ...asBubble(bubble) },
			],
			motionTiming("move"),
		).onfinish = () => {
			copy.remove();
			bubble.style.visibility = "";
		};
	};
}

/** Measure the docked screen; play the bubble back into the field and centre the composer. */
export function restore(root: HTMLElement, composer: HTMLElement): Handover {
	const from = composer.getBoundingClientRect();
	// A start that fails at once turns back the copy still on its way up, from where it is.
	const copies = [...root.querySelectorAll<HTMLElement>(FLYING)];
	const bubble = copies.at(-1) ?? root.querySelector<HTMLElement>(`article ${BUBBLE}`);
	const start = bubble ? textOrigin(bubble, root) : null;
	const look = bubble ? asBubble(bubble) : null;
	const copy = bubble ? copyOf(bubble, root) : null;
	for (const stale of copies) stale.remove();
	return (centred, centredComposer) => {
		// The screen's own entrance would replay on the way back and fade the composer out.
		for (const animation of centred.querySelector(CONTENT)?.getAnimations() ?? []) {
			animation.finish();
		}
		for (const element of centred.querySelectorAll(SCENERY))
			element.animate([{ opacity: 0 }, { opacity: 1 }], motionTiming("move"));
		const textarea = centredComposer.querySelector("textarea");
		// Before the composer slides: its transform would put the field back where it was.
		const end = textarea ? textOrigin(textarea, centred) : null;
		settle(centredComposer, from);
		if (!copy || !start || !look || !textarea || !end) {
			copy?.remove();
			return;
		}
		copy.animate(
			[
				{ transform: "none", opacity: 1, ...look },
				{
					transform: `translate(${end.x - start.x}px, ${end.y - start.y}px)`,
					opacity: 0,
					...asText(textarea),
				},
			],
			{ ...motionTiming("move"), fill: "forwards" },
		).onfinish = () => copy.remove();
		textarea.animate([{ opacity: 0 }, { opacity: 1 }], motionTiming("move"));
	};
}
