import { useEffect, useReducer, useRef } from "react";

type CloseWatcher = { onclose: (() => void) | null; destroy(): void };

declare global {
	interface Window {
		CloseWatcher?: new () => CloseWatcher;
	}
}

/** A finger is the primary pointer: a phone or a tablet. Read once, at load. */
export const touchPrimary =
	typeof window !== "undefined" && window.matchMedia?.("(hover: none)").matches === true;

/*
 * Android's back gesture closes the newest close watcher before it touches history, so
 * a layer that holds one is closed by back, newest first, while the session route stays
 * where it is. A watcher is made only where back is the gesture that needs one.
 *
 * Escape closes watchers too, but every layer already answers Escape itself, and some
 * answer it in ways a watcher cannot, like a helper record that pops one level of a
 * stack and stays open. Many of those handlers stop the key's propagation, so it cannot
 * be cancelled on its way out. Instead a capture listener, added before any component
 * mounts, marks the press, and a close that arrives during it is left to the layer: the
 * browser runs it after the keydown has been dispatched and before the next task.
 */
let escaping = false;

if (touchPrimary && window.CloseWatcher) {
	window.addEventListener(
		"keydown",
		(event) => {
			if (event.key !== "Escape") return;
			escaping = true;
			setTimeout(() => {
				escaping = false;
			}, 0);
		},
		true,
	);
}

export function useBackClose(open: boolean, close: () => void): void {
	const closeRef = useRef(close);
	closeRef.current = close;
	// A watcher serves one close. A layer that a close leaves open, a helper record that
	// popped one level, needs a fresh one for the next back.
	const [armed, rearm] = useReducer((count: number) => count + 1, 0);
	useEffect(() => {
		void armed;
		const Watcher = window.CloseWatcher;
		if (!open || !touchPrimary || !Watcher) return;
		const watcher = new Watcher();
		watcher.onclose = () => {
			if (!escaping) closeRef.current();
			rearm();
		};
		return () => watcher.destroy();
	}, [open, armed]);
}
