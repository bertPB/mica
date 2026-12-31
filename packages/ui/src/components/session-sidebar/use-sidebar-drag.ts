import type { SessionSummary } from "@mica/protocol";
import { type PointerEvent, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { carry } from "../../lib/carry.ts";
import { usePhone } from "../../lib/phone.ts";

/** A group is entered and left this far outside its rows, so the gaps between belong to one. */
const REACH_PX = 6;
/** The pointer can leave the list sideways by this much and still be over it. */
const ASIDE_PX = 40;

export type Carried =
	| {
			kind: "session";
			id: string;
			/** The groups that take it, with the one it came from. */
			takers: ReadonlySet<string>;
			/** The group it would move to if it were let go now. */
			target: string | null;
			/** The pointer still chooses where it goes. */
			aimed: boolean;
			/** Its row is out of sight: the pointer has it, or it is on its way down. */
			held: boolean;
	  }
	| {
			kind: "group";
			key: string;
			/** The order the groups would get. */
			order: readonly string[];
			/** Every group is folded to its header while one of them is carried. */
			folded: boolean;
			held: boolean;
	  };

export type SessionPlaces = {
	/** The group the session is in, and the ones it can move to. */
	from: string;
	takers: ReadonlySet<string>;
};

/**
 * What is being dragged in the sidebar, and where it would land.
 *
 * The list shows a session in the group under the pointer before it is let go, so the gap it
 * comes down in is its real place and the drop changes nothing on screen.
 */
export function useSidebarDrag({
	list,
	groups,
	placesOf,
	onMoveSession,
	onOrderGroups,
}: {
	list: RefObject<HTMLElement | null>;
	/** The groups that can change places, in one element. */
	groups: RefObject<HTMLElement | null>;
	placesOf: (session: SessionSummary) => SessionPlaces;
	onMoveSession: (session: SessionSummary, target: string) => Promise<void>;
	onOrderGroups: (order: readonly string[], moved: string) => void;
}) {
	const [carried, setCarried] = useState<Carried | null>(null);
	/** The header to keep where it is while everything around it folds or opens. */
	const anchored = useRef<{ key: string; top: number; folds: boolean } | null>(null);
	/** Where the list was scrolled to, for a drag that comes to nothing. */
	const scrolledTo = useRef<number | null>(null);
	const phone = usePhone();

	/*
	 * A browser settles as a finger comes down whether a script may stop it from scrolling, so
	 * the one that `carry` adds to a held row is only heard with one already here.
	 */
	useEffect(() => {
		const element = list.current;
		if (phone || !element) return;
		const ask = (): void => {};
		element.addEventListener("touchmove", ask, { passive: false });
		return () => element.removeEventListener("touchmove", ask);
	}, [list, phone]);

	const groupOf = (key: string, root = list.current): HTMLElement | undefined =>
		[...(root?.querySelectorAll<HTMLElement>("[data-group]") ?? [])].find(
			({ dataset }) => dataset.group === key,
		);
	const headerOf = (key: string): Element | undefined =>
		groupOf(key)?.querySelector("[data-moves]") ?? undefined;

	const liftSession = (event: PointerEvent<HTMLElement>, session: SessionSummary): void => {
		const scroller = list.current;
		if (!scroller) return;
		const { id } = session;
		const { from, takers } = placesOf(session);
		let target: string | null = null;
		let done: Promise<unknown> = Promise.resolve();
		const show = (aimed: boolean): void =>
			flushSync(() => setCarried({ kind: "session", id, takers, target, aimed, held: true }));
		const aim = (next: string | null): void => {
			if (next === target) return;
			target = next;
			show(true);
		};
		carry(event.nativeEvent, event.currentTarget, scroller, {
			lifted: () => show(true),
			moved: ({ x, y }) => {
				const view = scroller.getBoundingClientRect();
				if (x < view.left - ASIDE_PX || x > view.right + ASIDE_PX) return aim(null);
				// Beyond an end of the list it scrolls, and what comes in there is under the pointer.
				const at = Math.min(view.bottom - 1, Math.max(view.top, y));
				const over = [...scroller.querySelectorAll<HTMLElement>("[data-group]")].find((group) => {
					const { top, bottom } = group.getBoundingClientRect();
					return at >= top - REACH_PX && at < bottom + REACH_PX;
				})?.dataset.group;
				aim(over !== undefined && over !== from && takers.has(over) ? over : null);
			},
			released: (dropped) => {
				const to = dropped ? target : null;
				target = to;
				if (to !== null) done = onMoveSession(session, to);
				show(false);
				const slot = [...scroller.querySelectorAll<HTMLElement>("[data-moves]")].find(
					({ dataset }) => dataset.moves === `session:${id}`,
				);
				if (to === null || slot?.closest<HTMLElement>("[data-group]")?.dataset.group === to)
					return slot?.firstElementChild ? { on: slot.firstElementChild } : null;
				const header = headerOf(to);
				return header ? { on: header, into: true } : null;
			},
			landed: () => {
				const mine = (now: Carried | null) => now?.kind === "session" && now.id === id;
				setCarried((now) => (now && mine(now) ? { ...now, held: false } : now));
				// Until then the list only knows where it landed from here.
				void done.finally(() => setCarried((now) => (mine(now) && !now?.held ? null : now)));
			},
		});
	};

	const liftGroup = (
		event: PointerEvent<HTMLElement>,
		key: string,
		order: readonly string[],
	): void => {
		const scroller = list.current;
		const header = event.currentTarget;
		if (!scroller) return;
		let current = order;
		const { scrollTop } = scroller;
		const fold = (folded: boolean): void => {
			anchored.current = { key, top: header.getBoundingClientRect().top, folds: folded };
			flushSync(() => setCarried({ kind: "group", key, order: current, folded, held: true }));
		};
		carry(event.nativeEvent, header, scroller, {
			lifted: () => fold(true),
			moved: ({ y }) => {
				const others = order.filter((other) => other !== key);
				const above = others.filter((other) => {
					const box = groupOf(other, groups.current)?.getBoundingClientRect();
					return box && box.top + box.height / 2 < y;
				}).length;
				const next = others.toSpliced(above, 0, key);
				if (next.every((other, index) => other === current[index])) return;
				current = next;
				setCarried({ kind: "group", key, order: next, folded: true, held: true });
			},
			released: (dropped) => {
				if (!dropped) current = order;
				if (current === order) scrolledTo.current = scrollTop;
				else onOrderGroups(current, key);
				fold(false);
				return { on: header };
			},
			landed: () => setCarried((now) => (now?.kind === "group" && now.key === key ? null : now)),
		});
	};

	/** Folding takes the rows above a header away. The list moves down so it stays in place. */
	const onPlaced = useCallback((): void => {
		const anchor = anchored.current;
		const element = groups.current;
		if (!anchor || !element || !list.current) return;
		anchored.current = null;
		element.style.paddingTop = "";
		if (scrolledTo.current !== null) {
			list.current.scrollTop = scrolledTo.current;
			scrolledTo.current = null;
			return;
		}
		const group = [...element.querySelectorAll<HTMLElement>("[data-group]")].find(
			({ dataset }) => dataset.group === anchor.key,
		);
		const off = (): number =>
			anchor.top - (group?.firstElementChild?.getBoundingClientRect().top ?? anchor.top);
		list.current.scrollTop -= off();
		if (anchor.folds && off() > 0) element.style.paddingTop = `${off()}px`;
	}, [list, groups]);

	return { carried, liftSession, liftGroup, onPlaced };
}
