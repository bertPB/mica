/**
 * Drags a row with the pointer.
 *
 * What moves is a copy that follows the pointer exactly. The row itself stays in the list,
 * out of sight, where it holds the place it would land in. Let go, the copy flies there.
 *
 * The browser's own drag draws a faded picture of the row, tells nothing about where it is
 * let go, and always flies back to where it started.
 */
import { ghostOf } from "./ghost.ts";
import { motionTiming, restingBox } from "./motion.ts";

/** How far a press may stray and still be a click. */
const SLOP_PX = 5;
/** A finger that rests this long picks a row up, because one that moves scrolls the list. */
const HOLD_MS = 350;
/** This close to an end of the list it scrolls on, faster the closer the pointer is. */
const EDGE_PX = 40;
const EDGE_PX_PER_SECOND = 900;
const LIFTED = "scale(1.03)";
const FLAT = "scale(1)";

export type Landing = {
	/** What the copy comes down on. */
	on: Element;
	/** It has no place of its own there and goes into what it comes down on. */
	into?: boolean;
};

export type Carrying = {
	/** The row has left its place. */
	lifted: () => void;
	/** The pointer is somewhere else in the list, which may be what moved. */
	moved: (at: { x: number; y: number }) => void;
	/** Let go here, or called back with Escape. Says where it lands. */
	released: (dropped: boolean) => Landing | null;
	landed: () => void;
};

/** Start with the press on a row. Nothing happens unless the pointer then moves. */
export function carry(
	down: PointerEvent,
	row: HTMLElement,
	scroller: HTMLElement,
	{ lifted, moved, released, landed }: Carrying,
): void {
	if (down.button !== 0 || !down.isPrimary) return;
	const pressed = down.target as Element;
	// React sends a press in the row's own menu or dialog here too, wherever that is drawn.
	if (!row.contains(pressed)) return;
	// A link in a row, like the one to its pull request, is dragged by itself.
	if (pressed.closest("a")) return;
	const touch = down.pointerType === "touch";
	const listening = new AbortController();
	const { signal } = listening;
	let at = { x: down.clientX, y: down.clientY };
	let from = at;
	let box = new DOMRect();
	let copy: HTMLElement | null = null;
	let frame = 0;
	let last = 0;

	const place = (): string => `translate(${at.x - from.x}px, ${at.y - from.y}px)`;
	const lift = (): void => {
		from = at;
		box = row.getBoundingClientRect();
		copy = document.createElement("div");
		copy.className = "carried";
		Object.assign(copy.style, {
			top: `${box.top}px`,
			left: `${box.left}px`,
			width: `${box.width}px`,
			height: `${box.height}px`,
		});
		const sheet = ghostOf(row);
		sheet.style.transformOrigin = `${from.x - box.left}px ${from.y - box.top}px`;
		copy.append(sheet);
		document.body.append(copy);
		sheet.animate({ transform: [FLAT, LIFTED] }, { ...motionTiming("pop"), fill: "forwards" });
		document.documentElement.dataset.carrying = "";
		getSelection()?.removeAllRanges();
		last = performance.now();
		frame = requestAnimationFrame(scrollOn);
		lifted();
	};
	const scrollOn = (now: number): void => {
		const { top, bottom } = scroller.getBoundingClientRect();
		const near =
			Math.max(0, Math.min(1, (at.y - bottom + EDGE_PX) / EDGE_PX)) -
			Math.max(0, Math.min(1, (top + EDGE_PX - at.y) / EDGE_PX));
		if (near !== 0) scroller.scrollTop += (near * EDGE_PX_PER_SECOND * (now - last)) / 1000;
		last = now;
		frame = requestAnimationFrame(scrollOn);
	};
	const end = (dropped: boolean): void => {
		listening.abort();
		window.clearTimeout(hold);
		cancelAnimationFrame(frame);
		if (!copy) return;
		delete document.documentElement.dataset.carrying;
		land(copy, box, place(), released(dropped)).then(landed);
	};
	const hold = touch ? window.setTimeout(lift, HOLD_MS) : undefined;

	window.addEventListener(
		"pointermove",
		(event) => {
			at = { x: event.clientX, y: event.clientY };
			if (copy) {
				copy.style.transform = place();
				moved(at);
			} else if (Math.hypot(at.x - from.x, at.y - from.y) > SLOP_PX) {
				if (touch) end(false);
				else lift();
			}
		},
		{ signal },
	);
	scroller.addEventListener("scroll", () => copy && moved(at), { signal });
	window.addEventListener(
		"pointerup",
		() => {
			if (copy) swallowClick();
			end(true);
		},
		{ signal },
	);
	window.addEventListener("pointercancel", () => end(false), { signal });
	window.addEventListener("blur", () => end(false), { signal });
	window.addEventListener(
		"keydown",
		(event) => {
			if (!copy || event.key !== "Escape") return;
			event.preventDefault();
			event.stopImmediatePropagation();
			// The button is still down.
			window.addEventListener("pointerup", swallowClick, { once: true });
			end(false);
		},
		{ capture: true, signal },
	);
	if (!touch) return;
	// A held row must not scroll the page or open the menu of a long press.
	const keep = (event: Event): void => {
		if (copy) event.preventDefault();
	};
	// On what was pressed, which alone still hears the finger once the row moves to another group.
	pressed.addEventListener("touchmove", keep, { passive: false, signal });
	window.addEventListener("contextmenu", keep, { signal });
}

/** The press ends in a click on whatever is under the pointer, which was not meant. */
function swallowClick(): void {
	const swallow = (event: Event): void => {
		event.preventDefault();
		event.stopPropagation();
	};
	window.addEventListener("click", swallow, { capture: true, once: true });
	setTimeout(() => window.removeEventListener("click", swallow, { capture: true }));
}

/** Bring the copy down. A new press is not kept waiting for it. */
async function land(
	copy: HTMLElement,
	box: DOMRect,
	place: string,
	landing: Landing | null,
): Promise<void> {
	const timing = { ...motionTiming("move"), fill: "forwards" } as const;
	const to = landing
		? restingBox(landing.on, landing.on.closest("[data-moves]") ?? landing.on)
		: box;
	const flights = [
		copy.animate(
			{
				transform: [place, `translate(${to.left - box.left}px, ${to.top - box.top}px)`],
				...(landing?.into ? { opacity: [1, 0] } : {}),
			},
			timing,
		),
	];
	const sheet = copy.firstElementChild;
	if (sheet) {
		// A row can say more in its new place. It changes here, where it moves anyway.
		if (landing && !landing.into)
			sheet.replaceChildren(...ghostOf(landing.on as HTMLElement).childNodes);
		const { backgroundColor, boxShadow } = getComputedStyle(sheet);
		const raised = { backgroundColor, boxShadow };
		flights.push(
			sheet.animate(
				[
					{ ...raised, transform: LIFTED },
					{ ...raised, offset: 0.9 },
					{ backgroundColor: "transparent", boxShadow: "none", transform: FLAT },
				],
				timing,
			),
		);
	}
	const finish = (): void => {
		for (const flight of flights) flight.finish();
	};
	window.addEventListener("pointerdown", finish, { capture: true, once: true });
	await Promise.allSettled(flights.map((flight) => flight.finished));
	window.removeEventListener("pointerdown", finish, { capture: true });
	copy.remove();
}
