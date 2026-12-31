import type { GitChange, GitChanges } from "@mica/protocol";
import type * as React from "react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import {
	type GitEntry,
	type GitSelection,
	type GitSide,
	type GitSyncOperation,
	useGitStore,
} from "../lib/git-store.ts";
import { DiffView } from "./DiffView.tsx";
import {
	AheadGlyph,
	BehindGlyph,
	BranchGlyph,
	CommitGlyph,
	DiscardGlyph,
	EditGlyph,
	PublishGlyph,
	RefreshGlyph,
	StagedEmptyGlyph,
	StagedGlyph,
	StageGlyph,
	UnpublishedGlyph,
	UnstageGlyph,
} from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { PaneEmpty } from "./ui/PaneEmpty.tsx";
import { PaneHeader } from "./ui/PaneHeader.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

type Props = {
	/** The shared Transcript / Files / Git controls rendered in the pane strip. */
	/** Set while the shell slides the pane in or out. */
	motion?: "entering" | "leaving";
	onClose?: () => void;
};

const LIST_HEIGHT_STORAGE_KEY = "mica.git-pane.list-height";
const DEFAULT_LIST_HEIGHT = 436;
const MIN_LIST_HEIGHT = 180;
const MAX_LIST_HEIGHT = 720;
const MIN_DIFF_HEIGHT = 160;
const RESIZE_HANDLE_HEIGHT = 8;

function splitPath(path: string): { parent: string; name: string } {
	const slash = path.lastIndexOf("/");
	return slash < 0
		? { parent: "", name: path }
		: { parent: path.slice(0, slash), name: path.slice(slash + 1) };
}

function readListHeight(): number {
	try {
		const stored = localStorage.getItem(LIST_HEIGHT_STORAGE_KEY);
		const value = stored === null ? DEFAULT_LIST_HEIGHT : Number(stored);
		return Number.isFinite(value)
			? Math.min(MAX_LIST_HEIGHT, Math.max(MIN_LIST_HEIGHT, Math.round(value)))
			: DEFAULT_LIST_HEIGHT;
	} catch {
		return DEFAULT_LIST_HEIGHT;
	}
}

function clampListHeight(value: number): number {
	return Math.min(MAX_LIST_HEIGHT, Math.max(MIN_LIST_HEIGHT, Math.round(value)));
}

/*
 * A mark only where the counts cannot say it: a modified file is what the counts already
 * describe, and an untracked one sits under its own group head.
 */
function kindMark(change: GitChange): string | null {
	switch (change.kind) {
		case "added":
			return "A";
		case "deleted":
			return "D";
		case "renamed":
			return "R";
		case "copied":
			return "C";
		case "type_changed":
			return "T";
		case "conflicted":
			return "!";
		default:
			return null;
	}
}

type RepoChanges = Extract<GitChanges, { status: "repo" }>;

function branchName(changes: RepoChanges): string {
	return changes.head === "detached" ? "detached HEAD" : (changes.branch ?? "branch");
}

function selectionMatches(left: GitSelection | null, right: GitSelection | null): boolean {
	return left?.path === right?.path && left?.side === right?.side;
}

function uniquePaths(changes: GitChange[], side?: GitSide): string[] {
	return [
		...new Set(
			changes
				.filter((change) => side === undefined || change.side === side)
				.map((change) => change.path),
		),
	];
}

function RowAction({
	label,
	path,
	busy,
	onClick,
	children,
}: {
	label: string;
	path: string;
	busy: boolean;
	onClick: () => void;
	children: React.ReactNode;
}) {
	return (
		<Tooltip content={label} delay={200}>
			<button
				type="button"
				className="icon-btn icon-btn--row"
				aria-label={`${label} ${path}`}
				disabled={busy}
				onClick={onClick}
			>
				{children}
			</button>
		</Tooltip>
	);
}

function FileRow({
	change,
	selected,
	busy,
	onSelect,
	onStage,
	onUnstage,
	onDiscard,
}: {
	change: GitChange;
	selected: boolean;
	busy: boolean;
	onSelect: () => void;
	onStage: () => void;
	onUnstage: () => void;
	onDiscard: () => void;
}) {
	const path = splitPath(change.path);
	const mark = kindMark(change);
	return (
		<div className="pane-row git-panel__row" data-selected={selected || undefined}>
			<button
				type="button"
				className="git-panel__row-main"
				onClick={onSelect}
				aria-current={selected ? "page" : undefined}
			>
				<span className="git-panel__row-name">{path.name}</span>
				{path.parent ? <span className="git-panel__row-folder">{path.parent}</span> : null}
				{change.oldPath ? (
					<span className="git-panel__row-folder">from {change.oldPath}</span>
				) : null}
				{mark ? (
					<span className={`git-panel__row-kind git-panel__row-kind--${change.kind}`}>{mark}</span>
				) : null}
				<span className="git-panel__row-count git-panel__row-count--add">
					{!change.countsUnknown && change.insertions > 0 ? `+${change.insertions}` : null}
				</span>
				<span className="git-panel__row-count git-panel__row-count--delete">
					{!change.countsUnknown && change.deletions > 0 ? `−${change.deletions}` : null}
				</span>
			</button>
			<span className="git-panel__row-actions">
				{change.side === "unstaged" ? (
					<>
						{change.kind !== "conflicted" ? (
							<RowAction label="Discard" path={change.path} busy={busy} onClick={onDiscard}>
								<DiscardGlyph />
							</RowAction>
						) : null}
						<RowAction label="Stage" path={change.path} busy={busy} onClick={onStage}>
							<StageGlyph />
						</RowAction>
					</>
				) : (
					<RowAction label="Unstage" path={change.path} busy={busy} onClick={onUnstage}>
						<UnstageGlyph />
					</RowAction>
				)}
			</span>
		</div>
	);
}

function Group({
	name,
	changes,
	actionLabel,
	busy,
	selected,
	onAction,
	onSelect,
	onStage,
	onUnstage,
	onDiscard,
}: {
	name: string;
	changes: GitChange[];
	actionLabel: string;
	busy: boolean;
	selected: GitSelection | null;
	onAction: () => void;
	onSelect: (change: GitChange) => void;
	onStage: (path: string) => void;
	onUnstage: (path: string) => void;
	onDiscard: (path: string) => void;
}) {
	if (changes.length === 0) return null;
	return (
		<section className="git-panel__group" aria-label={`${name} files`}>
			<header className="pane-group">
				<span>{name}</span>
				<span>{changes.length}</span>
				<Tooltip content={actionLabel} delay={200}>
					<button
						type="button"
						className="icon-btn icon-btn--row"
						aria-label={actionLabel}
						onClick={onAction}
						disabled={busy}
					>
						{name === "Staged" ? <UnstageGlyph /> : <StageGlyph />}
					</button>
				</Tooltip>
			</header>
			<div>
				{changes.map((change) => (
					<FileRow
						key={`${change.side}:${change.path}`}
						change={change}
						selected={selectionMatches(selected, { path: change.path, side: change.side })}
						busy={busy}
						onSelect={() => onSelect(change)}
						onStage={() => onStage(change.path)}
						onUnstage={() => onUnstage(change.path)}
						onDiscard={() => onDiscard(change.path)}
					/>
				))}
			</div>
		</section>
	);
}

type GitFooterProps = {
	changes: RepoChanges;
	message: string;
	busy: boolean;
	writeError: string | null;
	operationInFlight: GitSyncOperation | null;
	lastPushRejected: boolean;
	stagedCount: number;
	unstagedCount: number;
	canCommit: boolean;
	onMessage: (message: string) => void;
	onCommit: () => void;
	onFetch: () => void;
	onPull: () => void;
	onPush: () => void;
	onPublish: () => void;
};

/** A status glyph with its count beside it. The count is sans: a quantity, not a token. */
function GitCount({
	glyph,
	count,
	tone,
	label,
}: {
	glyph: React.ReactNode;
	count: number;
	tone?: "muted" | "amber";
	label: string;
}) {
	return (
		<span className={`git-footer__count${tone ? ` git-footer__count--${tone}` : ""}`} title={label}>
			{glyph}
			<span className="git-footer__count-value">{count}</span>
		</span>
	);
}

/** A remote verb as a glyph. Its name arrives on hover, opening upward into the diff. */
function SyncIconButton({
	label,
	spinning,
	disabled,
	onClick,
	children,
}: {
	label: string;
	spinning: boolean;
	disabled: boolean;
	onClick: () => void;
	children: React.ReactNode;
}) {
	return (
		<Tooltip content={label} placement="top" delay={60}>
			<button
				type="button"
				className={`icon-btn${spinning ? " git-footer__spin" : ""}`}
				aria-label={label}
				disabled={disabled}
				onClick={onClick}
			>
				{children}
			</button>
		</Tooltip>
	);
}

/**
 * Two rows under the diff: the sync row says where the branch stands and holds the
 * remote verbs; the commit row holds the message, the staged count and Commit. Neither
 * row moves with the state; only the message grows with its text.
 */
export function GitFooter({
	changes,
	message,
	busy,
	writeError,
	operationInFlight,
	lastPushRejected,
	stagedCount,
	unstagedCount,
	canCommit,
	onMessage,
	onCommit,
	onFetch,
	onPull,
	onPush,
	onPublish,
}: GitFooterProps) {
	const messageRef = useRef<HTMLTextAreaElement>(null);

	// Grow with the text to the cap in git.css, then scroll. Measured again when the width
	// changes too: the pane opens from zero width, where the placeholder wraps to the cap.
	// biome-ignore lint/correctness/useExhaustiveDependencies: re-measure the field whenever its text changes.
	useLayoutEffect(() => {
		const element = messageRef.current;
		if (!element) return;
		const fit = () => {
			element.style.height = "auto";
			element.style.height = `${element.scrollHeight}px`;
		};
		fit();
		let width = element.clientWidth;
		const observer = new ResizeObserver(() => {
			if (element.clientWidth === width) return;
			width = element.clientWidth;
			fit();
		});
		observer.observe(element);
		return () => observer.disconnect();
	}, [message]);

	const onBranch = changes.head === "branch" && changes.branch !== undefined;
	const hasUpstream = changes.upstream !== undefined;
	const { ahead, behind } = changes;
	// After a refused push the branch is behind; Pull leads and Push steps back to bare.
	const showPull = hasUpstream;
	const showPush = hasUpstream;
	const pushLabelled = hasUpstream && ahead > 0 && behind === 0 && !lastPushRejected;
	const syncDisabled = busy || !onBranch || changes.operation !== undefined;

	const branch = branchName(changes);

	return (
		<footer className="git-footer">
			{writeError ? <p className="git-footer__error">{writeError}</p> : null}
			<div className="git-footer__sync">
				<span className="git-footer__branch" title={changes.upstream ?? branch}>
					<BranchGlyph />
					<span className="git-footer__branch-name">{branch}</span>
				</span>
				{changes.head === "unborn" ? (
					<span className="git-footer__unborn">No commits yet</span>
				) : null}
				{onBranch && !hasUpstream ? (
					<span className="git-footer__unpublished" title="No upstream">
						<UnpublishedGlyph />
					</span>
				) : null}
				{hasUpstream ? (
					<GitCount
						glyph={<AheadGlyph />}
						count={ahead}
						label={`${ahead} ahead of ${changes.upstream}`}
					/>
				) : null}
				{hasUpstream ? (
					<GitCount
						glyph={<BehindGlyph />}
						count={behind}
						tone="amber"
						label={`${behind} behind ${changes.upstream}`}
					/>
				) : null}
				<span className="git-footer__verbs">
					{onBranch ? (
						<SyncIconButton
							label="Fetch"
							spinning={operationInFlight === "fetch"}
							disabled={syncDisabled}
							onClick={onFetch}
						>
							<RefreshGlyph />
						</SyncIconButton>
					) : null}
					{showPull ? (
						<SyncIconButton
							label="Pull"
							spinning={operationInFlight === "pull"}
							disabled={syncDisabled || (behind === 0 && !lastPushRejected)}
							onClick={onPull}
						>
							<BehindGlyph />
						</SyncIconButton>
					) : null}
					{showPush && !pushLabelled ? (
						<SyncIconButton
							label="Push"
							spinning={operationInFlight === "push"}
							disabled={syncDisabled || ahead === 0}
							onClick={onPush}
						>
							<AheadGlyph />
						</SyncIconButton>
					) : null}
					{pushLabelled ? (
						<Button
							size="sm"
							variant="outline"
							className={operationInFlight === "push" ? "git-footer__spin" : undefined}
							disabled={syncDisabled || ahead === 0}
							onClick={onPush}
						>
							<AheadGlyph />
							Push
						</Button>
					) : null}
					{onBranch && !hasUpstream ? (
						<Button
							size="sm"
							variant="outline"
							className={operationInFlight === "publish" ? "git-footer__spin" : undefined}
							disabled={syncDisabled}
							onClick={onPublish}
						>
							<PublishGlyph />
							Publish
						</Button>
					) : null}
				</span>
			</div>
			<div className="git-footer__commit">
				<div className="field field--area git-footer__field">
					<textarea
						ref={messageRef}
						className="git-footer__message"
						value={message}
						placeholder="Commit message"
						rows={1}
						disabled={busy}
						onChange={(event) => onMessage(event.target.value)}
						onKeyDown={(event) => {
							if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canCommit) {
								event.preventDefault();
								onCommit();
							}
						}}
					/>
				</div>
				<span className="git-footer__counts">
					<GitCount
						glyph={stagedCount > 0 ? <StagedGlyph /> : <StagedEmptyGlyph />}
						count={stagedCount}
						tone={stagedCount > 0 ? undefined : "muted"}
						label={`${stagedCount} staged`}
					/>
					{unstagedCount > 0 ? (
						<GitCount
							glyph={<EditGlyph />}
							count={unstagedCount}
							tone="muted"
							label={`${unstagedCount} not staged`}
						/>
					) : null}
				</span>
				<Button variant="commit" disabled={!canCommit} onClick={onCommit}>
					<CommitGlyph data-glyph="commit" />
					Commit
				</Button>
			</div>
		</footer>
	);
}

export function GitPanel({ motion, onClose }: Props) {
	const cwd = useGitStore((state) => state.cwd);
	const entry =
		useGitStore((state) => (state.cwd ? state.byCwd[state.cwd] : undefined)) ??
		({
			changes: null,
			error: null,
			loading: false,
			selected: null,
			diff: null,
			diffError: null,
			diffLoading: false,
			message: "",
			busy: false,
			writeError: null,
			operationInFlight: null,
			lastPushRejected: false,
		} satisfies GitEntry);
	const refresh = useGitStore((state) => state.refresh);
	const select = useGitStore((state) => state.select);
	const stage = useGitStore((state) => state.stage);
	const unstage = useGitStore((state) => state.unstage);
	const discard = useGitStore((state) => state.discard);
	const commit = useGitStore((state) => state.commit);
	const fetch = useGitStore((state) => state.fetch);
	const pull = useGitStore((state) => state.pull);
	const push = useGitStore((state) => state.push);
	const publish = useGitStore((state) => state.publish);
	const setMessage = useGitStore((state) => state.setMessage);

	const [listHeight, setListHeight] = useState(readListHeight);
	const [resizing, setResizing] = useState(false);
	const [discardTarget, setDiscardTarget] = useState<{
		cwd: string;
		paths: string[];
	} | null>(null);
	const bodyRef = useRef<HTMLDivElement>(null);
	const resizeRef = useRef<{ startY: number; startHeight: number } | null>(null);
	const maxListHeight = useCallback(() => {
		const bodyHeight = bodyRef.current?.getBoundingClientRect().height;
		if (bodyHeight === undefined) return MAX_LIST_HEIGHT;
		return Math.max(
			MIN_LIST_HEIGHT,
			Math.min(MAX_LIST_HEIGHT, Math.floor(bodyHeight - RESIZE_HANDLE_HEIGHT - MIN_DIFF_HEIGHT)),
		);
	}, []);
	const setListHeightClamped = (value: number) =>
		setListHeight(clampListHeight(Math.min(value, maxListHeight())));
	const beginResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		resizeRef.current = { startY: event.clientY, startHeight: listHeight };
		setResizing(true);
	};
	const moveResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
		const resize = resizeRef.current;
		if (!resize) return;
		setListHeightClamped(resize.startHeight + event.clientY - resize.startY);
	};
	const endResize = () => {
		resizeRef.current = null;
		setResizing(false);
	};
	const resizeWithKeyboard = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
		let next: number | undefined;
		switch (event.key) {
			case "ArrowUp":
			case "ArrowLeft":
				next = listHeight - 24;
				break;
			case "ArrowDown":
			case "ArrowRight":
				next = listHeight + 24;
				break;
			case "Home":
				next = MIN_LIST_HEIGHT;
				break;
			case "End":
				next = maxListHeight();
				break;
			default:
				return;
		}
		event.preventDefault();
		setListHeightClamped(next);
	};

	useEffect(() => {
		setListHeight((current) => clampListHeight(Math.min(current, maxListHeight())));
	}, [maxListHeight]);
	useEffect(() => {
		const body = bodyRef.current;
		if (!body) return;
		const observer = new ResizeObserver(() => {
			setListHeight((current) => clampListHeight(Math.min(current, maxListHeight())));
		});
		observer.observe(body);
		return () => observer.disconnect();
	}, [maxListHeight]);
	useEffect(() => {
		if (discardTarget && discardTarget.cwd !== cwd) setDiscardTarget(null);
	}, [cwd, discardTarget]);
	useEffect(() => {
		try {
			localStorage.setItem(LIST_HEIGHT_STORAGE_KEY, String(listHeight));
		} catch {
			// Remembering the split is optional.
		}
	}, [listHeight]);

	const changes = entry.changes?.status === "repo" ? entry.changes.changes : [];
	const staged = changes.filter((change) => change.side === "staged");
	const changed = changes.filter(
		(change) => change.side === "unstaged" && change.kind !== "untracked",
	);
	const untracked = changes.filter(
		(change) => change.side === "unstaged" && change.kind === "untracked",
	);
	const stagedPaths = uniquePaths(changes, "staged");
	const unstagedPaths = uniquePaths(changes, "unstaged");
	const canCommit =
		stagedPaths.length > 0 && entry.message.trim().length > 0 && !entry.busy && cwd !== null;

	// The dialog shows a failure by catching it, and the store records one as writeError.
	const confirmDiscard = async (target: { cwd: string; paths: string[] }) => {
		await discard(target.cwd, target.paths);
		const error = useGitStore.getState().byCwd[target.cwd]?.writeError;
		if (error) throw new Error(error);
	};

	const openDiscard = (paths: string[]) => {
		if (cwd) setDiscardTarget({ cwd, paths });
	};

	const commitFromInput = () => {
		if (cwd && canCommit) void commit(cwd);
	};

	return (
		<>
			<aside
				className="chat-git-panel chat-shell__pane git-panel"
				data-pane-motion={motion}
				aria-label="Git pane"
			>
				<PaneHeader
					title="Changes"
					onClose={onClose}
					actions={
						<Tooltip content="Refresh" delay={200}>
							<button
								type="button"
								className="icon-btn"
								aria-label="Refresh"
								onClick={() => cwd && void refresh(cwd)}
								disabled={!cwd || entry.loading || entry.busy}
							>
								<RefreshGlyph />
							</button>
						</Tooltip>
					}
				/>

				{entry.changes?.status === "repo" && entry.changes.operation ? (
					<p className="git-panel__operation">
						A {entry.changes.operation} is in progress. Finish or abort it in a terminal.
					</p>
				) : null}

				<div ref={bodyRef} className="git-panel__body" data-has-selection={Boolean(entry.selected)}>
					<div
						className="git-panel__list"
						style={entry.selected ? { height: listHeight, flexBasis: listHeight } : undefined}
					>
						{entry.loading && entry.changes === null ? <LoadingLine /> : null}
						{entry.error ? <p className="git-panel__error">{entry.error}</p> : null}
						{entry.changes?.status === "no_repo" ? (
							<PaneEmpty title="Not a Git repository" />
						) : null}
						{entry.changes?.status === "repo" && !entry.error && changes.length === 0 ? (
							<PaneEmpty title="Working tree clean" />
						) : null}
						{entry.changes?.status === "repo" && !entry.error ? (
							<>
								<Group
									name="Staged"
									changes={staged}
									actionLabel="Unstage all"
									busy={entry.busy}
									selected={entry.selected}
									onAction={() => cwd && void unstage(cwd, stagedPaths)}
									onSelect={(change) => cwd && void select(cwd, change.path, change.side)}
									onStage={(path) => cwd && void stage(cwd, [path])}
									onUnstage={(path) => cwd && void unstage(cwd, [path])}
									onDiscard={(path) => openDiscard([path])}
								/>
								<Group
									name="Changed"
									changes={changed}
									actionLabel="Stage all"
									busy={entry.busy}
									selected={entry.selected}
									onAction={() => cwd && void stage(cwd, uniquePaths(changed))}
									onSelect={(change) => cwd && void select(cwd, change.path, change.side)}
									onStage={(path) => cwd && void stage(cwd, [path])}
									onUnstage={(path) => cwd && void unstage(cwd, [path])}
									onDiscard={(path) => openDiscard([path])}
								/>
								<Group
									name="Untracked"
									changes={untracked}
									actionLabel="Stage all"
									busy={entry.busy}
									selected={entry.selected}
									onAction={() => cwd && void stage(cwd, uniquePaths(untracked))}
									onSelect={(change) => cwd && void select(cwd, change.path, change.side)}
									onStage={(path) => cwd && void stage(cwd, [path])}
									onUnstage={(path) => cwd && void unstage(cwd, [path])}
									onDiscard={(path) => openDiscard([path])}
								/>
								{entry.changes.truncated ? (
									<p className="git-panel__note">Showing the first 1,000 changes.</p>
								) : null}
							</>
						) : null}
					</div>
					<button
						type="button"
						className="pane-split"
						data-active={resizing || undefined}
						onKeyDown={resizeWithKeyboard}
						onPointerDown={beginResize}
						onPointerMove={moveResize}
						onPointerUp={endResize}
						onPointerCancel={endResize}
						onLostPointerCapture={endResize}
					/>
					<div className="pane-well git-panel__diff">
						{entry.diffLoading ? <LoadingLine /> : null}
						{entry.diffError ? <p className="git-panel__error">{entry.diffError}</p> : null}
						{entry.diff?.binary ? <p className="git-panel__hint">Binary file</p> : null}
						{entry.diff?.truncatedAtBytes ? (
							<p className="git-panel__note">Diff cut at 1 MB.</p>
						) : null}
						{entry.diff && !entry.diff.binary && entry.diff.diff.length > 0 ? (
							<DiffView diff={entry.diff.diff} fallbackPath={entry.diff.path} headless />
						) : null}
						{entry.diff && !entry.diff.binary && entry.diff.diff.length === 0 ? (
							<p className="git-panel__hint">No textual diff</p>
						) : null}
					</div>
				</div>

				{entry.changes?.status === "repo" ? (
					<GitFooter
						changes={entry.changes}
						message={entry.message}
						busy={entry.busy}
						writeError={entry.writeError}
						operationInFlight={entry.operationInFlight}
						lastPushRejected={entry.lastPushRejected}
						stagedCount={stagedPaths.length}
						unstagedCount={unstagedPaths.length}
						canCommit={canCommit}
						onMessage={(message) => cwd && setMessage(cwd, message)}
						onCommit={commitFromInput}
						onFetch={() => cwd && void fetch(cwd)}
						onPull={() => cwd && void pull(cwd)}
						onPush={() => cwd && void push(cwd)}
						onPublish={() => cwd && void publish(cwd)}
					/>
				) : null}
			</aside>
			{discardTarget ? (
				<ConfirmDialog
					title="Discard changes?"
					label={
						discardTarget.paths.length === 1
							? discardTarget.paths[0]
							: `${discardTarget.paths.length} files`
					}
					action="Discard"
					busyAction="Discarding…"
					onConfirm={() => confirmDiscard(discardTarget)}
					onClose={() =>
						setDiscardTarget((current) => (current === discardTarget ? null : current))
					}
				/>
			) : null}
		</>
	);
}
