/**
 * Where the conversation stands, and who moves it.
 *
 * A short one stands in the middle of the page and grows both ways. Once it fills the height
 * it is held at its end, until the reader scrolls up to read.
 */
import {
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { layoutTop, type TranscriptViewportHandle } from "../components/TranscriptViewport.tsx";
import { useStore } from "../store.ts";
import { nextFollowState, showJumpButton } from "./follow.ts";
import { TranscriptGlide } from "./transcript-glide.ts";

/** How long after a reconnect the replayed history counts as catch-up rather than live output. */
const CATCH_UP_WINDOW_MS = 10_000;
/** What the reader opened or folded changes size for this long. */
const CLICK_MS = 600;
/** Everything above the composer has its size this long after a session opens. */
const OPENING_MS = 300;

const UNSEEN = { room: 0, content: 0 };

export function useTranscriptPosition({
	readerKey,
	historyLoaded,
	ready,
	lead,
	viewport,
	paint,
}: {
	/** The session whose reader is on screen, or null while there is none. */
	readerKey: string | null;
	historyLoaded: boolean;
	/** The history on screen is the session's own, and no newer read of it is on its way. */
	ready: boolean;
	/** The gap above the first turn, which is no part of what stands in the middle. */
	lead: number;
	viewport: RefObject<TranscriptViewportHandle | null>;
	/** Draws the stack for where the conversation stands. `flush` when no render is under way. */
	paint: RefObject<(flush: boolean) => void>;
}) {
	const scrollRef = useRef<HTMLDivElement>(null);
	/** The content inside the scroller. */
	const columnRef = useRef<HTMLDivElement>(null);
	/** The turns and what follows them, which move together and are followed as they grow. */
	const groupRef = useRef<HTMLDivElement>(null);
	/** The room left under the group. */
	const endRef = useRef<HTMLDivElement>(null);
	/** What is drawn over the end of the transcript. */
	const overlayRef = useRef<HTMLDivElement>(null);
	const [glide] = useState(
		() => new TranscriptGlide(scrollRef, groupRef, () => paint.current(true)),
	);

	const pinned = useRef(true);
	/** Where the scroller was last seen, so a move can be told apart from a growth. */
	const lastScrollTop = useRef(0);
	/**
	 * Whether `jump to live` is on screen.
	 *
	 * Not a copy of {@link pinned}. Following stops for reasons the reader cannot see: typing
	 * grows the composer, which shrinks the scroller. So the button is decided from how far
	 * the end has got, through {@link showJumpButton}.
	 */
	const [jumpVisible, setJumpVisible] = useState(false);
	const setPinned = useCallback((next: boolean): void => {
		pinned.current = next;
		// Coming back to the tail always takes the button away.
		if (next) setJumpVisible(false);
	}, []);

	const seen = useRef(UNSEEN);
	/** How far down a conversation shorter than the page starts. */
	const middle = useRef(0);
	const clickedAt = useRef(Number.NEGATIVE_INFINITY);
	const openedAt = useRef(Number.NEGATIVE_INFINITY);
	/** No movement is shown while a session opens. */
	const opening = useRef(true);
	const shown = useRef(readerKey);
	if (shown.current !== readerKey) {
		shown.current = readerKey;
		seen.current = UNSEEN;
		opening.current = true;
	}
	// biome-ignore lint/correctness/useExhaustiveDependencies: every session opens for itself.
	useEffect(() => {
		if (!historyLoaded) return;
		const timer = window.setTimeout(() => {
			opening.current = false;
		}, OPENING_MS);
		return () => window.clearTimeout(timer);
	}, [readerKey, historyLoaded]);

	/*
	 * Where the end was when the connection went, while the reader was following it.
	 *
	 * A phone that comes back after minutes receives everything the agent did in one
	 * batch, and following that to its end skipped the reader past all of it. More than
	 * a screen of catch-up stops at the old end instead, with the jump button below.
	 */
	const catchUpFrom = useRef<number | null>(null);
	const catchUpHeld = useRef(false);
	useEffect(() => {
		let settle: number | undefined;
		// Subscribed rather than selected: closed, connecting and open can all land
		// between two renders, and the render would only ever see "open".
		const unsubscribe = useStore.subscribe((state, previous) => {
			if (state.status === previous.status) return;
			window.clearTimeout(settle);
			if (state.status !== "open") {
				const element = scrollRef.current;
				if (catchUpFrom.current === null && element && pinned.current)
					catchUpFrom.current = element.scrollHeight;
				return;
			}
			settle = window.setTimeout(() => {
				catchUpFrom.current = null;
				catchUpHeld.current = false;
			}, CATCH_UP_WINDOW_MS);
		});
		return () => {
			unsubscribe();
			window.clearTimeout(settle);
		};
	}, []);
	/*
	 * Keep the reader at the old end when the catch-up is more than a screen. Both the
	 * tail follow and the history reload would otherwise pin the view to the new end.
	 * True while the hold stands, so neither of them moves the reader; reaching the end
	 * by hand ends it.
	 */
	const holdForCatchUp = useCallback(
		(element: HTMLElement): boolean => {
			if (catchUpHeld.current) return !pinned.current;
			const from = catchUpFrom.current;
			if (from === null || element.scrollHeight - from <= element.clientHeight) return false;
			catchUpFrom.current = null;
			catchUpHeld.current = true;
			setPinned(false);
			glide.jump(element.clientHeight - from);
			lastScrollTop.current = element.scrollTop;
			setJumpVisible(showJumpButton(false, element));
			return true;
		},
		[setPinned, glide],
	);

	/**
	 * Put the conversation where it belongs after anything in it changed size, before that is
	 * painted. Says whether it is held at its end.
	 */
	const keepAtEnd = useCallback(
		(scroller: HTMLElement, starts = false): boolean => {
			const group = groupRef.current;
			const end = endRef.current;
			if (!group || !end) return false;
			if (starts) {
				// Another conversation: neither its position nor a catch-up in it carries over.
				setPinned(true);
				catchUpFrom.current = null;
				catchUpHeld.current = false;
			}
			const now = performance.now();
			const justClicked = now - clickedAt.current < CLICK_MS;
			const before = seen.current;
			const room =
				scroller.clientHeight - (layoutTop(group) - layoutTop(scroller)) - end.offsetHeight;
			const content = group.getBoundingClientRect().height;
			if (before.room !== room || before.content !== content) {
				seen.current = { room, content };
				// Following the end would push what was just opened off the top.
				if (now - openedAt.current < CLICK_MS && content > room + 1 && content > before.content)
					setPinned(false);
				const free = Math.max(0, room - content);
				middle.current = justClicked
					? Math.min(middle.current, free)
					: Math.round(Math.max(0, free - lead) / 2);
			}
			const follows = pinned.current && !holdForCatchUp(scroller);
			if (follows || middle.current > 0) {
				const target = () => middle.current || glide.end();
				if (opening.current || justClicked) glide.jump(target());
				else glide.settle(target);
			} else if (glide.place > 0) glide.jump(0);
			lastScrollTop.current = scroller.scrollTop;
			return follows;
		},
		[setPinned, holdForCatchUp, glide, lead],
	);

	/*
	 * Follow the tail as content arrives, and never yank the view while the reader is
	 * looking at older history.
	 *
	 * Most of the growth happens with no render at all: smooth streaming reveals text a frame
	 * at a time inside the message, an opened card pushes everything below it down, a diff
	 * settles late. So this watches the height of the turns rather than the timeline, and
	 * takes it up in the frame that brings it.
	 *
	 * `pinned` is the whole guard, and a scroll owns it through {@link nextFollowState}:
	 * scrolling up to read stops the following, coming back to the end starts it again, and
	 * `jump to live` starts it from anywhere.
	 *
	 * Keyed on the session because the scroller does not exist until one is chosen, and
	 * a conversation you have just opened starts at its newest message.
	 */
	useEffect(() => {
		if (!readerKey) return;
		setPinned(true);
		const element = scrollRef.current;
		const content = groupRef.current;
		if (!element || !content) return;
		// The previous session left its own position behind. Carrying that over would
		// read the new scroller as having jumped upward, and stop the follow at once.
		lastScrollTop.current = element.scrollTop;
		catchUpFrom.current = null;
		catchUpHeld.current = false;

		const resize = new ResizeObserver(() => {
			keepAtEnd(element);
			// New content lands below the reader without moving the scroller, so the
			// button has to be reconsidered here as well as on a scroll.
			if (!pinned.current) setJumpVisible(showJumpButton(false, element));
			paint.current(true);
		});
		resize.observe(content);
		resize.observe(element);

		const scrolled = (): void => {
			const byReader = glide.scrolled();
			const follows = pinned.current;
			// On the way to a turn the page can still be near the end, which is not coming back to it.
			const next =
				(follows || !glide.moving) && nextFollowState(follows, element, lastScrollTop.current);
			lastScrollTop.current = element.scrollTop;
			setPinned(next);
			setJumpVisible(showJumpButton(next, element));
			if (!byReader) return;
			// Scrolling down on the way to the end cuts the movement there, not the following.
			if (follows && next) keepAtEnd(element);
			paint.current(true);
		};
		// The reader takes over at once. A page held in the middle has nothing to scroll.
		const taken = (event: Event): void => {
			if (glide.place < 0 && !(event instanceof WheelEvent && event.deltaY >= 0)) glide.stop();
		};
		// A touch that scrolled nothing back leaves the reader on the way to the end.
		const released = (): void => {
			if (pinned.current) keepAtEnd(element);
		};
		const clicked = (event: Event): void => {
			const control = (event.target as Element).closest("summary, [aria-expanded]");
			if (!control) return;
			clickedAt.current = performance.now();
			const open =
				control.parentElement instanceof HTMLDetailsElement
					? control.parentElement.open
					: control.getAttribute("aria-expanded") === "true";
			if (!open) openedAt.current = clickedAt.current;
		};
		element.addEventListener("scroll", scrolled);
		element.addEventListener("wheel", taken, { passive: true });
		element.addEventListener("touchstart", taken, { passive: true });
		element.addEventListener("touchend", released);
		element.addEventListener("touchcancel", released);
		element.addEventListener("click", clicked, true);
		return () => {
			glide.stop();
			resize.disconnect();
			element.removeEventListener("scroll", scrolled);
			element.removeEventListener("wheel", taken);
			element.removeEventListener("touchstart", taken);
			element.removeEventListener("touchend", released);
			element.removeEventListener("touchcancel", released);
			element.removeEventListener("click", clicked, true);
		};
	}, [readerKey, setPinned, keepAtEnd, glide, paint]);

	/*
	 * Active Work and a question are drawn over the end of the transcript, so the reader
	 * keeps its height. The end spacer grows by what they cover of it instead, so the last
	 * message can still be scrolled up above them. Setting it on the column's style is
	 * also what lets a reader at the tail follow the new end.
	 */
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new session or history view mounts a new column and overlay to observe.
	useLayoutEffect(() => {
		const overlay = overlayRef.current;
		const column = columnRef.current;
		const bar = overlay?.parentElement;
		if (!overlay || !column || !bar) return;
		const measure = () => {
			const end = bar.getBoundingClientRect().top;
			const covered = (element: Element): string =>
				`${Math.max(0, end - element.getBoundingClientRect().top)}px`;
			column.style.setProperty("--bottom-overlay-height", covered(overlay));
			// The open roster is absolutely positioned above the overlay's measured box.
			const panel = overlay.querySelector('.active-work__panel[data-open="true"]');
			bar.style.setProperty("--bottom-overlay-height", covered(panel ?? overlay));
			// The end just moved, and following it in the next frame would paint it short first.
			if (scrollRef.current) keepAtEnd(scrollRef.current);
		};
		measure();
		const resize = new ResizeObserver(measure);
		const observePanel = () => {
			const panel = overlay.querySelector(".active-work__panel");
			if (panel) resize.observe(panel);
		};
		const mounts = new MutationObserver(() => {
			observePanel();
			measure();
		});
		mounts.observe(overlay, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: ["data-open", "data-collapsed"],
		});
		observePanel();
		resize.observe(overlay);
		resize.observe(bar);
		return () => {
			resize.disconnect();
			mounts.disconnect();
		};
	}, [readerKey, keepAtEnd]);

	/*
	 * History can replace the reading column after the session effect has run. Position
	 * the reader again when that load completes, before normal scroll handling resumes.
	 */
	useEffect(() => {
		if (!readerKey || !ready) return;
		const frame = window.requestAnimationFrame(() => {
			const element = scrollRef.current;
			if (!element || holdForCatchUp(element)) return;
			setPinned(true);
			keepAtEnd(element);
		});
		return () => window.cancelAnimationFrame(frame);
	}, [readerKey, ready, setPinned, holdForCatchUp, keepAtEnd]);

	const position = useMemo(
		() => ({
			scrollRef,
			columnRef,
			groupRef,
			endRef,
			overlayRef,
			glide,
			pinned,
			opening,
			setPinned,
			keepAtEnd,
			/** Rows above the reader changed size, and the scroller is about to make up for it. */
			adjust: (scrollTop: number): void => {
				glide.adjust(scrollTop);
				lastScrollTop.current = scrollTop;
			},
			/** What the reader just did changes the size of the page. They look at it, not at the end. */
			hold: (): void => {
				clickedAt.current = performance.now();
				setPinned(false);
			},
			/** Letting go of the end was for nothing when the reader is still at it. */
			followAgain: (): void => {
				const element = scrollRef.current;
				if (element && element.scrollHeight - element.scrollTop - element.clientHeight <= 1)
					setPinned(true);
			},
			/**
			 * The reader was led to a row. What holds it opens next, and grows like something they
			 * opened. In a session that is itself opening, nothing of it was on screen yet.
			 */
			led: (): void => {
				glide.scrolled();
				if (opening.current) return;
				clickedAt.current = performance.now();
				openedAt.current = clickedAt.current;
			},
			toEnd: (): void => {
				setPinned(true);
				glide.travel(() => middle.current || glide.end());
				viewport.current?.sync();
			},
			/** Bring the reader to a place in the conversation, which may move while they travel. */
			to: (place: () => number): void => {
				setPinned(false);
				glide.travel(() => Math.min(0, Math.max(glide.end(), place())));
				viewport.current?.sync();
			},
		}),
		[glide, viewport, setPinned, keepAtEnd],
	);
	return { position, jumpVisible };
}

export type TranscriptPosition = ReturnType<typeof useTranscriptPosition>["position"];
