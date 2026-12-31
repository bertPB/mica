import { useSyncExternalStore } from "react";

/*
 * The phone layout: the sidebar is a drawer, a pane fills the window, and a menu opens
 * as a sheet from the bottom edge, where the thumb is. The stylesheets switch at the
 * same width.
 */
const PHONE_QUERY = "(max-width: 760px)";

function query(): MediaQueryList | null {
	return typeof window !== "undefined" && typeof window.matchMedia === "function"
		? window.matchMedia(PHONE_QUERY)
		: null;
}

function subscribe(onChange: () => void): () => void {
	const list = query();
	list?.addEventListener("change", onChange);
	return () => list?.removeEventListener("change", onChange);
}

export function usePhone(): boolean {
	return useSyncExternalStore(
		subscribe,
		() => query()?.matches === true,
		() => false,
	);
}
