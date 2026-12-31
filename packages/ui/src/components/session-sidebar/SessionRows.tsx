import type { PendingAsk, Project, SessionResult, SessionSummary } from "@mica/protocol";
import { gitHubRefUrl } from "@mica/protocol";
import { clsx } from "clsx";
import { Fragment, type PointerEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { githubDropTarget } from "../../lib/github-interactions";
import { usePhone } from "../../lib/phone.ts";
import { placeOf } from "../../lib/places.ts";
import { formatRelativeShort, sessionLabel } from "../../lib/sessions.ts";
import { GitHubLink } from "../GitHubSession.tsx";
import { CaretDownGlyph, MoreGlyph } from "../icons.tsx";
import { PlaceMark } from "../PlaceMark.tsx";
import { Popover } from "../ui/Popover.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { ProjectMenu } from "./menus.tsx";

/* Android's own long-press threshold, so the timer and `contextmenu` land together. */
const LONG_PRESS_MS = 500;
/** How many sessions a group shows before "more". */
const SESSIONS_PER_GROUP = 7;

export type EditingState = { id: string; draft: string; error?: string };
/** Where a session can be moved: `folder:<id>`, `project:<id>`, or `null` for neither. */
export type MoveTarget = string | null;
export type MoveMenu = {
	label: string;
	icon: ReactNode;
	choices: { target: MoveTarget; label: string }[];
};

/** What a session row needs, whichever group lists it. */
export type RowContext = {
	projects: readonly Project[];
	query: string;
	selectedSessionId: string | null;
	unseenSessionResults: Record<string, SessionResult>;
	asks: Record<string, PendingAsk | null>;
	isWaiting: (id: string) => boolean;
	isWorking: (id: string) => boolean;
	pinnedSessionIds: ReadonlySet<string>;
	archivedSessionIds: ReadonlySet<string>;
	editing: EditingState | null;
	setEditing: (next: EditingState | null) => void;
	commitRename: () => Promise<void>;
	onSelect: (sessionId: string) => void;
	onTogglePin: (sessionId: string) => void;
	onSetArchived: (sessionId: string, archived: boolean) => void | Promise<void>;
	onDelete: (sessionId: string, label: string) => void;
	onDeleteProject?: (project: Project) => void;
	openSessionId: string | null;
	onToggleMenu: (sessionId: string) => void;
	onCloseMenu: () => void;
	moveMenus: (sessionId: string) => MoveMenu[];
	onMove: (sessionId: string, target: MoveTarget) => void;
	/** The session being dragged. `held` keeps its row out of sight, where it would land. */
	carried: { id: string; held: boolean } | null;
	/** Absent where rows stay in their place. */
	onLift?: (event: PointerEvent<HTMLElement>, session: SessionSummary) => void;
};

/** It asks or works, so a project never leaves its row out. */
export const isActive = (
	{ isWaiting, isWorking }: Pick<RowContext, "isWaiting" | "isWorking">,
	id: string,
): boolean => isWaiting(id) || isWorking(id);

/** How many questions these sessions ask, or nothing while one of them has not been loaded. */
export function questionText(rows: RowContext, ids: readonly string[]): string | undefined {
	const counts = ids.map((id) => rows.asks[id]?.questions.length ?? 0);
	if (counts.includes(0)) return undefined;
	const total = counts.reduce((sum, count) => sum + count, 0);
	return total === 1 ? "1 question" : `${total} questions`;
}

export function StatusMark({
	busy = false,
	result,
	label,
}: {
	busy?: boolean;
	result?: SessionResult;
	label: string;
}) {
	if (!busy && !result) return null;
	const tone = busy ? "status-dot--ambient" : `status-dot--${result}`;
	const description = busy ? "is working" : result === "failed" ? "failed" : "finished";
	return (
		<span role="img" aria-label={`${label} ${description}`} className={`status-dot ${tone}`} />
	);
}

export function HighlightedLabel({ label, query }: { label: string; query: string }) {
	const needle = query.trim().toLowerCase();
	if (!needle) return label;

	const lowerLabel = label.toLowerCase();
	const parts: ReactNode[] = [];
	let cursor = 0;
	let matchIndex = lowerLabel.indexOf(needle);
	while (matchIndex >= 0) {
		if (matchIndex > cursor) parts.push(label.slice(cursor, matchIndex));
		parts.push(
			<span key={`match-${matchIndex}`} className="chat-sidebar__match">
				{label.slice(matchIndex, matchIndex + needle.length)}
			</span>,
		);
		cursor = matchIndex + needle.length;
		matchIndex = lowerLabel.indexOf(needle, cursor);
	}
	if (cursor < label.length) parts.push(label.slice(cursor));
	return <>{parts}</>;
}

export function RenameInput({
	rows,
	label,
	moves,
}: {
	rows: RowContext;
	label: string;
	/** What the header it stands in for is followed by. */
	moves?: string;
}) {
	const { editing, setEditing, commitRename } = rows;
	const input = useRef<HTMLInputElement>(null);
	const folder = editing?.id.startsWith("folder:");
	/* On mount, because the row can move to another group while its name is being typed. */
	useEffect(() => {
		input.current?.focus();
		if (folder) input.current?.select();
	}, [folder]);
	if (!editing) return null;
	return (
		<div className="chat-sidebar__session-edit" data-moves={moves}>
			<input
				ref={input}
				value={editing.draft}
				onChange={(event) => setEditing({ ...editing, draft: event.target.value })}
				onKeyDown={(event) => {
					if (event.key === "Enter") {
						event.preventDefault();
						void commitRename();
					} else if (event.key === "Escape") {
						event.preventDefault();
						setEditing(null);
					}
				}}
				onBlur={() => void commitRename()}
				aria-label={`Rename ${label}`}
				className="chat-sidebar__rename-input"
			/>
			{editing.error ? <p className="chat-sidebar__row-error">{editing.error}</p> : null}
		</div>
	);
}

/** What the end of a row says: what holds the session up, or else how it stands. */
function RowTail({
	rows,
	session,
	label,
}: {
	rows: RowContext;
	session: SessionSummary;
	label: string;
}) {
	if (rows.isWaiting(session.id)) {
		return (
			<span className="chat-sidebar__tag">{questionText(rows, [session.id]) ?? "waiting"}</span>
		);
	}
	if (rows.isWorking(session.id)) return <StatusMark busy label={label} />;
	const ref =
		session.experience === "chat"
			? undefined
			: (session.githubLinks?.find(({ kind }) => kind === "pull") ?? session.githubLinks?.[0]);
	return (
		<>
			<StatusMark result={rows.unseenSessionResults[session.id]} label={label} />
			{ref ? (
				<GitHubLink href={gitHubRefUrl(ref)} compact sessionId={session.id} />
			) : (
				<span className="chat-sidebar__session-age">{formatRelativeShort(session.modifiedAt)}</span>
			)}
		</>
	);
}

/** What a row's menu can do to its session, and the key that does it while the menu is open. */
export function rowActions(rows: RowContext, session: SessionSummary, label: string) {
	const { setEditing, onSetArchived, onTogglePin, onDelete } = rows;
	const pinned = rows.pinnedSessionIds.has(session.id);
	const archived = rows.archivedSessionIds.has(session.id);
	return [
		{ name: pinned ? "Unpin" : "Pin", key: pinned ? "U" : "P", run: () => onTogglePin(session.id) },
		{
			name: "Rename",
			key: "R",
			run: () => setEditing({ id: session.id, draft: session.title ?? "" }),
		},
		{
			name: archived ? "Unarchive" : "Archive",
			key: archived ? undefined : "A",
			run: () => void onSetArchived(session.id, !archived),
		},
		{ name: "Delete", key: "D", run: () => onDelete(session.id, label) },
	];
}

function RowMenu({
	rows,
	session,
	label,
}: {
	rows: RowContext;
	session: SessionSummary;
	label: string;
}) {
	const [openMove, setOpenMove] = useState<string | null>(null);
	const { onCloseMenu } = rows;
	const actions = rowActions(rows, session, label);
	const run = (action: (typeof actions)[number]) => {
		onCloseMenu();
		action.run();
	};
	const latest = useRef({ actions, run });
	latest.current = { actions, run };
	// On the window, because the pointer opened the menu and nothing in it holds focus.
	useEffect(() => {
		const handleKey = (event: KeyboardEvent) => {
			if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
			const action = latest.current.actions.find(({ key }) => key === event.key.toUpperCase());
			if (!action) return;
			event.preventDefault();
			latest.current.run(action);
		};
		window.addEventListener("keydown", handleKey);
		return () => window.removeEventListener("keydown", handleKey);
	}, []);

	return (
		<>
			{rows.moveMenus(session.id).map((menu) =>
				openMove === menu.label ? (
					menu.choices.map((choice) => (
						<button
							type="button"
							className="popover__item"
							key={choice.target ?? "remove"}
							onClick={() => {
								onCloseMenu();
								rows.onMove(session.id, choice.target);
							}}
						>
							{choice.label}
						</button>
					))
				) : (
					<button
						type="button"
						className="popover__item"
						key={menu.label}
						onClick={() => setOpenMove(menu.label)}
					>
						{menu.label}
					</button>
				),
			)}
			{actions.map((action) => (
				<Fragment key={action.name}>
					{action.name === "Delete" ? <Popover.Divider /> : null}
					<button
						type="button"
						className={clsx(
							"popover__item",
							action.name === "Delete" && "popover__item--destructive",
						)}
						onClick={() => run(action)}
					>
						{action.name}
					</button>
				</Fragment>
			))}
		</>
	);
}

function SessionRow({
	rows,
	session,
	showPlace,
	nested,
}: {
	rows: RowContext;
	session: SessionSummary;
	showPlace: boolean;
	nested: boolean;
}) {
	const phone = usePhone();
	const label = sessionLabel(session);
	const place = showPlace ? placeOf(session, rows.projects) : undefined;
	/* A coordinator is its project: it cannot be archived, moved or deleted on its own. */
	const coordinated = rows.projects.find(
		(project) => project.experience !== "chat" && project.coordinatorSessionId === session.id,
	);
	const suppressClick = useRef(false);
	const press = useRef<{ timer: number; x: number; y: number } | null>(null);
	const cancelPress = () => {
		if (press.current) window.clearTimeout(press.current.timer);
		press.current = null;
	};
	/*
	 * Android Chrome reports a long press as `contextmenu`; iOS Safari reports nothing, so a
	 * timer opens the sheet too. Whichever comes first wins, and the click that may follow
	 * the lifted finger is swallowed rather than selecting the row.
	 */
	const openSheet = () => {
		cancelPress();
		if (suppressClick.current || coordinated) return;
		suppressClick.current = true;
		if (rows.openSessionId !== session.id) rows.onToggleMenu(session.id);
	};
	const menuRef = useRef<HTMLButtonElement>(null);
	const menuOpen = rows.openSessionId === session.id;

	return (
		<div
			{...(session.experience !== "chat" ? githubDropTarget(session.id) : {})}
			data-held={(rows.carried?.held && rows.carried.id === session.id) || undefined}
			className={clsx(
				"chat-sidebar__session-row",
				session.id === rows.selectedSessionId && "chat-sidebar__session-row--selected",
			)}
			onPointerDown={(event) => {
				if (!phone) {
					rows.onLift?.(event, session);
					return;
				}
				suppressClick.current = false;
				if (event.pointerType !== "touch") return;
				cancelPress();
				press.current = {
					timer: window.setTimeout(openSheet, LONG_PRESS_MS),
					x: event.clientX,
					y: event.clientY,
				};
			}}
			onPointerMove={(event) => {
				const start = press.current;
				if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10)
					cancelPress();
			}}
			onPointerUp={cancelPress}
			onPointerCancel={cancelPress}
			onContextMenu={(event) => {
				if (!phone) return;
				event.preventDefault();
				openSheet();
			}}
		>
			<button
				type="button"
				data-session-id={session.id}
				onClick={() => {
					if (phone && suppressClick.current) {
						suppressClick.current = false;
						return;
					}
					rows.onSelect(session.id);
				}}
				className={clsx(
					"chat-sidebar__session-select",
					nested && "chat-sidebar__session-select--nested",
				)}
			>
				{place ? <PlaceMark placeKey={place.key} title={place.name} /> : null}
				<span className="chat-sidebar__session-copy">
					<span className="chat-sidebar__session-title">
						<HighlightedLabel label={label} query={rows.query} />
					</span>
					{phone && place ? (
						<span className="chat-sidebar__session-place">{place.name}</span>
					) : null}
				</span>
			</button>
			{phone ? null : coordinated ? (
				<ProjectMenu
					onRename={() => rows.setEditing({ id: session.id, draft: coordinated.name })}
					onDelete={() => rows.onDeleteProject?.(coordinated)}
				/>
			) : (
				<>
					<Tooltip content="Session actions" delay={200}>
						<button
							ref={menuRef}
							type="button"
							aria-label="Session actions"
							className="icon-btn icon-btn--row chat-sidebar__row-menu"
							aria-expanded={menuOpen}
							onClick={() => rows.onToggleMenu(session.id)}
						>
							<MoreGlyph />
						</button>
					</Tooltip>
					<Popover open={menuOpen} anchorRef={menuRef} onClose={rows.onCloseMenu}>
						<RowMenu rows={rows} session={session} label={label} />
					</Popover>
				</>
			)}
			<span className="chat-sidebar__session-tail">
				<RowTail rows={rows} session={session} label={label} />
			</span>
		</div>
	);
}

export function SessionRows({
	rows,
	sessions,
	showPlace = false,
	nested = false,
	limit = SESSIONS_PER_GROUP,
	showAll = true,
	always,
	bucket,
	onShowAll,
}: {
	rows: RowContext;
	sessions: readonly SessionSummary[];
	/** Name where each session belongs, for a group that mixes several places. */
	showPlace?: boolean;
	/** Set in under the name of a project, which is a row itself. */
	nested?: boolean;
	limit?: number;
	showAll?: boolean;
	/** The sessions that are listed past the limit too. */
	always?: (id: string) => boolean;
	/** What `onShowAll` is given, for a list that can be cut short. */
	bucket?: string;
	onShowAll?: (bucket: string) => void;
}) {
	// A dragged session needs a place to land, also where it will be one of the older ones.
	const shown = sessions.filter(
		({ id }, index) => showAll || index < limit || id === rows.carried?.id || always?.(id),
	);
	const hidden = sessions.length - shown.length;
	return (
		<ul className="chat-sidebar__session-list">
			{shown.map((session) => (
				<li key={session.id} className="chat-sidebar__session" data-moves={`session:${session.id}`}>
					{rows.editing?.id === session.id ? (
						<RenameInput rows={rows} label={sessionLabel(session)} />
					) : (
						<SessionRow rows={rows} session={session} showPlace={showPlace} nested={nested} />
					)}
				</li>
			))}
			{hidden > 0 && bucket !== undefined ? (
				<li data-moves={`more:${bucket}`}>
					<button type="button" onClick={() => onShowAll?.(bucket)} className="chat-sidebar__more">
						{hidden} more
						<CaretDownGlyph />
					</button>
				</li>
			) : null}
		</ul>
	);
}
