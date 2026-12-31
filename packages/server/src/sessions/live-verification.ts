/**
 * Whether a live session's page can be trusted without reading the file.
 *
 * A host that was just attached can answer a page before it is on the right
 * session, or from a pager older than the file, so the first page it serves is
 * compared against the transcript on disk. That compare costs a parse of the whole
 * transcript, and it used to run on every page of every live session: 6,372 times
 * against 12 in one log, because the two sides mapped messages differently and
 * never agreed. They agree now, and a compare that passed is remembered here with
 * the file as it was. While the file is unchanged, the host is on the same branch,
 * and it reports the same count, nothing the compare could find has had a chance
 * to happen, so the disk read is skipped. Any write to the file — a turn, a
 * branch, an import — invalidates it, and the next page is compared once more.
 */
export type VerifiedPage = {
	size: number;
	mtimeMs: number;
	leafId: string | null | undefined;
	totalMessages: number;
};

export type FileShape = { size: number; mtimeMs: number };

export function stillVerified(
	verified: VerifiedPage | undefined,
	file: FileShape | undefined,
	live: { totalMessages: number; messages: readonly unknown[] },
	leafId: string | null | undefined,
): boolean {
	if (verified === undefined || file === undefined) return false;
	if (live.messages.length === 0) return false;
	return (
		verified.size === file.size &&
		verified.mtimeMs === file.mtimeMs &&
		verified.leafId === leafId &&
		verified.totalMessages === live.totalMessages
	);
}

export function verifiedFrom(
	file: FileShape,
	live: { totalMessages: number },
	leafId: string | null | undefined,
): VerifiedPage {
	return { size: file.size, mtimeMs: file.mtimeMs, leafId, totalMessages: live.totalMessages };
}
