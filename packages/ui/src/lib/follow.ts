/**
 * Whether the transcript is still following its tail.
 *
 * The reader follows the tail until they scroll up, and follows it again once they come
 * back to the end. That decision is taken from the direction the scroller moved, never
 * from how far away the end has got to.
 *
 * Position on its own cannot answer it. A running turn grows the column between the
 * moment the view scrolls itself to the end and the moment the scroll event it raised
 * is handled, so the end has already moved further away by the time anything measures
 * the gap. Reading that gap ended the following part way through every long turn, and
 * left the tail walking off the bottom of the screen while the agent kept writing.
 *
 * Growth leaves `scrollTop` alone, and the view only ever scrolls itself downward, so
 * under this rule neither can stop the following.
 */

/**
 * How close to the end still counts as reading the tail.
 *
 * Wide enough to survive sub-pixel line heights and fractional device pixel ratios. A
 * scroller sitting honestly at the end can measure several pixels short of it, and the
 * old 8px band called that "scrolled away".
 */
export const NEAR_BOTTOM_PX = 48;

/** Movement below this is sub-pixel wobble, not the reader moving anything. */
const WOBBLE_PX = 1;

/**
 * How far from the end the reader must be before `jump to live` appears.
 *
 * The follow state alone is too eager. Growing the composer shrinks the scroller, so a
 * reader who has typed one line is no longer following the tail while the tail is still
 * on screen, and the button appeared over a conversation the reader could already see.
 * Wider than {@link NEAR_BOTTOM_PX}, so coming back to the end hides the button before
 * the following starts again.
 */
export const SHOW_JUMP_PX = 80;

/** The measurements this needs from a scroller. */
export type ScrollPosition = {
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
};

/**
 * Work out whether to keep following, given where the scroller was a moment ago.
 *
 * Scrolling up wins over being near the end. A reader who nudges away from the tail
 * while the agent writes has said what they want, even from a few pixels out.
 */
export function nextFollowState(
	following: boolean,
	position: ScrollPosition,
	lastScrollTop: number,
): boolean {
	// A history refresh can shrink the column and clamp scrollTop, even to zero.
	// That browser adjustment is not the reader choosing to stop following.
	const end = Math.max(0, position.scrollHeight - position.clientHeight);
	if (lastScrollTop > end && Math.abs(position.scrollTop - end) <= WOBBLE_PX) return following;
	if (position.scrollTop < lastScrollTop - WOBBLE_PX) return false;
	const gap = position.scrollHeight - position.scrollTop - position.clientHeight;
	if (gap <= NEAR_BOTTOM_PX) return true;
	return following;
}

/**
 * Whether to offer `jump to live`.
 *
 * Asked of a position, not of the follow state alone, so the button says something the
 * reader can see: the tail is off the bottom of the screen.
 */
export function showJumpButton(following: boolean, position: ScrollPosition): boolean {
	if (following) return false;
	const gap = position.scrollHeight - position.scrollTop - position.clientHeight;
	return gap > SHOW_JUMP_PX;
}
