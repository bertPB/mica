import { Component, type ReactNode, type RefObject } from "react";
import { ghostOf } from "../../lib/ghost.ts";
import { motionTiming, restingBox } from "../../lib/motion.ts";

/** Room left around a row for its shadow. */
const SHADOW_PX = 6;
/** How far a list comes from the side when it takes the place of another one. */
const TURN_PX = 28;
/** A row that travels lies on a sheet of its own until this much of the way. */
const SHEET_UNTIL = 0.9;

type Place = { key: string; element: HTMLElement; box: DOMRect; group: string | undefined };

type Props = {
	rootRef: RefObject<HTMLDivElement | null>;
	className: string;
	/** Which list this is. Another one comes in from the side instead of being sorted into it. */
	view: string;
	/** The side the next list comes from. */
	side: 1 | -1;
	/** The rows change with every key the user types, too often to follow. */
	still?: boolean;
	/** Called when the new rows stand, before anyone looks where. */
	onPlaced?: () => void;
	children?: ReactNode;
};

/**
 * A list whose rows go to their new place instead of jumping there.
 *
 * Whatever has a `data-moves` name is followed by it, also from one `data-group` to another,
 * where React makes a new element. It works on what is on screen and not on every row: the
 * places are read right before and right after a change, and the change itself stays instant,
 * so nothing has to wait for a movement.
 */
export class Reflow extends Component<Props, object, Map<string, Place> | null> {
	/** Where each row on its way is going, and what takes it there. */
	#moving = new Map<HTMLElement, { to: DOMRect; animation: Animation }>();

	getSnapshotBeforeUpdate(previous: Props): Map<string, Place> | null {
		return this.props.still || previous.still || previous.view !== this.props.view
			? null
			: this.#places();
	}

	componentDidUpdate(previous: Props, _state: object, before: Map<string, Place> | null): void {
		const root = this.props.rootRef.current;
		if (!root) return;
		this.props.onPlaced?.();
		if (previous.view !== this.props.view) {
			root.animate(
				{
					opacity: [0, 1],
					transform: [`translateX(${this.props.side * TURN_PX}px)`, "none"],
				},
				motionTiming("slide"),
			);
			return;
		}
		if (!before?.size) return;
		this.#follow(root, before);
	}

	#places(): Map<string, Place> {
		const places = new Map<string, Place>();
		const elements = this.props.rootRef.current?.querySelectorAll<HTMLElement>("[data-moves]");
		for (const element of elements ?? []) {
			const key = element.dataset.moves ?? "";
			const group = element.closest<HTMLElement>("[data-group]")?.dataset.group;
			places.set(key, { key, element, box: element.getBoundingClientRect(), group });
		}
		return places;
	}

	#follow(root: HTMLElement, before: Map<string, Place>): void {
		const view = root.getBoundingClientRect();
		const seen = (box: DOMRect): boolean => box.bottom > view.top && box.top < view.bottom;
		const after = this.#places();
		const travellers = outOfLine(before, after);
		/** How far each row has come, for the ones that are still next to the same rows. */
		const shifts = new Map<string, number>();
		const moves: { place: Place; from: DOMRect; to: DOMRect }[] = [];
		for (const place of after.values()) {
			const from = before.get(place.key)?.box;
			if (!from) continue;
			const to = this.#moving.has(place.element) ? restingBox(place.element) : place.box;
			if (!travellers.has(place.key)) shifts.set(place.key, to.y - from.y);
			const going = this.#moving.get(place.element);
			if (going && same(going.to, to)) continue;
			going?.animation.cancel();
			if (!same(from, to) && (seen(from) || seen(to))) moves.push({ place, from, to });
		}
		const arrived = runs(after, before, shifts);
		const left = runs(before, after, shifts);

		for (const { place, from, to } of moves)
			this.#move(place.element, from, to, travellers.has(place.key));
		const timing = motionTiming("move");
		for (const { place, top, bottom, above, below } of arrived) {
			if (!seen(place.box)) continue;
			const edges = { top: [top - above, top], bottom: [bottom - below, bottom] } as const;
			place.element.animate({ ...uncovered(place.box, edges), opacity: [0, 1] }, timing);
		}
		for (const { place, top, bottom, above, below } of left) {
			if (!seen(place.box)) continue;
			const ghost = ghostOf(place.element);
			Object.assign(ghost.style, {
				position: "absolute",
				// Under the rows that close over it, whose movement can be a frame ahead.
				zIndex: "-1",
				top: `${place.box.top - view.top + root.scrollTop}px`,
				left: `${place.box.left - view.left}px`,
				width: `${place.box.width}px`,
				height: `${place.box.height}px`,
				margin: "0",
				listStyle: "none",
			});
			root.append(ghost);
			const edges = { top: [top, top + above], bottom: [bottom, bottom + below] } as const;
			ghost.animate({ ...uncovered(place.box, edges), opacity: [1, 0] }, timing).onfinish = () =>
				ghost.remove();
		}
	}

	#move(element: HTMLElement, from: DOMRect, to: DOMRect, travels: boolean): void {
		const timing = motionTiming("move");
		const start = `translate(${from.x - to.x}px, ${from.y - to.y}px)`;
		const animation = element.animate(
			{ transform: [start, "none"], ...(travels ? { zIndex: [3, 3] } : {}) },
			timing,
		);
		if (travels) {
			const sheet = { backgroundColor: "var(--raised)", boxShadow: "var(--shadow-card)" };
			element.firstElementChild?.animate([sheet, { ...sheet, offset: SHEET_UNTIL }, {}], timing);
		}
		this.#moving.set(element, { to, animation });
		const done = (): void => {
			if (this.#moving.get(element)?.animation === animation) this.#moving.delete(element);
		};
		animation.onfinish = done;
		animation.oncancel = done;
	}

	render(): ReactNode {
		return (
			<div ref={this.props.rootRef} className={this.props.className}>
				{this.props.children}
			</div>
		);
	}
}

function same(one: DOMRect, other: DOMRect): boolean {
	return Math.abs(one.x - other.x) < 0.5 && Math.abs(one.y - other.y) < 0.5;
}

/** The rows that pass over other ones: into another group, or past their neighbours in their own. */
function outOfLine(
	before: ReadonlyMap<string, Place>,
	after: ReadonlyMap<string, Place>,
): Set<string> {
	const travellers = new Set<string>();
	const stayed = (places: ReadonlyMap<string, Place>) => {
		const groups = new Map<string | undefined, string[]>();
		for (const { key, group } of places.values()) {
			if (!before.has(key) || !after.has(key)) continue;
			if (before.get(key)?.group !== after.get(key)?.group) {
				travellers.add(key);
				continue;
			}
			const keys = groups.get(group);
			if (keys) keys.push(key);
			else groups.set(group, [key]);
		}
		return groups;
	};
	const was = stayed(before);
	for (const [group, keys] of stayed(after)) {
		const ranks = new Map(was.get(group)?.map((key, rank) => [key, rank]));
		const jumps = keys.map((key, rank) => ({ key, by: rank - (ranks.get(key) ?? rank) }));
		const far = jumps.filter(({ by }) => Math.abs(by) > 1);
		for (const { key } of far.length > 0 ? far : jumps.filter(({ by }) => by < 0))
			travellers.add(key);
	}
	return travellers;
}

type Run = {
	place: Place;
	/** Where the whole run is, or was. */
	top: number;
	bottom: number;
	/** How far the rows next to it have come. */
	above: number;
	below: number;
};

/** The rows of one list that the other has not, next to each other, with what is around them. */
function runs(
	places: ReadonlyMap<string, Place>,
	other: ReadonlyMap<string, Place>,
	shifts: ReadonlyMap<string, number>,
): Run[] {
	const found: Run[] = [];
	let run: Place[] = [];
	let above: number | undefined;
	const close = (below: number | undefined): void => {
		const top = run[0]?.box.top ?? 0;
		const bottom = run.at(-1)?.box.bottom ?? top;
		// At an end of the list nothing holds that side, so the run keeps it where it is.
		const edges = { top, bottom, above: above ?? 0, below: below ?? 0 };
		for (const place of run) found.push({ place, ...edges });
		run = [];
	};
	for (const place of places.values()) {
		if (!other.has(place.key)) run.push(place);
		const shift = shifts.get(place.key);
		if (shift === undefined) continue;
		close(shift);
		above = shift;
	}
	close(undefined);
	return found;
}

/**
 * What can be seen of a row while the rows above and below its run move over it, so its text
 * and theirs are never on top of each other. The edges are where those rows are at the start
 * of the movement and at its end.
 */
function uncovered(
	{ top, bottom, height }: DOMRect,
	edges: Record<"top" | "bottom", readonly [number, number]>,
): PropertyIndexedKeyframes {
	const at = ([start, end]: readonly [number, number], progress: number): number =>
		start + (end - start) * progress;
	const passes = [edges.top, edges.bottom].flatMap(([start, end]) =>
		[top, bottom].map((line) => (line - start) / (end - start)),
	);
	const offset = [0, ...passes.filter((pass) => pass > 0 && pass < 1).sort((a, b) => a - b), 1];
	const cut = (by: number): string => `${by <= 0 ? -SHADOW_PX : Math.min(by, height)}px`;
	const clipPath = offset.map((progress) => {
		const over = cut(at(edges.top, progress) - top);
		const under = cut(bottom - at(edges.bottom, progress));
		return `inset(${over} -${SHADOW_PX}px ${under} -${SHADOW_PX}px)`;
	});
	return { clipPath, offset };
}
