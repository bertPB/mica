import {
	defaultRangeExtractor,
	elementScroll,
	useVirtualizer,
	type Virtualizer,
} from "@tanstack/react-virtual";
import {
	type ReactNode,
	type Ref,
	type RefObject,
	useEffect,
	useImperativeHandle,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useStable } from "../lib/stable.ts";
import { TranscriptDisclosure, TranscriptDisclosureContext } from "../lib/transcript-disclosure.ts";

export function pinnedTranscriptRows(
	keys: readonly string[],
	pinned: ReadonlySet<string>,
): number[] {
	return keys.flatMap((key, index) => (pinned.has(key) ? [index] : []));
}

type RowAnchor = { key: string; top: number };

/** A row the reader is led to, with a nonce where the same row can be asked for twice. */
export type RowTarget = { key: string; nonce?: number };

export type TranscriptViewportHandle = {
	/** Where a row starts below the first one, estimated until it is drawn, or where the last ends. */
	startOf: (index: number) => number;
	/** Draw the rows of a scroll position written from outside, without waiting for its event. */
	sync: () => void;
};

/** Where an element starts on the page, whatever is scrolled or moved by a transform. */
export function layoutTop(element: HTMLElement): number {
	let top = 0;
	for (let node: Element | null = element; node instanceof HTMLElement; node = node.offsetParent) {
		top += node.offsetTop;
	}
	return top;
}

/**
 * Hand the virtualizer a scroll position written behind its back.
 *
 * Rows measured before the scroll event arrives move the scroll from the virtualizer's own
 * offset, so with the old one they would undo the write. The virtualizer then ignores that event,
 * which reports an offset it already holds, so the render it would have caused is asked for here.
 */
function syncOffset(virtualizer: Virtualizer<HTMLDivElement, Element>, scroller: HTMLElement) {
	virtualizer.scrollOffset = scroller.scrollTop;
	virtualizer.scrollAdjustments = 0;
	virtualizer.options.onChange?.(virtualizer, false);
}

export function TranscriptViewport<T>({
	rows,
	rowKey,
	scrollRef,
	renderRow,
	target: requestedTarget,
	viewId,
	onScrollAdjustment,
	keepAtEnd,
	onSettle,
	estimateRow,
	handle,
	disclosure: viewDisclosure,
}: {
	rows: readonly T[];
	rowKey: (row: T) => string;
	scrollRef: RefObject<HTMLDivElement | null>;
	renderRow: (row: T, index: number) => ReactNode;
	target?: RowTarget;
	viewId: string;
	onScrollAdjustment?: (scrollTop: number) => void;
	/**
	 * Given by a view that opens at its newest row. Scrolls to the end when the reader
	 * follows it, and says whether it did. `opening` is true until the first rows stand.
	 */
	keepAtEnd?: (scroller: HTMLElement, opening: boolean) => boolean;
	/** Changed rows are measured and in place. Called before they are painted. */
	onSettle?: () => void;
	/** About how tall a row is, before it is drawn. */
	estimateRow?: (row: T) => number;
	handle?: Ref<TranscriptViewportHandle>;
	disclosure?: TranscriptDisclosure;
}) {
	const root = useRef<HTMLDivElement>(null);
	const [localDisclosure] = useState(() => new TranscriptDisclosure());
	const disclosure = viewDisclosure ?? localDisclosure;
	const [pinned, setPinned] = useState<Set<string>>(new Set());
	const keyboardRows = useRef(new Map<string, boolean>());
	const [margin, setMargin] = useState(0);
	// Held by value: a streamed token makes new rows, but not other keys.
	const keys = useStable(useMemo(() => rows.map(rowKey), [rows, rowKey]));
	const heldKeys = useRef(keys);
	const unmeasuredNewKeys = useRef<ReadonlySet<string>>(new Set());
	const dragging = useRef(false);
	const heldRow = useRef<RowAnchor | null>(null);
	/** Where this view last put the scroller, which tells the reader's own scrolling apart. */
	const written = useRef(0);
	const target = useStable(requestedTarget);
	const shownTarget = useRef<RowTarget | undefined>(undefined);
	if (target && target !== shownTarget.current) {
		// Rows that arrive with a target must not hold the reader where they are.
		heldRow.current = null;
	} else if (
		!heldRow.current &&
		heldKeys.current[0] !== keys[0] &&
		keys.includes(heldKeys.current[0] ?? "")
	) {
		const top = scrollRef.current?.getBoundingClientRect().top ?? 0;
		const row = Array.from(
			root.current?.querySelectorAll<HTMLElement>("[data-transcript-row]") ?? [],
		).find((element) => element.getBoundingClientRect().bottom > top);
		if (row?.dataset.transcriptRow)
			heldRow.current = {
				key: row.dataset.transcriptRow,
				top: row.getBoundingClientRect().top,
			};
	}
	const virtualizer = useVirtualizer({
		count: rows.length,
		enabled: rows.length > 0,
		initialRect: { width: 800, height: 800 },
		// Past any end, so the first render mounts the last rows; the browser clamps the scroll.
		initialOffset: keepAtEnd ? Number.MAX_SAFE_INTEGER : 0,
		getScrollElement: () => scrollRef.current,
		scrollToFn: (offset, options, instance) => {
			onScrollAdjustment?.(offset + (options.adjustments ?? 0));
			elementScroll(offset, options, instance);
			written.current = scrollRef.current?.scrollTop ?? 0;
		},
		getItemKey: (index) => keys[index] ?? index,
		estimateSize: (index) => {
			const row = rows[index];
			return (row !== undefined ? estimateRow?.(row) : undefined) ?? 160;
		},
		overscan: 6,
		scrollMargin: margin,
		rangeExtractor: (range) =>
			Array.from(
				new Set([
					...defaultRangeExtractor(range),
					...pinnedTranscriptRows(keys, pinned),
					...(target && keys.includes(target.key) ? [keys.indexOf(target.key)] : []),
					...(heldRow.current ? pinnedTranscriptRows(keys, new Set([heldRow.current.key])) : []),
				]),
			).sort((a, b) => a - b),
	});
	/*
	 * Compensate only rows wholly above the viewport. The stock rule shifts the scroll
	 * for any row measured for the first time whose top is above it, judging by the
	 * estimate. A reply re-keyed after a reconnect is such a row: it spans the reader
	 * and grows below it, and the shift threw the reader past everything it brought.
	 * So a row new to the list is judged by its real size. Any other row is judged by the
	 * size it had, which for one scrolled into range for the first time is the estimate:
	 * the reader's position already counts that much for it, and a tall one mounted out of
	 * sight above would otherwise push down everything on screen.
	 *
	 * The position is read from the scroller, and given to the virtualizer, which adds the
	 * difference to its own offset: a scroll set in this frame has not reached that yet.
	 */
	virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, delta, instance) => {
		const first = !instance.itemSizeCache.has(item.key);
		const key = String(item.key);
		const added = first && (!heldKeys.current.includes(key) || unmeasuredNewKeys.current.has(key));
		const end = item.start + item.size + (added ? delta : 0);
		const top = scrollRef.current?.scrollTop ?? instance.scrollOffset ?? 0;
		if (top !== written.current) {
			instance.scrollOffset = top;
			instance.scrollAdjustments = 0;
		}
		return end <= top && (first || instance.scrollDirection !== "backward");
	};
	useImperativeHandle(
		handle,
		() => ({
			startOf: (index) => {
				// Asked first, it brings the starts up to date with rows measured since the last render.
				const total = virtualizer.getTotalSize();
				const row = virtualizer.measurementsCache[index];
				return row ? row.start - virtualizer.options.scrollMargin : total;
			},
			sync: () => {
				if (scrollRef.current) syncOffset(virtualizer, scrollRef.current);
			},
		}),
		[virtualizer, scrollRef],
	);
	/** Scroll so the held row is back at the height it was read at. */
	const restoreRow = useRef((_held: RowAnchor): void => {});
	restoreRow.current = (held) => {
		const scroller = scrollRef.current;
		const row = Array.from(
			root.current?.querySelectorAll<HTMLElement>("[data-transcript-row]") ?? [],
		).find((element) => element.dataset.transcriptRow === held.key);
		if (!scroller || !row) return;
		const off = row.getBoundingClientRect().top - held.top;
		if (off !== 0) {
			onScrollAdjustment?.(scroller.scrollTop + off);
			scroller.scrollTop += off;
		}
		written.current = scroller.scrollTop;
		syncOffset(virtualizer, scroller);
	};
	// Not a layout effect: a scroller mounted together with this view has no ref yet in one.
	useEffect(() => {
		const element = root.current;
		const scroller = scrollRef.current;
		if (!element || !scroller) return;
		let width = element.clientWidth;
		const measure = () => {
			setMargin(layoutTop(element) - layoutTop(scroller));
			if (width !== element.clientWidth) {
				width = element.clientWidth;
				const top = scroller.getBoundingClientRect().top;
				const row = Array.from(element.querySelectorAll<HTMLElement>("[data-transcript-row]")).find(
					(item) => item.getBoundingClientRect().bottom > top,
				);
				const anchor = row?.dataset.transcriptRow
					? { key: row.dataset.transcriptRow, top: row.getBoundingClientRect().top }
					: null;
				heldRow.current = anchor;
				virtualizer.measure();
				requestAnimationFrame(() => {
					if (anchor) restoreRow.current(anchor);
					heldRow.current = null;
				});
			}
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		for (
			let child: Element = element;
			child !== scroller && child.parentElement;
			child = child.parentElement
		) {
			for (
				let sibling = child.previousElementSibling;
				sibling;
				sibling = sibling.previousElementSibling
			) {
				observer.observe(sibling);
			}
		}
		observer.observe(scroller);
		return () => observer.disconnect();
	}, [scrollRef, virtualizer]);
	useLayoutEffect(() => {
		const previous = heldKeys.current;
		heldKeys.current = keys;
		// During a scroll the virtualizer leaves measuring to its observer, which runs after this.
		unmeasuredNewKeys.current = new Set(
			virtualizer
				.getVirtualItems()
				.map((item) => String(item.key))
				.filter(
					(key) =>
						!virtualizer.itemSizeCache.has(key) &&
						(!previous.includes(key) || unmeasuredNewKeys.current.has(key)),
				),
		);
		const scroller = scrollRef.current;
		if (!scroller || previous.length === 0) return;
		const held = heldRow.current;
		if (held && keys.indexOf(previous[0] ?? "") > 0) {
			const restore = () => {
				if (heldRow.current !== held) return;
				held.top -= scroller.scrollTop - written.current;
				restoreRow.current(held);
			};
			written.current = scroller.scrollTop;
			restore();
			requestAnimationFrame(() => {
				restore();
				// Removing the older-page control changes the scroll margin in the next measurement pass.
				requestAnimationFrame(() => {
					restore();
					if (heldRow.current === held) heldRow.current = null;
				});
			});
		} else if (previous[0] !== keys[0] && !previous.some((key) => keys.includes(key))) {
			setPinned(new Set());
			virtualizer.measure();
			scroller.scrollTop = 0;
		}
	}, [keys, scrollRef, virtualizer]);
	const totalSize = virtualizer.getTotalSize();
	/*
	 * New rows are measured and scrolled to within the commit that brings them, before
	 * anything is painted. Rows start at an estimated height, so the end is only known once
	 * the rows on screen are measured, and measuring can bring more rows into the range.
	 * Left to the next frames, each of those steps was painted: opening a conversation
	 * showed an older turn first and then the last one.
	 */
	const settledKeys = useRef<readonly string[] | null>(null);
	useLayoutEffect(() => {
		const scroller = scrollRef.current;
		if (!keepAtEnd || !scroller || keys.length === 0 || settledKeys.current === keys) return;
		const atEnd = keepAtEnd(scroller, settledKeys.current === null);
		// Rows measured in this commit change the height, and that render is already queued.
		if (virtualizer.getTotalSize() !== totalSize) return;
		if (atEnd && virtualizer.scrollOffset !== scroller.scrollTop) {
			syncOffset(virtualizer, scroller);
			return;
		}
		settledKeys.current = keys;
		onSettle?.();
	});
	useLayoutEffect(() => {
		shownTarget.current = target;
		if (!target) return;
		Array.from(root.current?.querySelectorAll<HTMLElement>("[data-transcript-row]") ?? [])
			.find((element) => element.dataset.transcriptRow === target.key)
			?.scrollIntoView({ block: "center" });
	}, [target]);
	useEffect(() => {
		const element = root.current;
		if (!element) return;
		const currentKeys = new Set(keys);
		for (const key of keyboardRows.current.keys()) {
			if (!currentKeys.has(key)) keyboardRows.current.delete(key);
		}
		const keyFor = (node: Node | null) => {
			const parent = node instanceof Element ? node : node?.parentElement;
			const row = parent?.closest<HTMLElement>("[data-transcript-row]");
			return row && element.contains(row) ? row.dataset.transcriptRow : undefined;
		};
		// Chromium briefly clears activeElement while Tab scrolls its next destination into view.
		let tabbing = false;
		const update = () => {
			const next = new Set<string>();
			const focused = keyFor(document.activeElement);
			if (tabbing && !focused) return;
			for (const row of element.querySelectorAll<HTMLElement>("[data-transcript-row]")) {
				const key = row.dataset.transcriptRow;
				if (!key) continue;
				keyboardRows.current.set(
					key,
					[
						...row.querySelectorAll<HTMLElement>(
							"button, input, select, textarea, a[href], summary, [tabindex], [contenteditable=true]",
						),
					].some(
						(control) =>
							control.tabIndex >= 0 &&
							!control.matches(":disabled") &&
							control.getClientRects().length > 0,
					),
				);
			}
			if (focused) {
				const index = keys.indexOf(focused);
				next.add(focused);
				for (const direction of [-1, 1]) {
					for (let distance = 1; distance <= 8; distance++) {
						const key = keys[index + direction * distance];
						if (!key) break;
						next.add(key);
						if (keyboardRows.current.get(key) === true) break;
					}
				}
			}
			const selection = document.getSelection();
			if (selection && !selection.isCollapsed) {
				const range = selection.getRangeAt(0);
				const first = keyFor(range.startContainer);
				const last = keyFor(range.endContainer);
				if (range.intersectsNode(element)) {
					const a = first ? keys.indexOf(first) : 0,
						b = last ? keys.indexOf(last) : keys.length - 1;
					for (let index = Math.min(a, b); index <= Math.max(a, b); index++) {
						const key = keys[index];
						if (key) next.add(key);
					}
				}
			}
			// During a drag the browser has not yet committed both selection endpoints.
			if (dragging.current) {
				for (const row of element.querySelectorAll<HTMLElement>("[data-transcript-row]")) {
					if (row.dataset.transcriptRow) next.add(row.dataset.transcriptRow);
				}
			}
			setPinned((current) =>
				current.size === next.size && [...next].every((key) => current.has(key)) ? current : next,
			);
		};
		const down = () => {
			dragging.current = true;
			update();
		};
		const up = () => {
			dragging.current = false;
			update();
		};
		const blur = () => queueMicrotask(update);
		const keyDown = (event: KeyboardEvent) => {
			if (event.key === "Tab") tabbing = true;
		};
		const keyUp = (event: KeyboardEvent) => {
			if (event.key !== "Tab") return;
			tabbing = false;
			update();
		};
		element.addEventListener("pointerdown", down);
		document.addEventListener("pointerup", up);
		document.addEventListener("pointercancel", up);
		document.addEventListener("selectionchange", update);
		document.addEventListener("focusin", update);
		document.addEventListener("focusout", blur);
		document.addEventListener("keydown", keyDown, true);
		document.addEventListener("keyup", keyUp, true);
		scrollRef.current?.addEventListener("scroll", update);
		return () => {
			element.removeEventListener("pointerdown", down);
			document.removeEventListener("pointerup", up);
			document.removeEventListener("pointercancel", up);
			document.removeEventListener("selectionchange", update);
			document.removeEventListener("focusin", update);
			document.removeEventListener("focusout", blur);
			document.removeEventListener("keydown", keyDown, true);
			document.removeEventListener("keyup", keyUp, true);
			scrollRef.current?.removeEventListener("scroll", update);
		};
	}, [keys, scrollRef]);
	const visible = virtualizer.getVirtualItems();
	let end = 0;
	return (
		<TranscriptDisclosureContext.Provider value={disclosure}>
			<div ref={root} className="transcript-viewport" data-transcript-view={viewId}>
				{visible.map((item) => {
					const gap = Math.max(0, item.start - margin - end);
					end = item.end - margin;
					const row = rows[item.index];
					if (row === undefined) return null;
					return (
						<div key={item.key}>
							<div style={{ height: gap }} />
							<div
								className="transcript-viewport__row"
								data-transcript-row={rowKey(row)}
								data-index={item.index}
								data-last={item.index === rows.length - 1 ? "true" : "false"}
								ref={virtualizer.measureElement}
							>
								{renderRow(row, item.index)}
							</div>
						</div>
					);
				})}
				<div style={{ height: Math.max(0, totalSize - end) }} />
			</div>
		</TranscriptDisclosureContext.Provider>
	);
}
