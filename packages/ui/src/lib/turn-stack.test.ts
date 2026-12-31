import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DESKTOP_TURNS, PHONE_TURNS } from "./turn-layout.ts";
import {
	chosenTop,
	GAP,
	restHeight,
	stackEnd,
	stackedTurns,
	stripAt,
	TurnFolding,
} from "./turn-stack.ts";

const geometry = DESKTOP_TURNS;
const { step } = geometry;

/** How many of these turns, one under the other, are in the stack at a scroll position. */
function stackedAt(scrolled: number, heights: readonly number[], strips: readonly number[] = []) {
	const ends: number[] = [];
	for (const height of heights) ends.push((ends.at(-1) ?? 0) + geometry.turn + height);
	return stackedTurns({
		count: heights.length,
		endOf: (index) => (ends[index] as number) - scrolled,
		isStrip: (index) => strips.includes(index),
		geometry,
	});
}

describe("which turns are in the stack", () => {
	const short = Array(12).fill(200) as number[];

	test("none at the start of a conversation, and all of them past its end", () => {
		expect(stackedAt(0, short)).toBe(0);
		expect(stackedAt(100_000, short)).toBe(short.length);
	});

	test("a turn goes in when what is left of it below the stack is its last bit", () => {
		const third = 3 * 226 - stackEnd(2, geometry) - restHeight(geometry);
		expect(stackedAt(third - 1, short)).toBe(2);
		expect(stackedAt(third, short)).toBe(3);
	});

	test("a turn taller than the page keeps the ones before it in the stack all the way", () => {
		const long = [200, 200, 200, 200, 5000, 200];
		for (let scrolled = 900; scrolled < 5500; scrolled += 50)
			expect(stackedAt(scrolled, long)).toBe(4);
	});

	test("one that is a strip where it stands goes in as a whole", () => {
		const heights = [200, step, 200];
		const whole = 226 + geometry.turn + step - stackEnd(1, geometry) - step;
		expect(stackedAt(whole - 1, heights, [1])).toBe(1);
		expect(stackedAt(whole, heights, [1])).toBe(2);
	});

	test("a chosen turn comes to stand where the ones before it are in and it is not", () => {
		for (const index of [1, 3, 7]) {
			const top = index * 226 + geometry.turn;
			expect(stackedAt(top - chosenTop(index, geometry), short)).toBe(index);
		}
	});
});

describe("the strips", () => {
	test("the stack stops growing at four, and at two on a phone", () => {
		const ends = (at: typeof geometry) => [1, 2, 3, 4, 5, 40].map((count) => stackEnd(count, at));
		expect(ends(DESKTOP_TURNS)).toEqual([34, 68, 102, 136, 136, 136].map((end) => end + GAP));
		expect(ends(PHONE_TURNS)).toEqual([42, 84, 84, 84, 84, 84].map((end) => end + GAP));
	});

	test("on a phone only the last one stays, a step below the one for earlier turns", () => {
		const seen = (folded: number) =>
			Array.from({ length: folded }, (_, index) => stripAt(folded, index, PHONE_TURNS))
				.filter(({ opacity }) => opacity > 0)
				.map(({ y }) => y);
		expect(seen(1)).toEqual([0]);
		expect(seen(2)).toEqual([0, 42]);
		expect(seen(3)).toEqual([42]);
		expect(seen(12)).toEqual([42]);
	});

	test("lie a step apart, four at most, with the oldest gone", () => {
		const strips = [0, 1, 2, 3, 4, 5].map((index) => stripAt(6, index, geometry));
		expect(strips.map(({ y }) => y)).toEqual([0, 0, 0, 34, 68, 102]);
		expect(strips.map(({ opacity }) => opacity)).toEqual([0, 0, 0, 1, 1, 1]);
		expect(strips.every(({ formed }) => formed === 1)).toBe(true);
	});

	test("the last one is half a strip while its turn is half in", () => {
		expect(stripAt(2.5, 2, geometry)).toMatchObject({ y: 2 * step, formed: 0.5 });
		expect(stripAt(2.5, 1, geometry)).toMatchObject({ y: step, formed: 1, depth: 1.5 });
	});

	test("none of them jumps while turns go in one after the other", () => {
		for (let index = 0; index < 8; index += 1) {
			let before = stripAt(0, index, geometry);
			for (let folded = 0.05; folded < 10; folded += 0.05) {
				const now = stripAt(folded, index, geometry);
				expect(Math.abs(now.y - before.y)).toBeLessThan(step * 0.051);
				expect(Math.abs(now.opacity - before.opacity)).toBeLessThan(0.051);
				before = now;
			}
		}
	});
});

describe("folding in its own time", () => {
	const { requestAnimationFrame, cancelAnimationFrame } = globalThis;
	let next: FrameRequestCallback | undefined;
	let clock = 0;
	/** How many turns belong in the stack. */
	let target = 0;
	const foldingFrom = (count: number) => {
		const folding = new TurnFolding(
			() => target,
			() => {},
			() => geometry.strips,
		);
		folding.jump(count);
		return folding;
	};
	const frame = () => {
		const run = next;
		next = undefined;
		clock += 16;
		run?.(clock);
	};

	beforeEach(() => {
		next = undefined;
		globalThis.requestAnimationFrame = (run) => {
			next = run;
			return 1;
		};
		globalThis.cancelAnimationFrame = () => {
			next = undefined;
		};
	});
	afterEach(() => Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame }));

	/** What the stack shows on each frame on its way to this many turns. */
	function go(folding: TurnFolding, count: number): number[] {
		target = count;
		folding.go();
		const seen: number[] = [];
		while (next && seen.length < 200) {
			frame();
			seen.push(folding.at);
		}
		return seen;
	}

	test("a turn goes in and out over many frames, and never past where it goes", () => {
		const folding = foldingFrom(3);
		const folded = go(folding, 4);
		expect(folded.length).toBeGreaterThan(15);
		expect(folded).toEqual([...folded].sort((one, other) => one - other));
		expect(folded.at(-1)).toBe(4);

		const opened = go(folding, 3);
		expect(opened.length).toBeGreaterThan(15);
		expect(Math.min(...opened)).toBe(3);
	});

	test("a page thrown far away only shows the turns around where it lands", () => {
		const seen = go(foldingFrom(0), 40);
		expect(Math.min(...seen)).toBeGreaterThan(40 - geometry.strips - 1);
		expect(seen.at(-1)).toBe(40);
	});
});
