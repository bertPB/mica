/**
 * Run both freshness loops for as long as the panel is open.
 *
 * Separate from `file-freshness.ts` so the rule stays a pure function the store can
 * import without the two modules importing each other.
 *
 * Suspended while the tab is hidden, and everything unfolded is refreshed on the way
 * back — so a tab left open overnight costs nothing and is correct the moment it is
 * looked at again.
 */
import { useEffect } from "react";
import { DIRECTORY_POLL_MS, FILE_POLL_MS } from "./file-freshness.ts";
import { useFilesStore } from "./files-store.ts";

export function pollWhileVisible(refresh: () => void, everyMs: number): () => void {
	const tick = (): void => {
		if (!document.hidden) refresh();
	};
	const timer = setInterval(tick, everyMs);
	document.addEventListener("visibilitychange", tick);
	return () => {
		clearInterval(timer);
		document.removeEventListener("visibilitychange", tick);
	};
}

export function useFileFreshness(): void {
	const panelOpen = useFilesStore((state) => state.panelOpen);
	const checkOpenFile = useFilesStore((state) => state.checkOpenFile);
	const refreshExpanded = useFilesStore((state) => state.refreshExpanded);

	useEffect(() => {
		if (!panelOpen) return;

		const stopFile = pollWhileVisible(() => void checkOpenFile(), FILE_POLL_MS);
		const stopDirectories = pollWhileVisible(() => void refreshExpanded(), DIRECTORY_POLL_MS);
		return () => {
			stopFile();
			stopDirectories();
		};
	}, [panelOpen, checkOpenFile, refreshExpanded]);
}
