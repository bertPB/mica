/**
 * Moves the conversation from where it stands on the page to where it belongs.
 *
 * Where it stands is one number: how far its first line is below the top of the page, less
 * than zero once it is scrolled. A conversation shorter than the page is held in the middle by a
 * transform and a taller one is scrolled, and as one number a single movement can start as the
 * first and end as the second.
 */
import type { RefObject } from "react";
import { springRate, springStep } from "./motion.ts";

/**
 * Less than a line of text at the end is taken at once: what grows by so little already moves
 * by itself. In the middle of the page nothing keeps to an edge, so there every step slides.
 */
const LINE_PX = 12;
/** The furthest a movement starts from its end, as a part of the page. */
const FURTHEST = 0.75;
/** A browser rounds a scroll position it is given. */
const ROUNDING_PX = 1;

export class TranscriptGlide {
	#target: (() => number) | null = null;
	/** Where the movement has got to. The scroller only holds a rounded part of it. */
	#reached = 0;
	#velocity = 0;
	/** What is left to the transform. */
	#shifted = 0;
	/**
	 * Where the scroller was last put or seen, or null when it is to be asked. When the page gets
	 * shorter the browser moves the scroller first, and only this still knows what is on screen.
	 */
	#written: number | null = null;
	#frame = 0;
	/** When the last frame of the movement was, or nothing before its first. */
	#at: number | undefined;

	constructor(
		private readonly scroller: RefObject<HTMLElement | null>,
		private readonly group: RefObject<HTMLElement | null>,
		/** Told of every frame of a movement. */
		private readonly moved: () => void,
	) {}

	/** Where the conversation stands on the page. */
	get place(): number {
		if (this.#target) return this.#reached;
		return this.#shifted - (this.#written ?? this.scroller.current?.scrollTop ?? 0);
	}

	get moving(): boolean {
		return this.#target !== null;
	}

	/** Where a conversation scrolled to its end stands. */
	end = (): number => {
		const scroller = this.scroller.current;
		return scroller ? -Math.max(0, scroller.scrollHeight - scroller.clientHeight) : 0;
	};

	/** Stand somewhere at once. */
	jump(place: number): void {
		this.stop();
		this.#write(place);
	}

	/** Take up a change in what is on the page, sliding if it is a line or more. */
	settle(target: () => number): void {
		const place = target();
		const off = Math.abs(this.place - place);
		const taken = place > 0 ? ROUNDING_PX : LINE_PX;
		if (this.#target || (off > taken && off < (this.scroller.current?.clientHeight ?? 0))) {
			this.#start(target);
			this.#write(this.#reached);
		} else this.#write(place);
	}

	/** Go somewhere, however far it is: what lies between is skipped, not run past. */
	travel(target: () => number): void {
		const reach = (this.scroller.current?.clientHeight ?? 0) * FURTHEST;
		const to = target();
		this.jump(Math.min(to + reach, Math.max(to - reach, this.place)));
		this.#start(target);
	}

	stop(): void {
		cancelAnimationFrame(this.#frame);
		this.#target = null;
		this.#velocity = 0;
	}

	/** The scroller is about to be put here because rows above changed size. Nothing moves on screen. */
	adjust(scrollTop: number): void {
		this.#reached -= scrollTop - (this.scroller.current?.scrollTop ?? scrollTop);
		this.#written = null;
	}

	/** The scroller moved. Says whether something other than this moved it. */
	scrolled(): boolean {
		const { scrollTop } = this.scroller.current ?? { scrollTop: 0 };
		const own = this.#written === null || Math.abs(scrollTop - this.#written) <= ROUNDING_PX;
		this.#written = scrollTop;
		if (own) return false;
		this.stop();
		this.#shift(0);
		return true;
	}

	#start(target: () => number): void {
		if (!this.#target) {
			this.#reached = this.place;
			this.#at = undefined;
			this.#frame = requestAnimationFrame(this.#step);
		}
		this.#target = target;
	}

	#step = (now: number): void => {
		// The scroll bar and the keys move the page without a word to anyone.
		if (!this.#target || this.scrolled()) return;
		// Timed from its first frame, which may come long after the rows that caused it.
		const seconds = (now - (this.#at ?? now - 16)) / 1000;
		this.#at = now;
		const target = this.#target();
		const [left, velocity] = springStep(
			this.#reached - target,
			this.#velocity,
			springRate("pane"),
			seconds,
		);
		this.#velocity = velocity;
		if (Math.abs(left) < 0.5 && Math.abs(velocity) < 20) {
			this.stop();
			this.#write(target);
		} else {
			this.#reached = target + left;
			this.#write(this.#reached);
			this.#frame = requestAnimationFrame(this.#step);
		}
		this.moved();
	};

	#write(place: number): void {
		const scroller = this.scroller.current;
		if (!scroller) return;
		const end = -this.end();
		const top = Math.min(end, Math.max(0, -place));
		// Past the end is the bounce of an overscroll, which a write would cut short.
		if (scroller.scrollTop !== top && !(top === end && scroller.scrollTop > end))
			scroller.scrollTop = top;
		this.#written = scroller.scrollTop;
		this.#shift(place + top);
	}

	#shift(shift: number): void {
		this.#shifted = shift;
		if (this.group.current)
			this.group.current.style.transform = shift === 0 ? "" : `translateY(${shift}px)`;
	}
}
