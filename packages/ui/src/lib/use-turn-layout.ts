/** The turns in rows, and which of them the reader folded where they stand. */
import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RowTarget } from "../components/TranscriptViewport.tsx";
import { motionTiming } from "./motion.ts";
import { useStable } from "./stable.ts";
import {
	type FoldedTurns,
	layoutTurns,
	NO_FOLDS,
	revealTurn,
	type TurnGeometry,
} from "./turn-layout.ts";
import type { Turn } from "./turns.ts";
import type { TranscriptPosition } from "./use-transcript-position.ts";

export function useTurnLayout({
	readerKey,
	turns,
	pending,
	activity,
	geometry,
	target: requestedTarget,
	position,
	paint,
}: {
	/** The session whose reader is on screen, or null while there is none. */
	readerKey: string | null;
	turns: readonly Turn[];
	pending: boolean;
	activity: boolean;
	geometry: TurnGeometry;
	/** The row a search or a link leads to. Its turn opens. */
	target: RowTarget | undefined;
	position: TranscriptPosition;
	paint: RefObject<(flush: boolean) => void>;
}) {
	const target = useStable(requestedTarget);
	const [state, setState] = useState({
		readerKey,
		folded: NO_FOLDS,
		target: undefined as RowTarget | undefined,
	});
	let { folded } = state;
	if (state.readerKey !== readerKey || state.target !== target) {
		if (state.readerKey !== readerKey) folded = NO_FOLDS;
		folded = revealTurn(turns, folded, target?.key);
		// Before the turn opens, or its new height would be followed to the end.
		if (target) position.setPinned(false);
		setState({ readerKey, folded, target });
	}

	const layout = useMemo(
		() => layoutTurns({ turns, folded, pending, activity, geometry }),
		[turns, folded, pending, activity, geometry],
	);

	// After the rows' own effect, which has scrolled to the target by now.
	useLayoutEffect(() => {
		if (!target) return;
		position.led();
		position.followAgain();
		paint.current(false);
	}, [target, position, paint]);

	/** Where every row was before the reader folded or opened a turn. */
	const tops = useRef<ReadonlyMap<string, number> | null>(null);
	const rows = useCallback(
		() =>
			Array.from(
				position.groupRef.current?.querySelectorAll<HTMLElement>(
					"[data-transcript-row], [data-moves]",
				) ?? [],
				(element) => ({
					element,
					key: element.dataset.transcriptRow ?? element.dataset.moves ?? "",
					top: element.getBoundingClientRect().top,
				}),
			),
		[position],
	);

	/** Changed rows stand in their place and nothing is painted yet. */
	const settle = useCallback((): void => {
		const from = tops.current;
		tops.current = null;
		if (from) {
			position.followAgain();
			const timing = motionTiming("move");
			for (const { element, key, top } of rows()) {
				const was = from.get(key);
				if (was === undefined) element.animate({ opacity: [0, 1] }, timing);
				else if (Math.abs(was - top) > 0.5)
					element.animate({ transform: [`translateY(${was - top}px)`, "none"] }, timing);
			}
		}
		paint.current(false);
	}, [position, rows, paint]);

	const change = useCallback(
		(next: (folded: FoldedTurns) => FoldedTurns): void => {
			position.hold();
			tops.current = new Map(rows().map(({ key, top }) => [key, top]));
			setState((current) => ({ ...current, folded: next(current.folded) }));
		},
		[position, rows],
	);
	const latest = useRef({ turns, layout });
	latest.current = { turns, layout };
	const openTurn = useCallback(
		(turn: Turn): void => {
			// A strip in the stack stands for an open turn too, and then no row changes.
			const { rows } = latest.current.layout;
			if (!rows.some((row) => row.kind === "fold" && row.turn.key === turn.key)) return;
			change((folded) => new Set([...folded].filter((key) => key !== turn.key)));
		},
		[change],
	);
	const foldTurn = useCallback(
		(promptId: string): void => {
			const turn = latest.current.turns.find((candidate) => candidate.prompt?.id === promptId);
			if (turn) change((folded) => new Set(folded).add(turn.key));
		},
		[change],
	);

	return { layout, settle, openTurn, foldTurn };
}
