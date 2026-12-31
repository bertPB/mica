/**
 * Which slice of a conversation a `session.messages` reply carries.
 *
 * The server pages history by whole user turns, and until this existed the host
 * answered with every message and left the trimming to the server. A long
 * conversation is tens of megabytes as one frame — over the 64 MiB cap for the
 * largest ones, which closes the connection for every session on the host, and
 * seconds of encoding for the rest. The host now picks the same window the server
 * would, so the frame holds only what will be shown.
 */
import { startsTurn } from "@mica/protocol";

export type TurnWindowMessage = {
	role: string;
	steering?: boolean;
	synthetic?: boolean;
};

export type TurnWindow = {
	/** First index carried, inclusive. */
	start: number;
	/** One past the last index carried. */
	end: number;
	/** Whether any message lies before `start`. */
	hasOlder: boolean;
};

/**
 * The newest `limit` user turns that end before `before`.
 *
 * Mirrors `pageByTurns` in the server: with more turns than asked for, the window
 * opens at the oldest turn that fits; with that many or fewer it opens at the
 * beginning; with no turn at all it is the last `limit` messages. No `limit` means
 * everything.
 */
export function turnWindow(
	messages: readonly TurnWindowMessage[],
	before: number | undefined,
	limit: number | undefined,
): TurnWindow {
	const end = Math.min(messages.length, Math.max(0, before ?? messages.length));
	if (limit === undefined) return { start: 0, end, hasOlder: false };

	let turns = 0;
	let oldestCounted = -1;
	let start = 0;
	for (let index = end - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message || !startsTurn(message)) continue;
		turns += 1;
		if (turns > limit) {
			start = oldestCounted;
			break;
		}
		oldestCounted = index;
	}
	if (turns === 0) start = Math.max(0, end - Math.max(0, limit));
	return { start, end, hasOlder: start > 0 };
}
