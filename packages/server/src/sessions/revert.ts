/**
 * Putting a turn back.
 *
 * A turn records the working directory as it stood before it ran. Reverting restores
 * that, and rewinds the conversation to the prompt that started it, because a
 * transcript that still claims work which no longer exists would have the next turn
 * reasoning from something false.
 *
 * There is no undo. The point of reverting is that the work goes, and branching is the
 * verb for keeping it: the turn stays in the file, and once a later prompt gives it a
 * sibling the switcher reaches it again. For a tracked file, git already holds any
 * version somebody wants back.
 *
 * What it will not do is guess. A file changed after the turn finished is work the
 * agent did not do, so it is marked and left for a person to decide about.
 */
import type { RevertFile, RevertPreview, RevertResult, TurnUsageRecord } from "@mica/protocol";
import { changesSince, restoreWorktree } from "./worktree-snapshot.ts";

/** What the revert needs from the session, kept narrow so a test needs no host. */
export type RevertTarget = {
	cwd: string;
	/**
	 * Rewind the conversation to an entry. Absent when the session is not attached.
	 *
	 * `cancelled` is a refusal, usually because a turn is still running. It was typed
	 * as `unknown` before, which let a rewind that never happened be reported as one
	 * that did, after the files had already been put back.
	 */
	branch?: (entryId: string) => Promise<{ cancelled: boolean; text: string }>;
};

function unavailable(turnId: string, reason: string): RevertPreview {
	return { turnId, available: false, reason, files: [], rewindsConversation: false };
}

/**
 * What reverting this turn would change.
 *
 * Two comparisons, because they answer different questions. Against the capture from
 * before the turn: what would be put back. Against the capture from when the turn
 * finished: what has changed since, which is nobody's work but yours.
 */
export async function previewRevert(
	record: TurnUsageRecord,
	target: RevertTarget,
): Promise<RevertPreview> {
	const checkpoint = record.checkpoint;
	if (checkpoint === undefined) {
		return unavailable(
			record.turnId,
			"This turn has no checkpoint. Either it ran before checkpoints existed, or its directory is not a git repository.",
		);
	}

	const files = await changesSince(target.cwd, checkpoint.before);
	const changedSince =
		checkpoint.after === undefined
			? new Set<string>()
			: new Set((await changesSince(target.cwd, checkpoint.after)).map((change) => change.path));

	const listed: RevertFile[] = files.map((change) => ({
		path: change.path,
		status: change.status,
		changedSince: changedSince.has(change.path),
	}));

	return {
		turnId: record.turnId,
		available: true,
		files: listed,
		rewindsConversation: checkpoint.anchor !== undefined && target.branch !== undefined,
	};
}

/**
 * Put the files back, then the conversation.
 *
 * Files first, because that is the half that can fail on a permission or a missing
 * directory. A conversation rewound over files that never moved would be the worse
 * way round to fail.
 */
export async function revertTurn(
	record: TurnUsageRecord,
	target: RevertTarget,
	options: { paths?: readonly string[]; filesOnly?: boolean } = {},
): Promise<RevertResult | { error: string }> {
	const checkpoint = record.checkpoint;
	if (checkpoint === undefined) {
		return { error: "This turn has no checkpoint, so there is nothing to put back." };
	}

	let reverted: RevertFile[];
	try {
		const changes = await restoreWorktree(target.cwd, checkpoint.before, options.paths);
		reverted = changes.map((change) => ({
			path: change.path,
			status: change.status,
			changedSince: false,
		}));
	} catch (error) {
		return { error: `Could not restore the files: ${String(error)}` };
	}

	let conversationRewound = false;
	let promptText: string | undefined;
	if (options.filesOnly !== true && checkpoint.anchor !== undefined && target.branch) {
		try {
			/*
			 * Navigating to the prompt lands on the entry before it, so the whole turn
			 * goes and the question comes back as the text to edit.
			 */
			const moved = await target.branch(checkpoint.anchor);
			conversationRewound = !moved.cancelled;
			if (moved.text.length > 0) promptText = moved.text;
		} catch {
			/*
			 * The files are already back. Saying so and reporting the conversation was not
			 * rewound is more use than an error that hides what did happen.
			 */
			conversationRewound = false;
		}
	}

	return {
		reverted,
		conversationRewound,
		...(promptText === undefined ? {} : { promptText }),
	};
}
