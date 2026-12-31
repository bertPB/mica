import type { CheckoutWorktree, Project, ProjectThread, SessionSummary } from "@mica/protocol";
import { clsx } from "clsx";
import type { PointerEventHandler, ReactNode } from "react";
import { usePhone } from "../../lib/phone.ts";
import { projectPlace } from "../../lib/places.ts";
import { projectHome, projectOf } from "../../lib/projects.ts";
import {
	formatRelativeShort,
	type SessionGroup,
	type WorktreeSessionGroup,
} from "../../lib/sessions.ts";
import { BranchGlyph, CaretDownGlyph, SessionFolderGlyph } from "../icons.tsx";
import { PlaceMark } from "../PlaceMark.tsx";
import { ProjectMenu, WorktreeMenu } from "./menus.tsx";
import {
	HighlightedLabel,
	isActive,
	questionText,
	RenameInput,
	type RowContext,
	SessionRows,
	StatusMark,
} from "./SessionRows.tsx";

export function worktreeCollapseKey(projectKey: string, path: string): string {
	return `${projectKey}::${path}`;
}

/** What a group shows while a row is dragged over the list. */
export type DragState = {
	/** The row would go in here, but has no place of its own to show in it. */
	takes?: boolean;
	/** The row cannot go here. */
	refuses?: boolean;
};

const groupClass = ({ takes, refuses }: DragState): string =>
	clsx(
		"chat-sidebar__group",
		takes && "chat-sidebar__group--takes",
		refuses && "chat-sidebar__group--refuses",
	);

/** A run of sessions under a word, such as the ones that wait on the user. */
export function PlainGroup({
	id,
	name,
	action,
	raised = false,
	takes,
	refuses,
	children,
}: DragState & {
	id: string;
	name: string;
	action?: ReactNode;
	/** Lift the rows off the ground on a phone. */
	raised?: boolean;
	children?: ReactNode;
}) {
	return (
		<section
			className={clsx(groupClass({ takes, refuses }), raised && "chat-sidebar__group--raised")}
			data-group={id}
		>
			<div className="chat-sidebar__heading" data-moves={`head:${id}`}>
				<span>{name}</span>
				{action}
			</div>
			{children}
		</section>
	);
}

/** What a header says for the sessions it stands for while they are out of sight. */
function HiddenState({
	rows,
	ids,
	stuck = 0,
	label,
}: {
	rows: RowContext;
	ids: readonly string[];
	/** Threads that wait on the user without a session to show for it. */
	stuck?: number;
	label: string;
}) {
	const asking = ids.filter((id) => rows.isWaiting(id));
	const waiting = stuck + asking.length;
	if (waiting > 0)
		return (
			<span className="chat-sidebar__tag">
				{(stuck === 0 && questionText(rows, asking)) || `${waiting} waiting`}
			</span>
		);
	const results = ids.flatMap((id) => rows.unseenSessionResults[id] ?? []);
	return (
		<StatusMark
			busy={ids.some(rows.isWorking)}
			result={results.includes("failed") ? "failed" : results[0]}
			label={label}
		/>
	);
}

function GroupHeader({
	rows,
	id,
	level = "place",
	name,
	mark,
	query,
	collapsed,
	hidden,
	speaksFor,
	stuck,
	held = false,
	onLift,
	onToggle,
	page,
	actions,
}: {
	rows: RowContext;
	id: string;
	level?: "place" | "project" | "worktree";
	name: string;
	mark: ReactNode;
	query: string;
	collapsed: boolean;
	/** How many sessions are folded away under this header. */
	hidden: number;
	/** The sessions with no row of their own, whose state the header shows. */
	speaksFor: readonly string[];
	stuck?: number;
	/** The whole group is dragged by its header, which is out of sight meanwhile. */
	held?: boolean;
	onLift?: PointerEventHandler<HTMLElement>;
	/** Absent when there is nothing under the header to fold away. */
	onToggle?: () => void;
	/** What the name opens, for a header that has a page of its own. */
	page?: { id: string; selected: boolean; onOpen: () => void };
	actions?: ReactNode;
}) {
	return (
		<div
			className={clsx(
				"chat-sidebar__group-row",
				`chat-sidebar__group-row--${level}`,
				!collapsed && "chat-sidebar__group-row--open",
				page?.selected && "chat-sidebar__group-row--selected",
				onLift && "chat-sidebar__group-row--draggable",
			)}
			data-moves={`head:${id}`}
			data-held={held || undefined}
			onPointerDown={onLift}
		>
			<button
				type="button"
				className="chat-sidebar__group-name"
				title={name}
				{...(page
					? { "data-session-id": page.id, onClick: page.onOpen }
					: { "aria-expanded": !collapsed, onClick: onToggle })}
			>
				{mark}
				<span>
					<HighlightedLabel label={name} query={query} />
				</span>
			</button>
			{actions}
			<HiddenState rows={rows} ids={speaksFor} stuck={stuck} label={name} />
			{hidden > 0 ? <span className="chat-sidebar__group-count">{hidden}</span> : null}
			{onToggle ? (
				<button
					type="button"
					className="icon-btn icon-btn--row chat-sidebar__group-caret"
					aria-label={`${collapsed ? "Show" : "Hide"} ${name}`}
					aria-expanded={!collapsed}
					onClick={onToggle}
				>
					<CaretDownGlyph />
				</button>
			) : null}
		</div>
	);
}

type ListProps = {
	collapsed: boolean;
	onToggle: () => void;
	showAll: boolean;
	onShowAll: (bucketKey: string) => void;
};

/** A repository or a folder with its sessions, in one list or under their worktrees. */
export function SessionSection({
	rows,
	group,
	folder = false,
	worktrees = [],
	collapsedWorktrees,
	onToggleWorktree,
	expandedBuckets,
	onNewSessionHere,
	onDeleteWorktree,
	actions,
	collapsed,
	onToggle,
	showAll,
	onShowAll,
	takes,
	refuses,
	held,
	onLift,
}: DragState &
	ListProps & {
		rows: RowContext;
		group: SessionGroup;
		folder?: boolean;
		worktrees?: readonly WorktreeSessionGroup[];
		collapsedWorktrees?: ReadonlySet<string>;
		onToggleWorktree?: (key: string) => void;
		expandedBuckets?: ReadonlySet<string>;
		onNewSessionHere?: (cwd: string) => void;
		onDeleteWorktree?: (worktree: CheckoutWorktree) => void;
		actions?: ReactNode;
		held?: boolean;
		/** Drags the group to another place. Absent where the order is not the user's. */
		onLift?: PointerEventHandler<HTMLElement>;
	}) {
	/*
	 * Grouping by worktree is a way to see worktrees. A repository with none to show falls
	 * back to the flat list: a folder with no git in it, a listing that has not arrived yet,
	 * and a listing that failed.
	 */
	const listed = worktrees.filter(
		(bucket) => bucket.sessions.length > 0 || bucket.worktree?.isPrimary === true,
	);
	const ids = group.sessions.map(({ id }) => id);

	return (
		<section className={groupClass({ takes, refuses })} data-group={group.key}>
			{rows.editing?.id === group.key ? (
				<RenameInput rows={rows} label={group.label} moves={`head:${group.key}`} />
			) : (
				<GroupHeader
					rows={rows}
					id={group.key}
					name={group.label}
					mark={folder ? <SessionFolderGlyph /> : <PlaceMark placeKey={group.key} />}
					query=""
					collapsed={collapsed}
					hidden={collapsed ? ids.length : 0}
					speaksFor={collapsed ? ids : []}
					onToggle={ids.length > 0 ? onToggle : undefined}
					actions={actions}
					held={held}
					onLift={onLift}
				/>
			)}

			{collapsed ? null : listed.length > 0 ? (
				listed.map((bucket) => {
					const { worktree } = bucket;
					const bucketKey = `${group.key}::${bucket.key}`;
					const collapseKey = worktree ? worktreeCollapseKey(group.key, worktree.path) : bucketKey;
					const folded = !rows.query && collapsedWorktrees?.has(collapseKey) === true;
					const bucketIds = bucket.sessions.map(({ id }) => id);
					return (
						<div className="chat-sidebar__worktree-group" key={bucket.key}>
							<GroupHeader
								rows={rows}
								id={bucketKey}
								level="worktree"
								name={worktree ? worktree.branch || worktree.name || "detached" : bucket.label}
								mark={<BranchGlyph />}
								query=""
								collapsed={folded}
								hidden={folded ? bucketIds.length : 0}
								speaksFor={folded ? bucketIds : []}
								onToggle={() => onToggleWorktree?.(collapseKey)}
								actions={
									/* A checkout git no longer lists has sessions to open and nothing to act on. */
									worktree && onNewSessionHere && onDeleteWorktree ? (
										<WorktreeMenu
											worktree={worktree}
											onNewSessionHere={onNewSessionHere}
											onDelete={onDeleteWorktree}
										/>
									) : undefined
								}
							/>
							{folded ? null : (
								<SessionRows
									rows={rows}
									sessions={bucket.sessions}
									showAll={showAll || expandedBuckets?.has(bucketKey) === true}
									bucket={bucketKey}
									onShowAll={onShowAll}
								/>
							)}
						</div>
					);
				})
			) : (
				<SessionRows
					rows={rows}
					sessions={group.sessions}
					showPlace={folder}
					showAll={showAll}
					bucket={group.key}
					onShowAll={onShowAll}
				/>
			)}
		</section>
	);
}

/**
 * A project: its name opens the coordinator's conversation, or the page of a Chat project,
 * with its sessions under it, except the pinned ones.
 */
export function ProjectGroup({
	rows,
	project,
	home,
	sessions,
	unstarted,
	listedAbove,
	collapsed,
	onToggle,
	showAll,
	onShowAll,
	takes,
	refuses,
}: DragState &
	ListProps & {
		rows: RowContext;
		project: Project;
		/** The coordinator's session. */
		home: SessionSummary | undefined;
		sessions: readonly SessionSummary[];
		/** Threads with no session to open: they are queued, or could not start. */
		unstarted: readonly ProjectThread[];
		/** The coordinator is pinned, so its row further up speaks for it. */
		listedAbove: boolean;
	}) {
	const phone = usePhone();
	const chat = project.experience === "chat";
	const id = projectHome(project);
	const { key } = projectPlace(project);
	const group = `project:${project.id}`;
	const ids = sessions.map((session) => session.id);
	const selected = id === rows.selectedSessionId && !listedAbove;
	const onOpen = () => rows.onSelect(id);
	const latest = home ?? sessions[0];
	/* A phone leaves the quiet threads a Code project started to the project's own page. */
	const paged = phone && !chat;
	const own = paged
		? sessions.filter(({ id }) => projectOf([project], id)?.thread?.added || isActive(rows, id))
		: sessions;
	const listed = collapsed ? [] : own;
	const speaksFor = [
		...(chat || listedAbove ? [] : [id]),
		...ids.filter((sessionId) => !listed.some((session) => session.id === sessionId)),
	];
	const stuck =
		collapsed || paged ? unstarted.filter(({ state }) => state === "waiting").length : 0;

	return (
		<div
			className={clsx(groupClass({ takes, refuses }), "chat-sidebar__group--project")}
			data-group={group}
		>
			{rows.editing?.id === id && !listedAbove ? (
				<RenameInput rows={rows} label={project.name} moves={`head:${group}`} />
			) : phone ? (
				<div
					data-moves={`head:${group}`}
					className={clsx(
						"chat-sidebar__session-row",
						selected && "chat-sidebar__session-row--selected",
					)}
				>
					<button
						type="button"
						data-session-id={id}
						className="chat-sidebar__session-select"
						onClick={onOpen}
					>
						<PlaceMark placeKey={key} />
						<span className="chat-sidebar__session-copy">
							<span className="chat-sidebar__session-title">
								<HighlightedLabel label={project.name} query={rows.query} />
							</span>
						</span>
					</button>
					<span className="chat-sidebar__session-tail">
						<HiddenState rows={rows} ids={speaksFor} stuck={stuck} label={project.name} />
						{latest ? (
							<span className="chat-sidebar__session-age">
								{formatRelativeShort(latest.modifiedAt)}
							</span>
						) : null}
					</span>
					{own.length > 0 ? (
						<button
							type="button"
							className="icon-btn chat-sidebar__group-caret"
							aria-label={`${collapsed ? "Show" : "Hide"} chats`}
							aria-expanded={!collapsed}
							onClick={onToggle}
						>
							<CaretDownGlyph />
						</button>
					) : null}
				</div>
			) : (
				<GroupHeader
					rows={rows}
					id={group}
					level="project"
					name={project.name}
					mark={<PlaceMark placeKey={key} />}
					query={rows.query}
					collapsed={collapsed}
					hidden={collapsed ? ids.length : 0}
					speaksFor={speaksFor}
					stuck={stuck}
					onToggle={ids.length > 0 || unstarted.length > 0 ? onToggle : undefined}
					page={{ id, selected, onOpen }}
					actions={
						<ProjectMenu
							onRename={() => rows.setEditing({ id, draft: project.name })}
							onDelete={() => rows.onDeleteProject?.(project)}
						/>
					}
				/>
			)}
			{collapsed ? null : (
				<>
					<SessionRows
						rows={rows}
						sessions={listed}
						nested
						showAll={showAll}
						always={chat ? undefined : (id) => isActive(rows, id)}
						bucket={group}
						onShowAll={onShowAll}
					/>
					{(paged ? [] : unstarted).map((thread) => (
						<div
							key={thread.id}
							className="chat-sidebar__unstarted"
							data-moves={`thread:${thread.id}`}
						>
							<span>{thread.title}</span>
							{thread.state === "waiting" ? (
								<span className="chat-sidebar__tag">waiting</span>
							) : (
								<span className="status-dot thread-row__dot--queued" />
							)}
						</div>
					))}
				</>
			)}
		</div>
	);
}
