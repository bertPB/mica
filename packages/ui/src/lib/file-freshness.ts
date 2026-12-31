/**
 * Noticing that a file changed while it was being read.
 *
 * Polling rather than watching, and on OpenChamber's numbers — proven, and it needs no
 * filesystem watcher on the server.
 *
 * **Unconditional, not gated on the agent working.** The idle window is exactly when
 * the *user* is the one writing a file in their own editor, so gating on session
 * activity would blind the panel at the moment it matters most. Whether anyone is
 * looking is the right gate, and that is what `document.hidden` answers.
 */
import type { FileStat } from "@mica/protocol";

/** The open file. OpenChamber's interval. */
export const FILE_POLL_MS = 2_000;

/** Unfolded directories. Slower, because a tree changes less often than a file. */
export const DIRECTORY_POLL_MS = 8_000;

/**
 * Whether these two readings describe different contents.
 *
 * Size **or** mtime, checked independently. A write inside the same clock tick leaves
 * mtime alone while the contents differ, which on a coarse filesystem clock is an
 * ordinary rewrite rather than a rare race.
 *
 * No previous reading is not a change: opening a file for the first time is not the
 * file changing, and reporting it as one would flash "updated" on every open.
 */
export function hasChanged(previous: FileStat | undefined, latest: FileStat): boolean {
	if (!previous || previous.path !== latest.path) return false;
	return previous.modifiedAt !== latest.modifiedAt || previous.size !== latest.size;
}
