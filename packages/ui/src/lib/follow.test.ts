import { describe, expect, test } from "bun:test";
import {
	NEAR_BOTTOM_PX,
	nextFollowState,
	type ScrollPosition,
	SHOW_JUMP_PX,
	showJumpButton,
} from "./follow.ts";

/** A scroller 600px tall, sitting `fromEnd` pixels short of a `content` tall column. */
function at(content: number, fromEnd: number): ScrollPosition {
	return { scrollTop: content - 600 - fromEnd, scrollHeight: content, clientHeight: 600 };
}

describe("nextFollowState", () => {
	test("keeps following while the column grows underneath the reader", () => {
		// The whole bug this replaced. The turn adds 4000px between the view scrolling
		// itself to the end and this running, so the gap is enormous and the scroller has
		// not moved. Reading the gap stopped the following for the rest of the turn.
		const grown = { scrollTop: 1_400, scrollHeight: 6_000, clientHeight: 600 };
		expect(nextFollowState(true, grown, 1_400)).toBe(true);
	});

	test("keeps following when the view scrolls itself to a new end", () => {
		expect(nextFollowState(true, at(6_000, 0), 1_400)).toBe(true);
	});

	test("keeps following through a history collapse and refill", () => {
		const collapsed = { scrollTop: 0, scrollHeight: 600, clientHeight: 600 };
		const following = nextFollowState(true, collapsed, 5_400);
		expect(following).toBe(true);
		expect(nextFollowState(following, { ...collapsed, scrollHeight: 6_000 }, 0)).toBe(true);
	});

	test("preserves follow state when shorter history clamps the scroll position", () => {
		expect(nextFollowState(true, at(2_000, 0), 5_400)).toBe(true);
		expect(nextFollowState(false, at(2_000, 0), 3_000)).toBe(false);
		expect(nextFollowState(true, at(2_000, 20), 5_400)).toBe(false);
	});

	test("stops following when the reader scrolls up", () => {
		expect(nextFollowState(true, at(6_000, 900), 5_400)).toBe(false);
	});

	test("scrolling up wins over sitting near the end", () => {
		// A reader who nudges away from the tail has said what they want, even from
		// inside the band that would otherwise re-pin them.
		expect(nextFollowState(true, at(6_000, 20), 5_400)).toBe(false);
	});

	test("treats sub-pixel wobble as standing still", () => {
		const wobbled = { scrollTop: 1_399.5, scrollHeight: 6_000, clientHeight: 600 };
		expect(nextFollowState(true, wobbled, 1_400)).toBe(true);
	});

	test("follows again once the reader comes back to the end", () => {
		expect(nextFollowState(false, at(6_000, NEAR_BOTTOM_PX), 2_000)).toBe(true);
	});

	test("stays away while the reader scrolls down but not to the end", () => {
		expect(nextFollowState(false, at(6_000, NEAR_BOTTOM_PX + 1), 2_000)).toBe(false);
	});
});

describe("showJumpButton", () => {
	test("stays away while the tail is followed", () => {
		expect(showJumpButton(true, at(6_000, 4_000))).toBe(false);
	});

	test("stays away when following stopped but the end is still on screen", () => {
		// Typing one line into the composer shrinks the scroller by about this much. The
		// reader can still see the tail, so offering to jump to it says nothing.
		expect(showJumpButton(false, at(6_000, 24))).toBe(false);
		expect(showJumpButton(false, at(6_000, SHOW_JUMP_PX))).toBe(false);
	});

	test("appears once the end is off the bottom of the screen", () => {
		expect(showJumpButton(false, at(6_000, SHOW_JUMP_PX + 1))).toBe(true);
		expect(showJumpButton(false, at(6_000, 4_000))).toBe(true);
	});

	test("hides before the following starts again, so the two never disagree", () => {
		expect(SHOW_JUMP_PX).toBeGreaterThan(NEAR_BOTTOM_PX);
		expect(showJumpButton(false, at(6_000, NEAR_BOTTOM_PX))).toBe(false);
	});
});
