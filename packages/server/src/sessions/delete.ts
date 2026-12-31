/**
 * Removing a session from disk, and refusing to remove anything else.
 *
 * This is the only place in mica that deletes a user's files, so the guard here
 * is the whole safety surface: everything below runs `rm -rf` on what it is handed.
 * It is deliberately separate from `store.ts`, which is documented as read-only and
 * should stay that way.
 *
 * The rule is that **no path ever comes from a client**. A caller passes a session
 * id; the summary — and therefore the paths — is resolved from the store's configured
 * session roots. The containment check below is then a second line rather than the
 * first, guarding against a summary that is somehow wrong rather than against a
 * hostile request, which cannot reach this far.
 *
 * `sessionsRoot` below may be one root or the complete configured root allowlist. The
 * host only writes to its primary root, but an explicit delete is allowed to remove a
 * listed session from any root the store was configured to read.
 */

import { rm } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { MicaError, type SessionSummary } from "@mica/protocol";
import { sessionScratchDir } from "../subagents/transcript.ts";
import { recordDeletedSession } from "../usage/deleted-sessions.ts";

/** What a delete would remove, in the order it removes them. */
export type SessionRemains = {
	/** The transcript itself. */
	transcript: string;
	/**
	 * Everything omp keeps beside the transcript, named after it without the
	 * extension: subagent transcripts, the `local://` artifact sandbox, and the
	 * overflow logs for long bash and read output.
	 */
	companions: string;
};

/** Whether `candidate` is strictly inside `root`. */
function within(root: string, candidate: string): boolean {
	const base = resolve(root);
	const target = resolve(candidate);
	return target !== base && target.startsWith(base + sep);
}

type SessionRoots = string | readonly string[];

function rootsOf(sessionsRoot: SessionRoots): readonly string[] {
	return typeof sessionsRoot === "string" ? [sessionsRoot] : sessionsRoot;
}

/**
 * The two paths a session occupies, checked against the configured session roots.
 *
 * Both must sit **strictly inside the same root** — equal to a root is refused too,
 * since deleting the root itself would take every session on the machine with it.
 *
 * A summary whose path does not end in `.jsonl` is refused rather than guessed at,
 * because the companions directory is derived by stripping that extension: strip
 * nothing and the "companions" path is the transcript, and deleting it recursively
 * is a different and much worse operation than the one intended.
 */
export function remainsOf(
	sessionsRoot: SessionRoots,
	summary: Pick<SessionSummary, "path">,
): SessionRemains {
	if (!summary.path.endsWith(".jsonl")) {
		throw new MicaError("invalid_state", `session file is not a transcript: ${summary.path}`);
	}

	const transcript = resolve(summary.path);
	const companions = transcript.slice(0, -".jsonl".length);

	if (!rootsOf(sessionsRoot).some((root) => within(root, transcript) && within(root, companions))) {
		throw new MicaError(
			"invalid_state",
			`session file is outside the sessions root: ${summary.path}`,
		);
	}

	return { transcript, companions };
}

/**
 * Delete a session's transcript and its companions directory.
 *
 * The companions directory usually does not exist — most sessions never delegate to
 * a helper or write an artifact — so a missing one is not a failure.
 *
 * Order matters. The transcript goes **first**, because that is what every listing
 * reads: if the second removal fails the session has already stopped appearing, and
 * what is left behind is unreferenced files rather than a session that still shows
 * in the sidebar but can no longer be opened.
 *
 * `rm` does not follow symlinks — a linked companions directory has its link removed
 * and its target left alone — so a session directory cannot be used to reach outside
 * the configured session roots.
 */
export async function deleteSessionFiles(
	sessionsRoot: SessionRoots,
	summary: Pick<SessionSummary, "path"> & Partial<Pick<SessionSummary, "title">>,
	usagePath?: string,
): Promise<void> {
	const remains = remainsOf(sessionsRoot, summary);
	if (usagePath) await recordDeletedSession(usagePath, remains.transcript, summary.title);

	try {
		await rm(remains.transcript, { force: true });
	} catch (error) {
		throw new MicaError("internal", `could not delete the session file: ${String(error)}`, {
			cause: error,
		});
	}

	try {
		await rm(remains.companions, { recursive: true, force: true });
	} catch (error) {
		throw new MicaError(
			"internal",
			`the session was deleted, but its artifacts and helper transcripts could not be: ${String(error)}`,
			{ cause: error },
		);
	}
}

/**
 * Delete the transcripts of the helpers a conversation started.
 *
 * A helper writes a session file of its own, and nothing has ever removed one. They
 * are kept out of the sidebar, so they are invisible rather than gone.
 *
 * A helper outside the configured roots is left alone and counted. Refusing the whole
 * delete over one file nobody can remove would leave the conversation in place,
 * which is worse than saying how many were kept.
 */
export async function deleteHelperTranscripts(
	sessionsRoot: SessionRoots,
	paths: readonly string[],
	usagePath?: string,
): Promise<{ deleted: number; kept: number }> {
	let deleted = 0;
	let kept = 0;
	for (const path of paths) {
		let remains: SessionRemains;
		try {
			remains = remainsOf(sessionsRoot, { path });
		} catch {
			kept += 1;
			continue;
		}
		if (usagePath) await recordDeletedSession(usagePath, remains.transcript);
		try {
			await rm(remains.transcript, { force: true });
			await rm(remains.companions, { recursive: true, force: true });
			deleted += 1;
		} catch {
			// One helper's file, not the conversation. The delete carries on.
			kept += 1;
		}
	}
	return { deleted, kept };
}

/**
 * Delete the scratch directory the subagents extension keeps for one conversation.
 *
 * It holds a helper's own transcript, which is what the transcript panel reads. The
 * path is built from the conversation's own working directory and id and never from
 * anything a client sent, and a missing directory is the ordinary case.
 */
export async function deleteTaskDirectory(directory: string): Promise<void> {
	await rm(directory, { recursive: true, force: true });
}

/**
 * Everything one conversation leaves on disk.
 *
 * Written as one function because the parts have to happen in an order and a caller
 * that composes them itself is a caller that can get the order wrong. The helpers are
 * found before this runs, by the path in their own headers, which the transcript
 * removal below invalidates.
 *
 * The conversation goes first, and nothing after it may throw. Once the transcript is
 * gone the caller has to be able to tell every client the conversation went, and files
 * that could not be removed are loose files rather than a reason to leave a dead row
 * in the sidebar. So the two later steps are counted and reported instead.
 *
 * The scratch path is built here rather than passed in. It is built from a header
 * read off disk, so building it can refuse, and a conversation whose id is too odd
 * to name a directory must still be deletable.
 */
export async function deleteConversation(options: {
	sessionsRoot: SessionRoots;
	summary: Pick<SessionSummary, "path" | "cwd" | "id"> & Partial<Pick<SessionSummary, "title">>;
	/** Transcripts of the helpers it started, from `SessionStore.helperTranscriptsOf`. */
	helpers: readonly string[];
	usagePath?: string;
}): Promise<{ helpersDeleted: number; helpersKept: number; scratchKept: boolean }> {
	const scratchDir = ((): string | undefined => {
		try {
			return sessionScratchDir(options.summary.cwd, options.summary.id);
		} catch {
			return undefined;
		}
	})();

	if (options.usagePath) {
		for (const path of options.helpers) {
			let remains: SessionRemains;
			try {
				remains = remainsOf(options.sessionsRoot, { path });
			} catch {
				continue;
			}
			await recordDeletedSession(options.usagePath, remains.transcript);
		}
	}
	await deleteSessionFiles(options.sessionsRoot, options.summary, options.usagePath);
	const removed = await deleteHelperTranscripts(options.sessionsRoot, options.helpers);
	let scratchKept = scratchDir === undefined;
	if (scratchDir !== undefined) {
		try {
			await deleteTaskDirectory(scratchDir);
		} catch {
			scratchKept = true;
		}
	}
	return { helpersDeleted: removed.deleted, helpersKept: removed.kept, scratchKept };
}
