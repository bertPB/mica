import type { WorkspaceBranch, WorkspaceListing } from "@mica/protocol";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { formatRelativeShort, pathBelongsToRoot } from "../lib/sessions.ts";
import { useStore } from "../store.ts";
import { AheadGlyph, BehindGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Modal } from "./ui/Modal.tsx";

type RepoListing = Extract<WorkspaceListing, { status: "repo" }>;

const STALE_MS = 14 * 24 * 60 * 60 * 1000;

const PICKS: readonly [label: string, picks: (branch: WorkspaceBranch) => boolean][] = [
	["All", () => true],
	["None", () => false],
	["Merged", (branch) => branch.merged],
	["Stale", (branch) => branch.lastCommitAt > 0 && branch.lastCommitAt < Date.now() - STALE_MS],
	["No sessions", (branch) => branch.sessionCount === 0],
];

/** "2 worktrees, 3 local branches and 1 remote branch", leaving out what there is none of. */
function listCounts(...counts: [count: number, one: string, many: string][]): string {
	return new Intl.ListFormat("en").format(
		counts.filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`),
	);
}

export function WorktreeManagerDialog({
	cwd,
	onClose,
	onChanged,
}: {
	cwd: string;
	onClose: () => void;
	onChanged?: () => Promise<unknown>;
}) {
	const listWorkspace = useStore((state) => state.listWorkspace);
	const deleteWorktree = useStore((state) => state.deleteWorktree);
	const deleteBranch = useStore((state) => state.deleteBranch);
	const sessions = useStore((state) => state.sessions);
	const activity = useStore((state) => state.activity);
	const [listing, setListing] = useState<RepoListing | null>(null);
	const [selected, setSelected] = useState(new Set<string>());
	const [local, setLocal] = useState(true);
	const [remote, setRemote] = useState(false);
	const [force, setForce] = useState(false);
	const [ask, confirmDialog] = useConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [failures, setFailures] = useState<Record<string, string>>({});
	const refresh = useCallback(async () => {
		const result = await listWorkspace(cwd);
		if (result.status !== "repo") throw new Error("This directory is not a git repository.");
		setListing(result);
	}, [cwd, listWorkspace]);
	useEffect(() => {
		void refresh().catch((cause: unknown) =>
			setError(cause instanceof Error ? cause.message : String(cause)),
		);
	}, [refresh]);
	const entries = [
		...(listing?.worktrees ?? []).map((worktree) => ({
			worktree,
			branch: listing?.branches.find((branch) => branch.worktreePath === worktree.path) ?? {
				name: worktree.path,
				isDefault: false,
				isCurrent: worktree.isCurrent,
				dirty: worktree.dirty,
				dirtyCount: worktree.dirtyCount,
				sessionCount: worktree.sessionCount,
				merged: false,
				lastCommitAt: 0,
			},
		})),
		...(listing?.branches ?? [])
			.filter((branch) => !branch.worktreePath)
			.map((branch) => ({ branch, worktree: undefined })),
	];
	const rows = entries.map(({ branch, worktree }) => {
		const running = worktree
			? sessions.filter(
					(session) =>
						activity[session.id] &&
						pathBelongsToRoot(session.cwd, worktree.path) &&
						!listing?.worktrees.some(
							(nested) =>
								nested.path !== worktree.path &&
								pathBelongsToRoot(nested.path, worktree.path) &&
								pathBelongsToRoot(session.cwd, nested.path),
						),
				).length
			: 0;
		const reason = worktree?.isPrimary
			? "The primary worktree cannot be deleted"
			: branch.isDefault
				? "The default branch cannot be deleted"
				: branch.isCurrent
					? "The current branch cannot be deleted"
					: running > 0
						? "A running session uses this worktree"
						: undefined;
		return { branch, worktree, running, reason };
	});
	const chosen = rows.filter((row) => selected.has(row.branch.name) && !row.reason);
	const select = (predicate: (branch: WorkspaceBranch) => boolean) => {
		setSelected(
			new Set(
				rows.filter((row) => !row.reason && predicate(row.branch)).map((row) => row.branch.name),
			),
		);
	};
	const execute = async () => {
		const worktrees = chosen.filter((row) => row.worktree).length;
		const branches = chosen.filter((row) => !row.worktree || (local && row.worktree.branch)).length;
		const remotes = remote
			? chosen.filter((row) => !row.worktree || row.worktree.branch).length
			: 0;
		const agreed = await ask({
			title: `Delete ${listCounts([worktrees, "worktree", "worktrees"], [branches, "local branch", "local branches"], [remotes, "remote branch", "remote branches"])}?`,
			detail: [
				worktrees ? "Their sessions stay readable but cannot be resumed." : "",
				force ? "Uncommitted changes and unmerged commits are lost." : "",
			]
				.filter(Boolean)
				.join(" "),
			action: "Delete",
		});
		if (!agreed) return;
		setBusy(true);
		setError(null);
		setFailures({});
		for (const row of chosen) {
			let result: string;
			try {
				const outcome = row.worktree
					? await deleteWorktree(
							cwd,
							row.worktree.path,
							Boolean(row.worktree.branch) && local,
							Boolean(row.worktree.branch) && remote,
							force,
							force,
						)
					: await deleteBranch(cwd, row.branch.name, force, remote);
				if (outcome.status === "deleted") continue;
				result = "Not merged";
			} catch (cause) {
				result = cause instanceof Error ? cause.message : String(cause);
			}
			setFailures((previous) => ({ ...previous, [row.branch.name]: result }));
		}
		setSelected(new Set());
		try {
			await refresh();
			await onChanged?.();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		}
		setBusy(false);
	};
	return createPortal(
		<Modal
			width="record"
			open
			onClose={onClose}
			dismissible={!busy}
			className="dialog"
			role="dialog"
			aria-modal="true"
			aria-label="Manage worktrees"
		>
			<header className="dialog__head">
				<h2 className="dialog__title">Manage worktrees</h2>
				<span className="dialog__context">{listing?.repoRoot ?? cwd}</span>
			</header>
			<div className="worktree-manager__filters">
				{PICKS.map(([label, predicate]) => (
					<button
						key={label}
						type="button"
						className="text-btn"
						disabled={busy}
						onClick={() => select(predicate)}
					>
						{label}
					</button>
				))}
			</div>
			<div className="worktree-manager__body">
				{error ? <p className="dialog__error">{error}</p> : null}
				{!listing && !error ? <LoadingLine /> : null}
				{rows.length > 0 ? (
					<table className="worktree-manager__table">
						<thead>
							<tr>
								<th colSpan={2}>Branch</th>
								<th>Changes</th>
								<th>Sessions</th>
								<th>Upstream</th>
								<th>Last commit</th>
							</tr>
						</thead>
						<tbody>
							{rows.map(({ branch, worktree, running, reason }) => (
								<tr key={branch.name}>
									<td title={reason}>
										<Checkbox
											label=""
											aria-label={branch.name}
											checked={selected.has(branch.name)}
											disabled={Boolean(reason) || busy}
											onChange={(event) => {
												const checked = event.currentTarget.checked;
												setSelected((previous) => {
													const next = new Set(previous);
													if (checked) next.add(branch.name);
													else next.delete(branch.name);
													return next;
												});
											}}
										/>
									</td>
									<td>
										<p className="worktree-manager__branch">
											<code>{worktree && !worktree.branch ? "Detached HEAD" : branch.name}</code>
											{branch.isDefault ? <span>Default</span> : null}
											{branch.isCurrent ? <span>Current</span> : null}
											{branch.merged ? <span>Merged</span> : null}
										</p>
										{worktree ? (
											<p className="worktree-manager__path" title={worktree.path}>
												{worktree.path}
											</p>
										) : null}
										{failures[branch.name] ? (
											<p className="dialog__error">{failures[branch.name]}</p>
										) : null}
									</td>
									<td>{branch.dirtyCount || null}</td>
									<td>{running ? `${running} running` : branch.sessionCount || null}</td>
									<td>
										{worktree?.ahead ? (
											<span className="worktree-manager__drift" title="Ahead">
												<AheadGlyph /> {worktree.ahead}
											</span>
										) : null}
										{worktree?.behind ? (
											<span className="worktree-manager__drift" title="Behind">
												<BehindGlyph /> {worktree.behind}
											</span>
										) : null}
									</td>
									<td>{branch.lastCommitAt ? formatRelativeShort(branch.lastCommitAt) : null}</td>
								</tr>
							))}
						</tbody>
					</table>
				) : listing ? (
					<p className="picker__empty">No local branches</p>
				) : null}
			</div>
			<footer className="dialog__foot">
				<fieldset className="dialog__option" disabled={busy}>
					<Checkbox
						label="Delete the worktrees’ local branches"
						checked={local}
						onChange={(event) => setLocal(event.currentTarget.checked)}
					/>
					<Checkbox
						label="Delete the remote branches"
						checked={remote}
						onChange={(event) => setRemote(event.currentTarget.checked)}
					/>
					<Checkbox
						label="Discard uncommitted changes and unmerged commits"
						checked={force}
						onChange={(event) => setForce(event.currentTarget.checked)}
					/>
				</fieldset>
				<Button variant="dismiss" disabled={busy} onClick={onClose}>
					Close
				</Button>
				<Button
					variant="destroy"
					disabled={busy || chosen.length === 0}
					onClick={() => void execute()}
				>
					{busy ? "Deleting…" : chosen.length ? `Delete ${chosen.length}` : "Delete"}
				</Button>
			</footer>
			{confirmDialog}
		</Modal>,
		document.body,
	);
}
