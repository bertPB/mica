/**
 * The stack of folded turns at the top of the page.
 *
 * The scroll position alone says how many turns are in it, so the same position always looks
 * the same, whichever way it was reached. Nothing in the conversation changes size for that: the
 * stack is drawn over the turns. A turn goes in and out in its own time, because one notch of a
 * wheel takes the page past it between two frames.
 */
import { springRate, springStep } from "./motion.ts";
import type { TurnGeometry } from "./turn-layout.ts";

/** Between the stack and what comes out from under it. A card's shadow reaches less far. */
export const GAP = 8;
/** Between that and a message, once the turn before it is in the stack. */
const LEAD = 12;

type StackGeometry = Pick<TurnGeometry, "step" | "strips">;

function clamp(value: number, least: number, most: number): number {
	return Math.min(most, Math.max(least, value));
}

/** Where the conversation comes out from under this many turns. */
export function stackEnd(count: number, { step, strips }: StackGeometry): number {
	return Math.min(count, strips) * step + GAP;
}

/** Where a turn that was chosen comes to stand, with the one before it in the stack. */
export function chosenTop(index: number, geometry: StackGeometry): number {
	return stackEnd(index, geometry) + LEAD / 2;
}

/** How much of an open turn is left when it goes in, so that the message after it stands clear. */
export function restHeight({ step, turn }: Pick<TurnGeometry, "step" | "turn">): number {
	return step - turn + LEAD;
}

/** How many turns are in the stack. */
export function stackedTurns({
	count,
	endOf,
	isStrip,
	geometry,
}: {
	count: number;
	/** Where a turn ends, measured from the top of the stack. */
	endOf: (index: number) => number;
	/** The turn is a strip where it stands, and goes in as a whole. */
	isStrip: (index: number) => boolean;
	geometry: StackGeometry & Pick<TurnGeometry, "turn">;
}): number {
	let stacked = 0;
	for (let past = count; stacked < past; ) {
		const middle = Math.floor((stacked + past) / 2);
		const left = isStrip(middle) ? geometry.step : restHeight(geometry);
		if (endOf(middle) <= stackEnd(middle, geometry) + left) stacked = middle + 1;
		else past = middle;
	}
	return stacked;
}

export type StripPlace = {
	y: number;
	/** How many strips it is from the front, itself included. */
	depth: number;
	opacity: number;
	/** How far it is from what was left of its turn, 0, to a strip, 1. */
	formed: number;
};

/** A strip while `folded` turns are in the stack, with a fraction while one goes in or out. */
export function stripAt(
	folded: number,
	index: number,
	{ step, strips }: StackGeometry,
): StripPlace {
	/** The turn at the top of the stack. */
	const first = Math.max(0, folded - strips);
	const depth = folded - index;
	return {
		y: Math.max(0, index - first) * step,
		depth,
		opacity: index === 0 ? clamp(1 - first, 0, 1) : clamp(index - first, 0, 1),
		formed: clamp(depth, 0, 1),
	};
}

/** Takes the stack from the number of turns it shows to the number there should be. */
export class TurnFolding {
	#at = 0;
	#velocity = 0;
	#frame = 0;
	#then: number | undefined;

	constructor(
		/**
		 * How many turns there should be. Asked on every frame and never kept: when older turns
		 * arrive, the page only gets its place back after the stack was drawn with them.
		 */
		private readonly target: () => number,
		/** Told of every frame of a movement. */
		private readonly moved: () => void,
		/** The most strips on screen, which changes with the width of the window. */
		private readonly strips: () => number,
	) {}

	/** How many turns the stack shows, with a fraction on the way. */
	get at(): number {
		return this.#at;
	}

	jump(count: number): void {
		this.stop();
		this.#at = count;
	}

	/** Turns came or went before all others. The stack still shows the same ones. */
	renumber(by: number): void {
		this.#at += by;
	}

	go(): void {
		if (this.#frame) return;
		this.#then = undefined;
		this.#frame = requestAnimationFrame(this.#step);
	}

	stop(): void {
		cancelAnimationFrame(this.#frame);
		this.#frame = 0;
		this.#velocity = 0;
	}

	#step = (now: number): void => {
		const seconds = (now - (this.#then ?? now - 16)) / 1000;
		this.#then = now;
		const to = this.target();
		// Turns further away than the stack is high would only flash by.
		const most = this.strips() + 1;
		const away = clamp(this.#at - to, -most, most);
		const [left, velocity] = springStep(away, this.#velocity, springRate("move"), seconds);
		if (Math.abs(left) < 0.005 && Math.abs(velocity) < 0.1) this.jump(to);
		else {
			this.#at = to + left;
			this.#velocity = velocity;
			this.#frame = requestAnimationFrame(this.#step);
		}
		this.moved();
	};
}
