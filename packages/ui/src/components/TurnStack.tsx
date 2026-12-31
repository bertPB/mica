import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import {
	type CSSProperties,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import { useBackClose } from "../lib/back-close.ts";
import { motionTransition } from "../lib/motion.ts";
import type { TurnGeometry, TurnStart } from "../lib/turn-layout.ts";
import {
	chosenTop,
	GAP,
	restHeight,
	stackEnd,
	stackedTurns,
	stripAt,
	TurnFolding,
} from "../lib/turn-stack.ts";
import type { Turn } from "../lib/turns.ts";
import type { TranscriptPosition } from "../lib/use-transcript-position.ts";
import type { TranscriptViewportHandle } from "./TranscriptViewport.tsx";
import { FoldStrip, OlderTurns, stripStyle, TurnSummary } from "./TurnRows.tsx";

/** From the top of the page down to the first strip, and to the conversation before it is scrolled. */
const TOP = 8;

function part(value: number): number {
	return Math.min(1, Math.max(0, value));
}

/**
 * The turns that went off the top of the page, as strips stacked at the top of it.
 *
 * It is drawn over the conversation from the scroll position, so scrolling back lets a turn
 * out of the stack and scrolling on takes it in again. The card under it is the real one, seen
 * through a frame that gives it its corners back. Places are written to the elements; React
 * only hears which strips there are.
 */
export function TurnStack({
	starts,
	geometry,
	hasOlder,
	loadingOlder,
	chat,
	position,
	viewport,
	paint,
	onLoadOlder,
	onOpen,
}: {
	starts: readonly TurnStart[];
	geometry: TurnGeometry;
	hasOlder: boolean;
	loadingOlder: boolean;
	/** The agent's text lies on the sheet, not on a card. */
	chat: boolean;
	position: TranscriptPosition;
	viewport: RefObject<TranscriptViewportHandle | null>;
	/** Set to what draws the stack for where the conversation stands. */
	paint: RefObject<(flush: boolean) => void>;
	onLoadOlder: () => void;
	/** A strip was chosen, and the page is on its way to its turn. */
	onOpen: (turn: Turn) => void;
}) {
	/** How many turns have a strip, also one that is on its way in or out. */
	const [shown, setShown] = useState(0);
	const [listed, setListed] = useState(false);
	/** How many turns belong in the stack where the conversation stands. */
	const target = useRef((): number => 0);
	const [folding] = useState(
		() =>
			new TurnFolding(
				() => target.current(),
				() => paint.current(true),
				() => latest.current.geometry.strips,
			),
	);
	useEffect(() => () => folding.stop(), [folding]);
	const strips = useRef(new Map<number, HTMLElement>());
	const earlier = useRef<HTMLButtonElement>(null);
	const ground = useRef<HTMLDivElement>(null);
	const veil = useRef<HTMLDivElement>(null);
	const list = useRef<HTMLDivElement>(null);

	/** The way to older turns is the first thing in the stack when the server has any. */
	const older = hasOlder ? 1 : 0;
	const count = starts.length + older;
	const latest = useRef({ starts, older, geometry });
	latest.current = { starts, older, geometry };
	const { step, strips: most, turn: gap } = geometry;

	/** Where a row starts in the conversation, with the room above it, or where the last one ends. */
	const rowTop = (row = Number.POSITIVE_INFINITY): number =>
		latest.current.older * (gap + step) + (viewport.current?.startOf(row) ?? 0);
	const topOf = (index: number): number => {
		const start = latest.current.starts[index - latest.current.older];
		return start ? rowTop(start.row) + start.gap : gap;
	};
	const endOf = (index: number): number =>
		index < latest.current.older
			? gap + step
			: rowTop(latest.current.starts[index + 1 - latest.current.older]?.row);
	const isStrip = (index: number): boolean =>
		index < older || starts[index - older]?.folded === true;
	const cardsOf = (index: number) => (chat ? [] : (starts[index - older]?.cards ?? []));
	target.current = () =>
		stackedTurns({
			count,
			endOf: (index) => endOf(index) + position.glide.place,
			isStrip,
			geometry,
		});

	/** Older turns can arrive, which changes the number of every other one. */
	const numberOf = (turn: Turn): number => {
		const { starts, older } = latest.current;
		const at = starts.findIndex(
			({ turn: { key, prompt } }) =>
				// It gets the prompt it lacked if it was cut off, and one that runs another last item.
				key === turn.key || (prompt && prompt.id === turn.prompt?.id),
		);
		return at < 0 ? -1 : at + older;
	};
	/** The first turn below the stack, and the number it had. */
	const below = useRef<{ turn: Turn; index: number; starts: readonly TurnStart[] } | null>(null);
	const renumber = (): void => {
		const known = below.current;
		if (!known || known.starts === starts) return;
		const now = numberOf(known.turn);
		if (now >= 0 && now !== known.index) folding.renumber(now - known.index);
	};

	const place = (stacked: number, shift: number): void => {
		const end = stackEnd(stacked, geometry);
		const put = (
			element: HTMLElement | null,
			{ y, depth, opacity, formed }: ReturnType<typeof stripAt>,
			leaving = false,
		) => {
			if (!element) return;
			const { style } = element;
			style.transform = `translateY(${TOP + y}px)`;
			style.opacity = String(opacity);
			style.visibility = opacity > 0 ? "" : "hidden";
			style.pointerEvents = leaving ? "none" : "";
			style.height =
				formed < 1 ? `${restHeight(geometry) + (step - restHeight(geometry)) * formed}px` : "";
			// Words come last and go first, so they never stand among the ones under them.
			const look = part(formed * 2 - 1);
			for (const [name, value] of Object.entries({
				...stripStyle(depth),
				"--formed": String(look),
				"--words": String(look * part(opacity * 2 - 1)),
			}))
				style.setProperty(name, value);
		};
		for (const [index, element] of strips.current) {
			const at = stripAt(folding.at, index, geometry);
			const [card] = cardsOf(index);
			const strip = isStrip(index);
			// A fling leaves turns so far behind that a strip on its way there would cross the others.
			const near = index <= stacked && (strip || card !== undefined);
			const top = strip ? topOf(index) : card ? rowTop(card.row) + card.gap : 0;
			const from = Math.max(stackEnd(index, geometry), near ? top + shift : 0);
			const leaving = index >= stacked;
			// The bit of card it is made of is under the ground by now, so it stands in for that. On
			// the way back the card is there already, and its first line has to come through.
			const whole = near && (strip || !leaving);
			put(
				element,
				{
					y: from + (at.y - from) * at.formed,
					depth: strip ? Math.max(1, at.depth) : at.depth,
					opacity: whole ? at.opacity : Math.min(at.opacity, part(at.formed * 2)),
					formed: strip ? 1 : at.formed,
				},
				leaving,
			);
		}
		put(earlier.current, {
			y: 0,
			depth: most,
			opacity: part((folding.at - most) * 2),
			formed: 1,
		});

		// A turn in the stack is out of sight with its shadow, and so is one that is a strip until
		// its own strip is there.
		const hides = folding.at > stacked && isStrip(stacked) ? stacked : stacked - 1;
		const bottom = Math.max(end, hides < 0 ? 0 : endOf(hides) + shift + GAP);
		const card = cardsOf(stacked).find(
			({ row, gap, end: after }) => rowTop(row) + gap + shift < end && rowTop(after) + shift > end,
		);
		if (ground.current) {
			ground.current.style.height = `${TOP + bottom}px`;
			ground.current.toggleAttribute("data-card", card !== undefined);
		}
		if (veil.current) {
			const { style } = veil.current;
			veil.current.toggleAttribute("data-card", card !== undefined);
			style.top = `${TOP + bottom}px`;
			style.maxHeight = card ? `${rowTop(card.end) + shift - end}px` : "";
			style.opacity = card
				? String(part((end - shift - rowTop(card.row) - card.gap) / restHeight(geometry)))
				: "";
		}
	};

	const draw = (flush: boolean): void => {
		if (!position.scrollRef.current) return;
		renumber();
		const { place: shift } = position.glide;
		const stacked = target.current();
		const index = Math.max(older, Math.min(stacked, count - 1));
		const turn = starts[index - older]?.turn;
		below.current = turn ? { turn, index, starts } : null;
		if (position.opening.current) folding.jump(stacked);
		else if (folding.at !== stacked) folding.go();
		const next = Math.ceil(folding.at);
		if (next === shown) place(stacked, shift);
		// Drawn by the effect below, in the same frame.
		else if (flush) flushSync(() => setShown(next));
		else setShown(next);
	};
	paint.current = draw;
	useLayoutEffect(() => draw(false));

	const close = useCallback(() => setListed(false), []);
	useBackClose(listed, close);
	useEffect(() => {
		if (!listed) return;
		const outside = (event: Event): void => {
			if (!list.current?.contains(event.target as Node)) close();
		};
		const escaped = (event: KeyboardEvent): void => {
			if (event.key !== "Escape") return;
			event.stopImmediatePropagation();
			event.preventDefault();
			close();
		};
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("wheel", outside, { capture: true, passive: true });
		document.addEventListener("keydown", escaped, true);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("wheel", outside, true);
			document.removeEventListener("keydown", escaped, true);
		};
	}, [listed, close]);

	const open = (index: number): void => {
		const chosen = starts[index - older]?.turn;
		if (!chosen) {
			onLoadOlder();
			return;
		}
		setListed(false);
		position.to(() => {
			const now = numberOf(chosen);
			return chosenTop(now, latest.current.geometry) - topOf(now);
		});
		onOpen(chosen);
	};
	const content = (index: number) => {
		const start = starts[index - older];
		return start ? <TurnSummary turn={start.turn} /> : <OlderTurns loading={loadingOlder} />;
	};
	const key = (index: number): string => {
		const turn = starts[index - older]?.turn;
		// The turn that runs is named after its last item, which is another one all the time.
		return turn ? (turn.prompt?.id ?? turn.key) : "older";
	};

	/** Turns behind the strip at the top, which stands for all of them. */
	const hidden = shown > most ? shown - most + 1 : 0;
	const drawn: number[] = [];
	for (let index = Math.max(0, shown - most - 1); index < Math.min(shown, count); index += 1)
		drawn.push(index);

	return (
		<div
			className="turn-stack"
			data-chat={chat || undefined}
			style={{ "--fold-step": `${step}px` } as CSSProperties}
		>
			<div ref={veil} className="turn-stack__veil" />
			<div ref={ground} className="turn-stack__ground" />
			{hidden > 0 ? (
				<FoldStrip ref={earlier} onClick={() => setListed(true)}>
					<span className="fold-row__label">
						{hasOlder ? "Earlier turns" : `${hidden} earlier turns`}
					</span>
				</FoldStrip>
			) : null}
			{drawn.map((index) => (
				<FoldStrip
					key={key(index)}
					ref={(element) => {
						if (!element) return;
						strips.current.set(index, element);
						return () => {
							strips.current.delete(index);
						};
					}}
					disabled={index < older && loadingOlder}
					onClick={() => open(index)}
				>
					{content(index)}
				</FoldStrip>
			))}
			<AnimatePresence>
				{listed ? (
					<m.div
						ref={list}
						className="turn-stack__list"
						style={
							{ "--view": `${position.scrollRef.current?.clientHeight ?? 0}px` } as CSSProperties
						}
						initial={{ height: TOP + most * step }}
						animate={{ height: "auto" }}
						exit={{ opacity: 0, transition: motionTransition("leave") }}
						transition={motionTransition("move")}
					>
						<div className="turn-stack__listed">
							{Array.from({ length: Math.min(shown, count) }, (_, index) => (
								<FoldStrip
									key={key(index)}
									disabled={index < older && loadingOlder}
									onClick={() => open(index)}
								>
									{content(index)}
								</FoldStrip>
							))}
						</div>
					</m.div>
				) : null}
			</AnimatePresence>
		</div>
	);
}
