import type {
	CheckoutWorktree,
	GitChanges,
	SessionSummary,
	WorktreeDeletionOutcome,
} from "@mica/protocol";
import { useEffect, useState } from "react";
import { ExternalGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { Modal } from "./ui/Modal.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

export type DeleteWorktreeDialogProps = {
	worktree: CheckoutWorktree;
	sessions: SessionSummary[];
	runningSessionIds: ReadonlySet<string>;
	onFetchChanges: (cwd: string) => Promise<GitChanges>;
	onDelete: (
		deleteLocalBranch: boolean,
		deleteUpstreamBranch: boolean,
		forceDeleteLocalBranch: boolean,
		forceDeleteWorktree: boolean,
	) => Promise<WorktreeDeletionOutcome>;
	onSelectSession: (sessionId: string) => void;
	onNewSessionHere: (cwd: string) => void;
	onClose: () => void;
};

type RefusedOutcome = Extract<WorktreeDeletionOutcome, { status: "not_merged" }>;

/**
 * Keep branch choices that are not visible out of the delete action.
 *
 * The upstream choice is hidden while the dirty force control is armed.
 */
export function worktreeDeleteArguments(input: {
	blocked: boolean;
	refused: RefusedOutcome | null;
	deleteLocalBranch: boolean;
	deleteUpstreamBranch: boolean;
	forceDeleteLocalBranch: boolean;
	forceDeleteWorktree: boolean;
}): {
	deleteLocalBranch: boolean;
	deleteUpstreamBranch: boolean;
	forceDeleteLocalBranch: boolean;
	forceDeleteWorktree: boolean;
} {
	const hideUpstreamBranch = input.blocked && input.forceDeleteWorktree;
	return {
		deleteLocalBranch: input.deleteLocalBranch,
		deleteUpstreamBranch: hideUpstreamBranch ? false : input.deleteUpstreamBranch,
		forceDeleteLocalBranch: input.forceDeleteLocalBranch,
		forceDeleteWorktree: input.forceDeleteWorktree,
	};
}

export function upstreamMatchesLocalBranch(
	branch: string | undefined,
	upstream: string | undefined,
): boolean {
	if (!branch || !upstream) return false;
	const separator = upstream.indexOf("/");
	return separator > 0 && upstream.slice(separator + 1) === branch;
}

function mostRecentSession(sessions: readonly SessionSummary[]): SessionSummary | undefined {
	return sessions.reduce<SessionSummary | undefined>(
		(mostRecent, session) =>
			!mostRecent || session.modifiedAt > mostRecent.modifiedAt ? session : mostRecent,
		undefined,
	);
}

/** Confirm removal of a linked checkout and any selected branches. */
export function DeleteWorktreeDialog({
	worktree,
	sessions,
	runningSessionIds,
	onFetchChanges,
	onDelete,
	onSelectSession,
	onNewSessionHere,
	onClose,
}: DeleteWorktreeDialogProps) {
	const [repo, setRepo] = useState<Extract<GitChanges, { status: "repo" }>>();
	const [checkError, setCheckError] = useState<string | null>(null);
	const checking = repo === undefined && checkError === null;
	const upstream = repo?.upstream;
	const canDeleteUpstream = upstreamMatchesLocalBranch(worktree.branch, upstream);
	// A file with staged and unstaged changes has two rows.
	const changedPaths = [...new Set(repo?.changes.map((change) => change.path))];
	const changeCount = `${changedPaths.length}${repo?.truncated ? "+" : ""}`;
	const hasDirtyChanges = changedPaths.length > 0;
	const liveSessions = sessions.filter((session) => runningSessionIds.has(session.id));
	const hasLiveSessions = liveSessions.length > 0;
	const savedSessionCount = sessions.length - liveSessions.length;
	const canForceDeleteWorktree = hasDirtyChanges && !hasLiveSessions;
	const blocked = hasDirtyChanges || hasLiveSessions;
	const [deleteLocalBranch, setDeleteLocalBranch] = useState(Boolean(worktree.branch));
	const [deleteUpstreamBranch, setDeleteUpstreamBranch] = useState(false);
	const [forceDeleteLocalBranch, setForceDeleteLocalBranch] = useState(false);
	const [forceDeleteWorktree, setForceDeleteWorktree] = useState(false);
	const [deleting, setDeleting] = useState(false);
	const [refused, setRefused] = useState<RefusedOutcome | null>(null);
	const [failure, setFailure] = useState<string | null>(null);

	useEffect(() => {
		let active = true;
		setRepo(undefined);
		setCheckError(null);
		void onFetchChanges(worktree.path)
			.then((next) => {
				if (next.status !== "repo") throw new Error(`${next.cwd} is not a git repository`);
				if (active) setRepo(next);
			})
			.catch((cause: unknown) => {
				// The server checks again and refuses a checkout with changes, so Delete stays available.
				if (active) setCheckError(cause instanceof Error ? cause.message : String(cause));
			});
		return () => {
			active = false;
		};
	}, [onFetchChanges, worktree.path]);

	const handleClose = (): void => {
		if (!deleting) onClose();
	};

	const handleDelete = (): void => {
		if (
			deleting ||
			checking ||
			(blocked && (!forceDeleteWorktree || !canForceDeleteWorktree)) ||
			worktree.isPrimary ||
			(refused !== null && !forceDeleteLocalBranch)
		) {
			return;
		}

		setDeleting(true);
		setFailure(null);
		const deleteArguments = worktreeDeleteArguments({
			blocked,
			refused,
			deleteLocalBranch,
			deleteUpstreamBranch,
			forceDeleteLocalBranch: refused !== null && forceDeleteLocalBranch,
			forceDeleteWorktree,
		});
		void onDelete(
			deleteArguments.deleteLocalBranch,
			deleteArguments.deleteUpstreamBranch,
			deleteArguments.forceDeleteLocalBranch,
			deleteArguments.forceDeleteWorktree,
		)
			.then((outcome) => {
				if (outcome.status === "deleted") {
					onClose();
					return;
				}
				setRefused(outcome);
				setForceDeleteLocalBranch(false);
				setDeleting(false);
			})
			.catch((cause: unknown) => {
				setFailure(cause instanceof Error ? cause.message : String(cause));
				setDeleting(false);
			});
	};

	const reviewChanges = (): void => {
		const session = mostRecentSession(sessions);
		if (session) onSelectSession(session.id);
		else onNewSessionHere(worktree.path);
		onClose();
	};

	const resetBranchSelection = (): void => {
		setRefused(null);
		setForceDeleteLocalBranch(false);
		setFailure(null);
	};

	const branch = worktree.branch ?? worktree.name ?? "detached";
	const deleteDisabled =
		deleting ||
		(blocked && (!forceDeleteWorktree || !canForceDeleteWorktree)) ||
		worktree.isPrimary ||
		(refused !== null && !forceDeleteLocalBranch);

	return (
		<Modal
			width="delete"
			onClose={handleClose}
			dismissible={!deleting}
			role="dialog"
			aria-modal="true"
			aria-label="Delete this worktree"
			open
		>
			<header className="dialog__head">
				<h2 className="dialog__title">Delete worktree?</h2>
			</header>
			<div className="dialog__body">
				<div className="delete-worktree__place">
					<code>{branch}</code>
					<code>{`\u200e${worktree.path}`}</code>
				</div>
				{savedSessionCount > 0 ? (
					<p>
						{savedSessionCount === 1
							? "Its saved session can still be read, but not resumed."
							: `Its ${savedSessionCount} saved sessions can still be read, but not resumed.`}
					</p>
				) : null}
			</div>

			{hasDirtyChanges ? (
				<div className="delete-worktree__well delete-worktree__well--changes">
					<strong>
						{changeCount} change{changedPaths.length === 1 ? "" : "s"}
					</strong>
					<code data-discarded={forceDeleteWorktree}>{changedPaths[0]}</code>
					<Tooltip content="Review changes" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Review changes"
							onClick={reviewChanges}
							disabled={deleting}
						>
							<ExternalGlyph />
						</button>
					</Tooltip>
				</div>
			) : null}
			{liveSessions.map((session) => (
				<div className="delete-worktree__well" key={session.id}>
					<span className="status-dot status-dot--ambient" aria-hidden="true" />
					<span>{session.title?.trim() || session.id}</span>
					<Tooltip content="Open session" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Open session"
							onClick={() => {
								onSelectSession(session.id);
								onClose();
							}}
						>
							<ExternalGlyph />
						</button>
					</Tooltip>
				</div>
			))}

			{!blocked || canForceDeleteWorktree ? (
				<fieldset className="delete-worktree__choices" disabled={deleting}>
					{worktree.branch ? (
						<Checkbox
							size="dialog"
							label="Local branch"
							checked={deleteLocalBranch}
							onChange={(event) => {
								setDeleteLocalBranch(event.currentTarget.checked);
								resetBranchSelection();
							}}
						/>
					) : null}
					{refused ? (
						<Checkbox
							size="dialog"
							className="delete-worktree__loss"
							label="Lose its unmerged commits"
							checked={forceDeleteLocalBranch}
							onChange={(event) => setForceDeleteLocalBranch(event.currentTarget.checked)}
						/>
					) : null}
					{!blocked && canDeleteUpstream ? (
						<Checkbox
							size="dialog"
							label="Upstream branch"
							value={upstream}
							checked={deleteUpstreamBranch}
							onChange={(event) => {
								setDeleteUpstreamBranch(event.currentTarget.checked);
								resetBranchSelection();
							}}
						/>
					) : null}
					{canForceDeleteWorktree ? (
						<Checkbox
							size="dialog"
							className="delete-worktree__loss"
							label="Discard uncommitted changes"
							checked={forceDeleteWorktree}
							onChange={(event) => {
								setForceDeleteWorktree(event.currentTarget.checked);
								setFailure(null);
							}}
						/>
					) : null}
				</fieldset>
			) : null}
			{refused ? <pre className="delete-worktree__git">{refused.gitStderr}</pre> : null}
			{(failure ?? checkError) ? (
				<pre className="delete-worktree__git">{failure ?? checkError}</pre>
			) : null}

			<footer className="dialog__foot">
				<Button size="sm" variant="dismiss" onClick={handleClose} disabled={deleting}>
					Cancel
				</Button>
				<Button
					size="sm"
					variant="destroy"
					onClick={handleDelete}
					disabled={deleteDisabled}
					autoFocus
				>
					{/* Not disabled while checking: a disabled button would lose the focus it opens with. */}
					{deleting ? "Deleting…" : checking ? "Checking…" : "Delete"}
				</Button>
			</footer>
		</Modal>
	);
}
