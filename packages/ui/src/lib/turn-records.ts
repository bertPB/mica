/**
 * Which recorded turn a run in the transcript belongs to.
 *
 * The server mints a turn id and the transcript knows nothing about it, so the two
 * are joined by time. A turn record spans from the moment its prompt was sent to the
 * moment the agent settled, and a session runs one turn at a time, so a message
 * timestamp falls inside at most one of them.
 *
 * Joining by time rather than by id because the alternative is carrying the turn id
 * through the event stream and into the timeline, which is a great deal of plumbing
 * for a control you have to hover to see.
 */
import type { TurnUsageRecord } from "@mica/protocol";

/**
 * The turn a user message started, if any.
 *
 * A prompt is written a few milliseconds before the turn it starts, so asking which
 * span contains it finds nothing. The turn is the next one to begin instead.
 *
 * `before` is the following user message, and it bounds the search. Without it a
 * message whose own turn never finished would claim the record belonging to the
 * message after it, and reverting would undo the wrong turn.
 *
 * A `before` that is not after the prompt is ignored, because it cannot be the next
 * prompt. That shape came up for real: while a transcript was left holding messages
 * from a branch that had been walked away from, the message after one on screen had
 * an earlier time than the message itself. The window closed before it opened, no
 * record could match, and the control disappeared with nothing to explain it.
 *
 * The earliest match wins, rather than the first one in the array. Records arrive
 * newest first, and more than one can sit inside the bound once a branch or a revert
 * has left an abandoned turn behind, so taking whichever came first would undo a turn
 * nobody pointed at.
 */
export function turnRecordStartedBy(
	records: readonly TurnUsageRecord[],
	timestamp: number,
	before?: number,
): TurnUsageRecord | undefined {
	const bound = before !== undefined && before > timestamp ? before : undefined;
	let earliest: TurnUsageRecord | undefined;
	for (const record of records) {
		if (record.startedAt < timestamp) continue;
		if (bound !== undefined && record.startedAt >= bound) continue;
		if (earliest === undefined || record.startedAt < earliest.startedAt) earliest = record;
	}
	return earliest;
}

/** Whether this turn recorded where it began, which is what a revert needs. */
export function canRevert(record: TurnUsageRecord | undefined): boolean {
	return record?.checkpoint !== undefined;
}
