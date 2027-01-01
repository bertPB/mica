import type {
	CheckoutListing,
	CheckoutWorktree,
	GitChanges,
	HistoryAnchor,
	PendingAsk,
	Project,
	ProjectThread,
	SessionExperience,
	SessionFolder,
	SessionResult,
	SessionSummary,
	TranscriptSearchQuery,
	TranscriptSearchResult,
	WorktreeDeletionOutcome,
} from "@mica/protocol";
import { clsx } from "clsx";
import {
	memo,
	type ReactNode,
	type Ref,
	useCallback,
	useEffect,
	useImperativeHandle,
	useMemo,
	useRef,
	useState,
} from "react";
import { flushSync } from "react-dom";
import type { ResolvedMode } from "../lib/appearance.ts";
import { useGitHubDetails } from "../lib/github-interactions";
import { usePhone } from "../lib/phone.ts";
import { useSlidingPlate } from "../lib/plate.ts";
import { setSessionProject, updateProject } from "../lib/project-actions.ts";
import { canLeave, projectHome, projectOf, threadEntries } from "../lib/projects.ts";
import { sessionExperience } from "../lib/session-experience.ts";
import {
	byRecency,
	groupSessionsByProject,
	groupSessionsByWorktree,
	orderProjectGroups,
	type ProjectOrder,
	pathBelongsToRoot,
	repositoryOf,
	sessionLabel,
	sessionMatchesQuery,
	splitSessions,
} from "../lib/sessions.ts";
import { type SidebarGrouping, useSidebarPreferences } from "../lib/sidebar-preferences.ts";
import { useStore } from "../store.ts";
import { BrandMark } from "./BrandMark.tsx";
import { ConnectionMenu } from "./ConnectionMenu.tsx";
import { DeleteWorktreeDialog } from "./DeleteWorktreeDialog.tsx";
import {
	ArchiveGlyph,
	DeleteGlyph,
	DisplayGlyph,
	EditGlyph,
	NewGlyph,
	PinGlyph,
	ProjectGlyph,
	SearchGlyph,
	SessionFolderGlyph,
	SettingsGlyph,
} from "./icons.tsx";
import { ServerUpdateOffer } from "./ServerUpdate.tsx";
import { FolderMenu, RepositoryMenu } from "./session-sidebar/menus.tsx";
import {
	PlainGroup,
	ProjectGroup,
	SessionSection,
	worktreeCollapseKey,
} from "./session-sidebar/SessionGroups.tsx";
import {
	type EditingState,
	isActive,
	type MoveMenu,
	type MoveTarget,
	type RowContext,
	SessionRows,
} from "./session-sidebar/SessionRows.tsx";
import { useSidebarDrag } from "./session-sidebar/use-sidebar-drag.ts";
import { Checkbox } from "./ui/Checkbox.tsx";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Reflow } from "./ui/Reflow.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";
import { Sheet, SheetRow, SheetSeparator } from "./ui/Sheet.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

export type SidebarNavigation = {
	focusSearch: () => void;
	navigate: (step: -1 | 1, attention: boolean) => void;
};

type Props = {
	experience?: SessionExperience;
	onExperienceChange?: (experience: SessionExperience) => void;
	navigationRef?: Ref<SidebarNavigation>;
	sessions: SessionSummary[];
	selectedSessionId: string | null;
	/** Sessions currently running a turn, including ones not being watched. */
	activity: Record<string, boolean>;
	/** Sessions that a job or watch will wake. They count as working here, but have no turn. */
	awaiting: Record<string, boolean>;
	/** Latest turn results that no paired device has opened yet. */
	unseenSessionResults: Record<string, SessionResult>;
	/** The question each session is waiting on. */
	asks: Record<string, PendingAsk | null>;
	loaded: boolean;
	error: { message: string } | null;
	skippedProjects: number;
	mobileOpen: boolean;
	onSelect: (sessionId: string) => void;
	onNewSession: () => void;
	/** The page a new session starts on is what the window shows. */
	newSessionOpen?: boolean;
	onNewSessionHere: (cwd: string) => void;
	onOpenSettings: () => void;
	settingsOpen?: boolean;
	onManageConnections?: () => void;
	onManageDevices?: () => void;
	mode: ResolvedMode;
	onSetMode: (mode: ResolvedMode) => void;
	status: string;
	connectionName?: string;
	archivedSessionIds: readonly string[];
	onSetSessionArchived: (sessionId: string, archived: boolean) => Promise<void>;
	sessionFolders: SessionFolder[];
	setSessionFolders: (folders: SessionFolder[]) => Promise<void>;
	projects?: readonly Project[];
	/** Absent where projects are not offered. */
	onNewProject?: () => void;
	onDeleteProject?: (project: Project) => void;
	onDeleteSession: (sessionId: string) => Promise<void>;
	/** Rejects when omp refuses, so the editor can stay open and say why. */
	onRename: (sessionId: string, title: string) => Promise<void>;
	onListCheckouts: (cwd: string) => Promise<CheckoutListing>;
	onFetchChanges: (cwd: string) => Promise<GitChanges>;
	onDeleteWorktree: (
		cwd: string,
		worktreePath: string,
		deleteLocalBranch: boolean,
		deleteUpstreamBranch: boolean,
		forceDeleteLocalBranch: boolean,
		forceDeleteWorktree: boolean,
	) => Promise<WorktreeDeletionOutcome>;
	onRefreshSessions: () => Promise<void>;
	onSearchTranscripts?: (query: TranscriptSearchQuery) => Promise<TranscriptSearchResult>;
	onNavigateAnchor?: (anchor: HistoryAnchor) => void;
};

/** How many sessions a phone lists before "more". It has one list, not one per repository. */
const EARLIER_SESSION_COUNT = 15;
const RECENT_BUCKET_KEY = "__recent__";
const NO_PROJECTS: readonly Project[] = [];

const COLLAPSE_STORAGE_KEY = "mica.sidebar.collapsed";
const COLLAPSE_WORKTREE_STORAGE_KEY = "mica.sidebar.collapsed-worktrees";

type ConfirmingWorktree = {
	projectKey: string;
	cwd: string;
	worktree: CheckoutWorktree;
};

const PROJECT_ORDER_OPTIONS: Array<{ value: ProjectOrder; label: string }> = [
	{ value: "manual", label: "Manual" },
	{ value: "alphabetic", label: "A–Z" },
	{ value: "newest", label: "Newest" },
	{ value: "recent", label: "Recent" },
];

const GROUPING_OPTIONS: Array<{ value: SidebarGrouping; label: string }> = [
	{ value: "flat", label: "Repository" },
	{ value: "by-worktree", label: "Worktree" },
];

/**
 * Filter the sessions that the sidebar can draw.
 *
 * Archived sessions stay hidden unless the display preference enables them.
 */
export function filterArchivedSessions(
	sessions: readonly SessionSummary[],
	archivedSessionIds: ReadonlySet<string>,
	showArchived: boolean,
): SessionSummary[] {
	return showArchived
		? [...sessions]
		: sessions.filter((session) => !archivedSessionIds.has(session.id));
}

function readStoredSet(key: string): Set<string> {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return new Set();
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed)
			? new Set(parsed.filter((entry): entry is string => typeof entry === "string"))
			: new Set();
	} catch {
		return new Set();
	}
}

function writeStoredSet(key: string, keys: Set<string>): void {
	try {
		localStorage.setItem(key, JSON.stringify([...keys]));
	} catch {
		// Remembering is optional; rendering the rail is not.
	}
}

/** The folders with a session in the one it is moved to, and in no other. */
function inFolder(
	folders: readonly SessionFolder[],
	id: string,
	target: MoveTarget,
): SessionFolder[] {
	return folders.map((folder) => {
		const holds = folder.sessionIds.includes(id);
		if (holds === (`folder:${folder.id}` === target)) return folder;
		const sessionIds = holds
			? folder.sessionIds.filter((member) => member !== id)
			: [...folder.sessionIds, id];
		return { ...folder, sessionIds };
	});
}

/** The same for the projects. */
function inProject(projects: readonly Project[], id: string, target: MoveTarget): Project[] {
	return projects.map((project) => {
		const joins = `project:${project.id}` === target;
		if (project.experience === "chat") {
			const rest = project.sessionIds.filter((member) => member !== id);
			return { ...project, sessionIds: joins ? [...rest, id] : rest };
		}
		const rest = project.threads.filter(({ sessionId }) => sessionId !== id);
		const added: ProjectThread = {
			id,
			title: "",
			repoRoot: "",
			sessionId: id,
			state: "idle",
			added: true,
			// The newest thread comes first, and this one is about to be that.
			createdAt: Number.POSITIVE_INFINITY,
		};
		return { ...project, threads: joins ? [...rest, added] : rest };
	});
}

/** The worktrees of each repository, asked for once and again when something changed them. */
function useCheckouts(onListCheckouts: Props["onListCheckouts"]) {
	const [listings, setListings] = useState<Record<string, CheckoutListing>>({});
	const requested = useRef(new Set<string>());
	const pending = useRef(new Map<string, { again: boolean; done: Promise<void> }>());
	const request = useCallback(
		(projectKey: string, force = false): Promise<void> => {
			const current = pending.current.get(projectKey);
			if (current) {
				if (force) current.again = true;
				return current.done;
			}
			if (!force && requested.current.has(projectKey)) return Promise.resolve();
			requested.current.add(projectKey);
			const load = { again: false, done: Promise.resolve() };
			load.done = (async () => {
				try {
					do {
						load.again = false;
						try {
							const listing = await onListCheckouts(projectKey);
							if (!load.again) setListings((held) => ({ ...held, [projectKey]: listing }));
						} catch (cause) {
							if (!load.again) throw cause;
						}
					} while (load.again);
				} finally {
					pending.current.delete(projectKey);
				}
			})();
			pending.current.set(projectKey, load);
			return load.done;
		},
		[onListCheckouts],
	);
	return { listings, request };
}

// Memoized: the app re-renders on every streaming delta, and the sidebar formats every row.
export const SessionSidebar = memo(function SessionSidebar({
	experience = "code",
	onExperienceChange,
	sessions,
	selectedSessionId,
	activity,
	awaiting,
	unseenSessionResults,
	asks,
	loaded,
	error,
	skippedProjects,
	mobileOpen,
	onSelect,
	onNewSession,
	newSessionOpen = false,
	onNewSessionHere,
	onOpenSettings,
	settingsOpen = false,
	onManageConnections,
	onManageDevices,
	mode,
	onSetMode,
	status,
	connectionName = "Local",
	archivedSessionIds,
	onSetSessionArchived,
	sessionFolders,
	setSessionFolders,
	projects: allProjects = NO_PROJECTS,
	onNewProject,
	onDeleteProject,
	onDeleteSession,
	onRename,
	onListCheckouts,
	onFetchChanges,
	onDeleteWorktree,
	onRefreshSessions,
	onSearchTranscripts,
	onNavigateAnchor,
	navigationRef,
}: Props) {
	const chat = experience === "chat";
	const phone = usePhone();
	const {
		projectOrder,
		grouping,
		showArchived,
		manualProjectOrder,
		pinnedSessionIds,
		setProjectOrder,
		setGrouping,
		setShowArchived,
		setManualProjectOrder,
		setPinnedSessionIds,
	} = useSidebarPreferences();
	// Re-render once a minute so each row's age ("now", "5m") keeps up with the clock.
	const [, setMinuteTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setMinuteTick((tick) => tick + 1), 60_000);
		return () => clearInterval(timer);
	}, []);
	const [editing, setEditing] = useState<EditingState | null>(null);
	const [confirmingWorktree, setConfirmingWorktree] = useState<ConfirmingWorktree | null>(null);
	const [confirmingSession, setConfirmingSession] = useState<{ id: string; label: string } | null>(
		null,
	);
	const listRef = useRef<HTMLDivElement>(null);
	const repositoriesRef = useRef<HTMLDivElement>(null);
	useSlidingPlate(listRef, ".chat-sidebar__session-row--selected");
	const drag = useSidebarDrag({
		list: listRef,
		groups: repositoriesRef,
		placesOf: (session) => placesOf(session),
		onMoveSession: (session, target) =>
			moveSession(session.id, target === looseKey(session) ? null : target),
		onOrderGroups: (order, moved) => orderRepositories(order, moved),
	});
	const { carried } = drag;
	const [collapsed, setCollapsed] = useState<Set<string>>(() =>
		readStoredSet(COLLAPSE_STORAGE_KEY),
	);
	const moving = carried?.kind === "session" ? carried : null;
	/*
	 * A dragged session is listed where it would land before it is let go. Not in a folded group:
	 * it shows no place there, and as its row leaves the group slips out from under the pointer.
	 */
	const unshown = moving?.aimed && moving.target !== null && collapsed.has(moving.target);
	const movingTo = unshown ? null : (moving?.target ?? null);
	const movingId = movingTo === null ? null : (moving?.id ?? null);
	const folders = useMemo(
		() =>
			(movingId ? inFolder(sessionFolders, movingId, movingTo) : sessionFolders).filter(
				(folder) => folder.experience === experience,
			),
		[sessionFolders, experience, movingId, movingTo],
	);
	const folderMembership = useMemo(
		() =>
			new Map(folders.flatMap((folder) => folder.sessionIds.map((id) => [id, folder.id] as const))),
		[folders],
	);
	const projects = useMemo(
		() =>
			(movingId ? inProject(allProjects, movingId, movingTo) : allProjects).filter(
				(project) => (project.experience ?? "code") === experience,
			),
		[allProjects, experience, movingId, movingTo],
	);
	const [phoneMoveMenu, setPhoneMoveMenu] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [openSessionId, setOpenSessionId] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const sidebarRef = useRef<HTMLElement>(null);
	const [searchHighlight, setSearchHighlight] = useState<HTMLButtonElement | null>(null);
	useEffect(() => {
		if (!searchHighlight) return;
		searchHighlight.dataset.searchHighlight = "true";
		searchHighlight.scrollIntoView({ block: "nearest" });
		return () => {
			delete searchHighlight.dataset.searchHighlight;
		};
	}, [searchHighlight]);
	/** On a phone the search field is behind a glyph in the header. */
	const [phoneSearchOpen, setPhoneSearchOpen] = useState(false);
	const [transcriptSearchEnabled, setTranscriptSearchEnabled] = useState(false);
	const [transcriptResults, setTranscriptResults] = useState<TranscriptSearchResult | null>(null);
	const [transcriptError, setTranscriptError] = useState<string | null>(null);
	const [transcriptLoading, setTranscriptLoading] = useState(false);
	const transcriptSearchVersion = useRef(0);
	useEffect(() => {
		transcriptSearchVersion.current += 1;
		if (!transcriptSearchEnabled || !query.trim() || !onSearchTranscripts || status !== "open") {
			setTranscriptResults(null);
			setTranscriptLoading(false);
			return;
		}
		let cancelled = false;
		let timer: ReturnType<typeof setTimeout>;
		setTranscriptLoading(true);
		setTranscriptError(null);
		setTranscriptResults(null);
		const search = async () => {
			try {
				const result = await onSearchTranscripts({ query: query.trim().slice(0, 512) });
				if (cancelled) return;
				setTranscriptResults(result);
				setTranscriptLoading(false);
				if (result.state.status === "indexing") timer = setTimeout(search, 500);
			} catch (error) {
				if (cancelled) return;
				setTranscriptError(error instanceof Error ? error.message : String(error));
				setTranscriptLoading(false);
			}
		};
		timer = setTimeout(search, 250);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [onSearchTranscripts, query, status, transcriptSearchEnabled]);
	const searching = query.trim().length > 0;
	const [displayOpen, setDisplayOpen] = useState(false);
	const [collapsedWorktrees, setCollapsedWorktrees] = useState<Set<string>>(() =>
		readStoredSet(COLLAPSE_WORKTREE_STORAGE_KEY),
	);
	const [expandedBuckets, setExpandedBuckets] = useState<Set<string>>(new Set());
	const { listings, request: requestCheckouts } = useCheckouts(onListCheckouts);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const displayButtonRef = useRef<HTMLButtonElement>(null);

	const archivedSessionIdSet = useMemo(() => new Set(archivedSessionIds), [archivedSessionIds]);
	const pinnedSessionIdSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);
	const visibleSessions = useMemo(
		() =>
			filterArchivedSessions(
				sessions.filter((session) => sessionExperience(session) === experience),
				archivedSessionIdSet,
				showArchived,
			),
		[experience, archivedSessionIdSet, sessions, showArchived],
	);
	/** Threads known to wait on the user before their question has been loaded here. */
	const waitingThreads = useMemo(
		() =>
			new Set(
				projects.flatMap((project) =>
					project.experience === "chat"
						? []
						: project.threads.flatMap(({ state, sessionId }) =>
								state === "waiting" && sessionId ? sessionId : [],
							),
				),
			),
		[projects],
	);
	const isWaiting = useCallback(
		(id: string) => (asks[id]?.questions.length ?? 0) > 0 || waitingThreads.has(id),
		[asks, waitingThreads],
	);
	const isWorking = useCallback(
		(id: string) => activity[id] === true || awaiting[id] === true,
		[activity, awaiting],
	);
	const matches = useMemo(
		() =>
			searching
				? visibleSessions.filter((session) => sessionMatchesQuery(session, query))
				: visibleSessions,
		[query, searching, visibleSessions],
	);
	/*
	 * Only Code lifts what needs attention, and only what belongs to no project. A dragged session
	 * counts as it was before the drag, or the groups at the top would come and go under the pointer.
	 */
	const split = useMemo(() => {
		const lifts = (id: string) => !chat && !projectOf(allProjects, id);
		return splitSessions(
			matches,
			(id) => lifts(id) && isWaiting(id),
			(id) => lifts(id) && isWorking(id),
			pinnedSessionIds,
		);
	}, [allProjects, chat, isWaiting, isWorking, matches, pinnedSessionIds]);
	const listedAbove = useMemo(
		() => new Set([...split.waiting, ...split.working, ...split.pinned].map(({ id }) => id)),
		[split],
	);
	/** What is left for Recent, the phone's Earlier list, or the repositories. */
	const loose = useMemo(
		() =>
			byRecency(
				split.rest.filter(({ id }) => !folderMembership.has(id) && !projectOf(projects, id)),
			),
		[folderMembership, projects, split],
	);
	/*
	 * Every repository takes part in the order, so one whose sessions all run keeps its place.
	 * A session carried out of a project counts too, or its repository is not there to drop it on.
	 */
	const orderedGroups = useMemo(() => {
		if (chat) return [];
		const shown = new Map(
			groupSessionsByProject(loose).map((group) => [group.key, group.sessions]),
		);
		return orderProjectGroups(
			groupSessionsByProject(
				visibleSessions.filter(({ id }) => id === moving?.id || !projectOf(projects, id)),
			),
			projectOrder,
			manualProjectOrder,
		).map((group) => ({ ...group, sessions: shown.get(group.key) ?? [] }));
	}, [chat, loose, manualProjectOrder, moving?.id, projectOrder, projects, visibleSessions]);
	const github = useGitHubDetails((state) => state.items);
	const projectRows = useMemo(
		() =>
			projects.flatMap((project) => {
				const rest = new Set(split.rest.map(({ id }) => id));
				const entries =
					project.experience === "chat" ? [] : threadEntries(project, visibleSessions, github);
				const listed =
					project.experience === "chat"
						? byRecency(split.rest.filter(({ id }) => project.sessionIds.includes(id)))
						: entries
								// The groups change as threads work, so their order would swap rows under the pointer.
								.toSorted(
									(a, b) =>
										b.thread.createdAt - a.thread.createdAt || (a.thread.id < b.thread.id ? -1 : 1),
								)
								.flatMap(({ thread, session, group }) =>
									session &&
									rest.has(session.id) &&
									(searching ||
										group !== "done" ||
										thread.added ||
										session.id === selectedSessionId ||
										isActive({ isWaiting, isWorking }, session.id))
										? session
										: [],
								);
				const unstarted = searching
					? []
					: entries.flatMap(({ thread, group }) =>
							thread.sessionId || group === "done" ? [] : thread,
						);
				const home = matches.find(({ id }) => id === projectHome(project));
				const named = project.name.toLowerCase().includes(query.trim().toLowerCase());
				return !searching || listed.length > 0 || home || named
					? [{ project, sessions: listed, unstarted }]
					: [];
			}),
		[
			github,
			isWaiting,
			isWorking,
			matches,
			projects,
			query,
			searching,
			selectedSessionId,
			split,
			visibleSessions,
		],
	);

	useEffect(() => {
		if (grouping !== "by-worktree" || phone) return;
		for (const group of orderedGroups) {
			if (group.key && !group.pc) void requestCheckouts(group.key).catch(() => undefined);
		}
	}, [grouping, orderedGroups, phone, requestCheckouts]);

	const focusSearch = useCallback((): void => {
		// The field has to be there before it can be focused, and a phone only opens its
		// keyboard for a focus made inside the tap itself.
		flushSync(() => setPhoneSearchOpen(true));
		searchInputRef.current?.focus();
	}, []);
	useEffect(() => {
		const handleShortcut = (event: KeyboardEvent): void => {
			if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
			event.preventDefault();
			focusSearch();
		};
		window.addEventListener("keydown", handleShortcut);
		return () => window.removeEventListener("keydown", handleShortcut);
	}, [focusSearch]);

	const toggleCollapsed = (key: string): void => {
		setCollapsed((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			writeStoredSet(COLLAPSE_STORAGE_KEY, next);
			return next;
		});
	};

	const toggleWorktreeCollapsed = (key: string): void => {
		setCollapsedWorktrees((current) => {
			const next = new Set(current);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			writeStoredSet(COLLAPSE_WORKTREE_STORAGE_KEY, next);
			return next;
		});
	};

	const collapseAll = (): void => {
		const nextProjects = new Set([
			...orderedGroups.map((group) => group.key),
			...folders.map((folder) => `folder:${folder.id}`),
			...projects.map((project) => `project:${project.id}`),
		]);
		const nextWorktrees = new Set(
			orderedGroups.flatMap(({ key }) => {
				const listing = listings[key];
				return listing?.status === "repo"
					? listing.worktrees.map(({ path }) => worktreeCollapseKey(key, path))
					: [];
			}),
		);
		setCollapsed(nextProjects);
		setCollapsedWorktrees(nextWorktrees);
		writeStoredSet(COLLAPSE_STORAGE_KEY, nextProjects);
		writeStoredSet(COLLAPSE_WORKTREE_STORAGE_KEY, nextWorktrees);
	};

	const expandAll = (): void => {
		const next = new Set<string>();
		setCollapsed(next);
		setCollapsedWorktrees(next);
		writeStoredSet(COLLAPSE_STORAGE_KEY, next);
		writeStoredSet(COLLAPSE_WORKTREE_STORAGE_KEY, next);
	};

	const commitRename = async (): Promise<void> => {
		if (!editing) return;
		const title = editing.draft.trim();
		if (title.length === 0) {
			setEditing(null);
			return;
		}
		const folder = folders.find((item) => `folder:${item.id}` === editing.id);
		if (folder) {
			const renamed = sessionFolders.map((item) =>
				item.id === folder.id ? { ...item, name: title } : item,
			);
			setActionError(null);
			try {
				await setSessionFolders(renamed);
				setEditing(null);
			} catch (cause) {
				const reason = cause instanceof Error ? cause.message : String(cause);
				setActionError(`Could not rename folder: ${reason}`);
			}
			return;
		}
		try {
			if (projects.some(({ id }) => id === editing.id))
				await updateProject(editing.id, { name: title });
			else await onRename(editing.id, title);
			setEditing(null);
		} catch (renameError) {
			setEditing({
				...editing,
				error: renameError instanceof Error ? renameError.message : String(renameError),
			});
		}
	};

	const togglePinnedSession = (id: string): void => {
		setPinnedSessionIds(
			pinnedSessionIds.includes(id)
				? pinnedSessionIds.filter((pinnedId) => pinnedId !== id)
				: [id, ...pinnedSessionIds],
		);
	};

	const handleSelect = useCallback(
		(sessionId: string): void => {
			setOpenSessionId(null);
			onSelect(sessionId);
		},
		[onSelect],
	);
	const navigateSession = useCallback(
		(step: -1 | 1, attention: boolean): void => {
			const rows = Array.from(
				sidebarRef.current?.querySelectorAll<HTMLElement>("[data-session-id]") ?? [],
			);
			const drawn = rows.map((row) => row.dataset.sessionId).filter((id): id is string => !!id);
			// The threads a folded project hides come right after its own row. Only attention stops there.
			const hidden = (home: string): string[] =>
				(projectRows.find(({ project }) => projectHome(project) === home)?.sessions ?? [])
					.map(({ id }) => id)
					.filter((id) => !drawn.includes(id));
			const ids = [...new Set(drawn.flatMap((id) => [id, ...hidden(id)]))];
			const current = ids.indexOf(selectedSessionId ?? "");
			let index = current < 0 ? (step > 0 ? 0 : ids.length - 1) : current + step;
			for (; index >= 0 && index < ids.length; index += step) {
				const id = ids[index];
				if (!id) continue;
				if (attention ? !isWaiting(id) && !unseenSessionResults[id] : !drawn.includes(id)) continue;
				handleSelect(id);
				return;
			}
		},
		[handleSelect, isWaiting, projectRows, selectedSessionId, unseenSessionResults],
	);
	useImperativeHandle(navigationRef, () => ({ focusSearch, navigate: navigateSession }));
	useEffect(() => {
		const navigate = (event: KeyboardEvent): void => {
			if (
				event.defaultPrevented ||
				!event.altKey ||
				event.ctrlKey ||
				event.metaKey ||
				event.isComposing ||
				(event.key !== "ArrowUp" && event.key !== "ArrowDown")
			)
				return;
			const target = event.target;
			if (target instanceof HTMLSelectElement) return;
			if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
				if (target.value.length > 0) return;
			} else if (target instanceof HTMLElement && target.isContentEditable && target.textContent)
				return;
			event.preventDefault();
			navigateSession(event.key === "ArrowDown" ? 1 : -1, event.shiftKey);
		};
		window.addEventListener("keydown", navigate);
		return () => window.removeEventListener("keydown", navigate);
	}, [navigateSession]);
	const handleSetSessionArchived = async (sessionId: string, archived: boolean): Promise<void> => {
		setOpenSessionId(null);
		setActionError(null);
		try {
			await onSetSessionArchived(sessionId, archived);
		} catch (cause) {
			const reason = cause instanceof Error ? cause.message : String(cause);
			setActionError(`Could not ${archived ? "archive" : "unarchive"} session: ${reason}`);
		}
	};
	const handleDelete = (sessionId: string, label: string): void => {
		setOpenSessionId(null);
		setActionError(null);
		setConfirmingSession({ id: sessionId, label });
	};

	/** Repositories with nothing to list keep their place, so the moved one goes next to a listed one. */
	const orderRepositories = (listed: readonly string[], moved: string): void => {
		const keys = orderedGroups.map((group) => group.key).filter((key) => key !== moved);
		const at = listed.indexOf(moved);
		const next = listed[at + 1];
		const previous = listed[at - 1];
		const index =
			next !== undefined
				? keys.indexOf(next)
				: previous !== undefined
					? keys.indexOf(previous) + 1
					: keys.length;
		setManualProjectOrder(keys.toSpliced(index, 0, moved));
	};
	const phoneActionSession = phone
		? sessions.find((session) => session.id === openSessionId)
		: undefined;
	const phoneSessionArchived =
		phoneActionSession && archivedSessionIdSet.has(phoneActionSession.id);
	const confirmingSessions = confirmingWorktree
		? sessions.filter((session) => pathBelongsToRoot(session.cwd, confirmingWorktree.worktree.path))
		: [];
	const confirmingRunningSessionIds = new Set(
		confirmingSessions.filter((session) => activity[session.id]).map((session) => session.id),
	);
	const saveFolders = async (next: SessionFolder[]): Promise<void> => {
		setActionError(null);
		try {
			await setSessionFolders(next);
		} catch (cause) {
			const reason = cause instanceof Error ? cause.message : String(cause);
			setActionError(`Could not update folders: ${reason}`);
		}
	};
	const addFolder = (): void => {
		const folder: SessionFolder = {
			id: crypto.randomUUID(),
			name: "New folder",
			experience,
			sessionIds: [],
		};
		setQuery("");
		setDisplayOpen(false);
		setEditing({ id: `folder:${folder.id}`, draft: folder.name });
		void saveFolders([...sessionFolders, folder]);
	};
	const moveSession = async (id: string, target: MoveTarget): Promise<void> => {
		const projectId = projectOf(allProjects, id)?.project.id;
		const targetProject = allProjects.find((project) => `project:${project.id}` === target)?.id;
		if (projectId !== targetProject) {
			setActionError(null);
			try {
				await setSessionProject(id, targetProject ?? null);
			} catch (cause) {
				const reason = cause instanceof Error ? cause.message : String(cause);
				setActionError(`Could not move ${chat ? "chat" : "session"}: ${reason}`);
				return;
			}
		}
		const targetFolder = folders.find((folder) => `folder:${folder.id}` === target)?.id;
		// Read again: another folder change can have been made while the project move ran.
		const latest = useStore.getState().sessionFolders;
		if (latest.find((folder) => folder.sessionIds.includes(id))?.id === targetFolder) return;
		await saveFolders(inFolder(latest, id, target));
	};
	const moveMenus = (id: string): MoveMenu[] => {
		const membership = projectOf(projects, id);
		if (membership && !canLeave(membership)) return [];
		const projectId = membership?.project.id;
		const menu = (
			noun: "folder" | "project",
			icon: ReactNode,
			groups: readonly { id: string; name: string }[],
			current: string | undefined,
		): MoveMenu => ({
			label: `Move to ${noun}`,
			icon,
			choices: [
				...groups
					.filter((group) => group.id !== current)
					.map((group) => ({ target: `${noun}:${group.id}`, label: `Move to ${group.name}` })),
				...(current ? [{ target: null, label: `Remove from ${noun}` }] : []),
			],
		});
		return [
			menu("folder", <SessionFolderGlyph />, folders, folderMembership.get(id)),
			menu("project", <ProjectGlyph />, projects, projectId),
		].filter(({ choices }) => choices.length > 0);
	};
	/** Where a session goes when it leaves its folder or project. */
	const looseKey = (session: SessionSummary) =>
		chat ? RECENT_BUCKET_KEY : repositoryOf(session).key;
	const placesOf = (session: SessionSummary) => {
		const membership = projectOf(projects, session.id);
		const folder = folderMembership.get(session.id);
		const home = looseKey(session);
		const from = membership
			? `project:${membership.project.id}`
			: folder
				? `folder:${folder}`
				: home;
		const stays = membership && !canLeave(membership);
		const others = [
			home,
			...folders.map(({ id }) => `folder:${id}`),
			...projects.map(({ id }) => `project:${id}`),
		];
		return { from, takers: new Set(stays ? [from] : [from, ...others]) };
	};
	const isFolded = (key: string) =>
		!searching && (collapsed.has(key) || (carried?.kind === "group" && carried.folded));
	/** How a group answers to what is dragged. */
	const dragState = (key: string, listed: readonly SessionSummary[]) => {
		if (carried?.kind === "group")
			return { refuses: carried.folded && !carried.order.includes(key) };
		if (!moving?.aimed) return {};
		return {
			takes: moving.target === key && (listedAbove.has(moving.id) || isFolded(key)),
			refuses: !moving.takers.has(key) && !listed.some(({ id }) => id === moving.id),
		};
	};
	const rows: RowContext = {
		projects,
		query: searching ? query : "",
		selectedSessionId,
		unseenSessionResults,
		asks,
		isWaiting,
		isWorking,
		pinnedSessionIds: pinnedSessionIdSet,
		archivedSessionIds: archivedSessionIdSet,
		editing,
		setEditing,
		commitRename,
		onSelect: handleSelect,
		onTogglePin: togglePinnedSession,
		onSetArchived: handleSetSessionArchived,
		onDelete: handleDelete,
		onDeleteProject,
		openSessionId,
		onToggleMenu: (id) => {
			setPhoneMoveMenu(null);
			setOpenSessionId((current) => (current === id ? null : id));
		},
		onCloseMenu: () => setOpenSessionId(null),
		moveMenus,
		onMove: (id, target) => void moveSession(id, target),
		carried: moving,
		onLift: phone || searching ? undefined : drag.liftSession,
	};
	const above = (key: string, listed: readonly SessionSummary[]) => ({
		id: key,
		...dragState(key, listed),
	});
	/* With every session listed further up, a dragged one still needs its repository to land in. */
	const listedRepositories = phone
		? []
		: orderedGroups.filter(
				(group) => group.sessions.length > 0 || moving?.takers.has(group.key) === true,
			);
	const repositories =
		carried?.kind === "group"
			? carried.order.flatMap((key) => listedRepositories.find((group) => group.key === key) ?? [])
			: listedRepositories;
	const showBucket = (key: string) => setExpandedBuckets((current) => new Set([...current, key]));
	const listProps = (key: string) => ({
		collapsed: isFolded(key),
		onToggle: () => toggleCollapsed(key),
		showAll: searching || expandedBuckets.has(key),
		onShowAll: showBucket,
	});

	const newSession = (
		<button
			type="button"
			className={clsx(
				"chat-sidebar__new-session",
				newSessionOpen && !settingsOpen && "chat-sidebar__new-session--open",
			)}
			onClick={onNewSession}
		>
			<NewGlyph />
			<span>{chat ? "New chat" : "New session"}</span>
		</button>
	);
	const newProject = onNewProject ? (
		<Tooltip content="New project" delay={200}>
			<button
				type="button"
				className="chat-sidebar__icon-button"
				aria-label="New project"
				onClick={onNewProject}
			>
				{phone ? <NewGlyph /> : <ProjectGlyph />}
			</button>
		</Tooltip>
	) : null;
	const settings = (
		<Tooltip content="Settings" delay={200}>
			<button
				type="button"
				className="chat-sidebar__icon-button"
				aria-label="Open settings"
				aria-pressed={settingsOpen}
				onClick={onOpenSettings}
			>
				<SettingsGlyph />
			</button>
		</Tooltip>
	);
	const projectGroups = projectRows.map(({ project, sessions: listed, unstarted }) => {
		const key = `project:${project.id}`;
		return (
			<ProjectGroup
				key={project.id}
				rows={rows}
				project={project}
				home={visibleSessions.find(({ id }) => id === projectHome(project))}
				sessions={listed}
				unstarted={unstarted}
				listedAbove={listedAbove.has(projectHome(project))}
				{...listProps(key)}
				{...dragState(key, listed)}
			/>
		);
	});

	return (
		<aside
			ref={sidebarRef}
			id="session-sidebar"
			className={clsx("chat-shell__sidebar", mobileOpen && "chat-shell__sidebar--open")}
		>
			<div className="chat-sidebar__brand">
				<BrandMark />
				<span className="chat-sidebar__brand-name">mica</span>
				<ConnectionMenu
					name={connectionName}
					status={status}
					onManageConnections={onManageConnections}
					onManageDevices={onManageDevices}
				/>
				{phone ? (
					<>
						<button
							type="button"
							className="chat-sidebar__icon-button"
							aria-label="Search"
							aria-pressed={phoneSearchOpen}
							onClick={() => {
								if (!phoneSearchOpen) focusSearch();
								else {
									setQuery("");
									setPhoneSearchOpen(false);
								}
							}}
						>
							<SearchGlyph />
						</button>
						{settings}
					</>
				) : null}
			</div>

			<div className="chat-sidebar__controls">
				{onExperienceChange ? (
					<SegmentedControl
						className="chat-sidebar__experience"
						options={[
							{ value: "chat", label: "Chat" },
							{ value: "code", label: "Code" },
						]}
						value={experience}
						onChange={onExperienceChange}
					/>
				) : null}
				{phone ? null : (
					<div className="chat-sidebar__control-row">
						{newSession}
						{newProject}
					</div>
				)}
				<div
					className="chat-sidebar__control-row chat-sidebar__search-controls"
					data-open={phoneSearchOpen}
				>
					<label className="chat-sidebar__search-row">
						<SearchGlyph />
						<input
							ref={searchInputRef}
							value={query}
							onChange={(event) => {
								setSearchHighlight(null);
								setQuery(event.target.value);
							}}
							onKeyDown={(event) => {
								if (event.nativeEvent.isComposing) return;
								if (
									!event.altKey &&
									!event.ctrlKey &&
									!event.metaKey &&
									!event.shiftKey &&
									(event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter")
								) {
									const found = Array.from(
										sidebarRef.current?.querySelectorAll<HTMLButtonElement>(
											"[data-session-id], .chat-sidebar__transcript-hit",
										) ?? [],
									).filter((row) => !row.closest("details:not([open])"));
									if (found.length === 0) return;
									event.preventDefault();
									const index = searchHighlight ? found.indexOf(searchHighlight) : -1;
									if (event.key === "Enter") {
										(found[index] ?? found[0])?.click();
									} else {
										const next =
											index < 0
												? event.key === "ArrowDown"
													? 0
													: found.length - 1
												: Math.max(
														0,
														Math.min(
															found.length - 1,
															index + (event.key === "ArrowDown" ? 1 : -1),
														),
													);
										setSearchHighlight(found[next] ?? null);
									}
									return;
								}
								if (event.key !== "Escape") return;
								event.preventDefault();
								if (query.length > 0) {
									setSearchHighlight(null);
									setQuery("");
									return;
								}
								setPhoneSearchOpen(false);
								event.currentTarget.blur();
							}}
							placeholder="Search"
							aria-label="Search sessions"
							className="chat-sidebar__search-input"
						/>
					</label>
					<Tooltip content="Display" delay={200}>
						<button
							ref={displayButtonRef}
							type="button"
							className="chat-sidebar__icon-button"
							aria-label="Display"
							aria-expanded={displayOpen}
							onClick={() => setDisplayOpen((open) => !open)}
						>
							<DisplayGlyph />
						</button>
					</Tooltip>
					<Popover
						open={displayOpen}
						anchorRef={displayButtonRef}
						onClose={() => setDisplayOpen(false)}
						placement="bottom-end"
						className="chat-sidebar__display-popover"
					>
						{!chat && !phone ? (
							<>
								<Popover.Section label="Repository order">
									<SegmentedControl
										options={PROJECT_ORDER_OPTIONS}
										value={projectOrder}
										onChange={setProjectOrder}
									/>
								</Popover.Section>
								<Popover.Section label="Group by">
									<SegmentedControl
										options={GROUPING_OPTIONS}
										value={grouping}
										onChange={setGrouping}
									/>
								</Popover.Section>
								<Popover.Divider />
							</>
						) : null}
						<Checkbox
							label="Show archived sessions"
							checked={showArchived}
							onChange={(event) => setShowArchived(event.target.checked)}
						/>
						<button type="button" className="popover__item" onClick={addFolder}>
							New folder
						</button>
						{!chat && !phone ? (
							<>
								<Popover.Divider />
								<button type="button" className="popover__item" onClick={collapseAll}>
									Collapse all
								</button>
								<button type="button" className="popover__item" onClick={expandAll}>
									Expand all
								</button>
							</>
						) : null}
					</Popover>
				</div>
			</div>

			<Reflow
				rootRef={listRef}
				className="chat-sidebar__list"
				view={experience}
				side={chat ? -1 : 1}
				still={searching || !loaded}
				onPlaced={drag.onPlaced}
			>
				{searching && onSearchTranscripts ? (
					<div className="chat-sidebar__transcript-search">
						<button
							type="button"
							className="text-btn"
							onClick={() => setTranscriptSearchEnabled((enabled) => !enabled)}
						>
							{transcriptSearchEnabled ? "Hide transcript results" : "Search transcripts"}
						</button>
						{transcriptLoading ? (
							<p className="chat-sidebar__message">Searching transcripts…</p>
						) : null}
						{transcriptError ? (
							<p className="chat-sidebar__message chat-sidebar__message--error">
								{transcriptError}
							</p>
						) : null}
						{transcriptResults?.state.status === "indexing" ? (
							<p className="chat-sidebar__message">
								Indexing {transcriptResults.state.completed} of {transcriptResults.state.total}{" "}
								sessions…
							</p>
						) : null}
						{transcriptResults?.state.status === "error" ? (
							<p className="chat-sidebar__message chat-sidebar__message--error">
								{transcriptResults.state.message}
							</p>
						) : null}
						{transcriptResults?.state.status === "idle" && transcriptResults.hits.length === 0 ? (
							<p className="chat-sidebar__message">No transcript matches.</p>
						) : null}
						{transcriptResults?.hits
							.filter(
								(hit) =>
									(!chat || hit.role === "user" || hit.role === "assistant") &&
									sessionExperience(
										sessions.find((session) => session.id === hit.anchor.sessionId),
									) === experience,
							)
							.map((hit) => {
								const session = sessions.find((session) => session.id === hit.anchor.sessionId);
								return (
									<TranscriptSearchGroup
										key={`${query}:${hit.anchor.sessionId}:${hit.anchor.entryId}:${hit.anchor.projection}`}
										hit={hit}
										experience={experience}
										label={session ? sessionLabel(session) : hit.anchor.sessionId}
										query={query.trim().slice(0, 512)}
										onSearch={onSearchTranscripts}
										onNavigate={onNavigateAnchor}
									/>
								);
							})}
						{transcriptResults?.cursor ? (
							<button
								type="button"
								className="text-btn"
								disabled={transcriptLoading}
								onClick={async () => {
									const version = transcriptSearchVersion.current;
									setTranscriptLoading(true);
									try {
										const next = await onSearchTranscripts({
											query: query.trim().slice(0, 512),
											cursor: transcriptResults.cursor ?? undefined,
										});
										if (version !== transcriptSearchVersion.current) return;
										setTranscriptResults((held) =>
											held ? { ...next, hits: [...held.hits, ...next.hits] } : next,
										);
									} catch (error) {
										if (version === transcriptSearchVersion.current)
											setTranscriptError(error instanceof Error ? error.message : String(error));
									} finally {
										if (version === transcriptSearchVersion.current) setTranscriptLoading(false);
									}
								}}
							>
								More transcript results
							</button>
						) : null}
					</div>
				) : null}
				{error ? (
					<p className="chat-sidebar__message chat-sidebar__message--error">
						Could not load sessions: {error.message}
					</p>
				) : null}
				{actionError ? (
					<p className="chat-sidebar__message chat-sidebar__message--error">{actionError}</p>
				) : null}

				{!error && !loaded ? <p className="chat-sidebar__message">Loading…</p> : null}

				{!error && loaded && searching && matches.length === 0 && projectRows.length === 0 ? (
					<p className="chat-sidebar__message">
						{chat ? "No matching chats" : "No matching sessions"}
					</p>
				) : null}

				{split.waiting.length > 0 ? (
					<PlainGroup {...above("waiting", split.waiting)} name="Needs you" raised>
						<SessionRows rows={rows} sessions={split.waiting} showPlace />
					</PlainGroup>
				) : null}
				{split.working.length > 0 ? (
					<PlainGroup {...above("working", split.working)} name="Working" raised>
						<SessionRows rows={rows} sessions={split.working} showPlace />
					</PlainGroup>
				) : null}
				{split.pinned.length > 0 ? (
					<PlainGroup {...above("pinned", split.pinned)} name="Pinned">
						<SessionRows rows={rows} sessions={split.pinned} showPlace />
					</PlainGroup>
				) : null}

				{folders.map((folder) => {
					const key = `folder:${folder.id}`;
					const members = split.rest.filter(
						({ id }) => folderMembership.get(id) === folder.id && !projectOf(projects, id),
					);
					if (searching && members.length === 0) return null;
					return (
						<SessionSection
							key={key}
							rows={rows}
							folder
							group={{
								key,
								label: folder.name,
								sessions: byRecency(members),
								modifiedAt: 0,
								createdAt: 0,
							}}
							actions={
								<FolderMenu
									onRename={() => setEditing({ id: key, draft: folder.name })}
									onDelete={() =>
										void saveFolders(sessionFolders.filter((item) => item.id !== folder.id))
									}
								/>
							}
							{...listProps(key)}
							{...dragState(key, members)}
						/>
					);
				})}

				{phone && onNewProject && (!searching || projectRows.length > 0) ? (
					<PlainGroup id="projects" name="Projects" action={newProject}>
						{projectGroups}
					</PlainGroup>
				) : (
					projectGroups
				)}

				{/* Without recent chats, a dragged one still needs a place outside its project. */}
				{chat && (loose.length > 0 || moving?.takers.has(RECENT_BUCKET_KEY)) ? (
					<PlainGroup id={RECENT_BUCKET_KEY} name="Recent" {...dragState(RECENT_BUCKET_KEY, loose)}>
						<SessionRows rows={rows} sessions={loose} />
					</PlainGroup>
				) : null}
				{!chat && phone && loose.length > 0 ? (
					<PlainGroup id="earlier" name="Earlier">
						<SessionRows
							rows={rows}
							sessions={loose}
							showPlace
							limit={EARLIER_SESSION_COUNT}
							showAll={searching || expandedBuckets.has(RECENT_BUCKET_KEY)}
							bucket={RECENT_BUCKET_KEY}
							onShowAll={showBucket}
						/>
					</PlainGroup>
				) : null}

				<div ref={repositoriesRef} className="chat-sidebar__repositories">
					{repositories.map((group) => {
						const listing = listings[group.key];
						return (
							<SessionSection
								key={group.key}
								rows={rows}
								group={group}
								worktrees={
									grouping === "by-worktree" && listing?.status === "repo"
										? groupSessionsByWorktree(group.sessions, listing.worktrees, sessions)
										: undefined
								}
								{...listProps(group.key)}
								collapsedWorktrees={collapsedWorktrees}
								onToggleWorktree={toggleWorktreeCollapsed}
								expandedBuckets={expandedBuckets}
								actions={
									group.pc || !group.key ? undefined : (
										<RepositoryMenu
											path={group.key}
											onNewSessionHere={onNewSessionHere}
											onChanged={() =>
												Promise.allSettled([requestCheckouts(group.key, true), onRefreshSessions()])
											}
										/>
									)
								}
								onNewSessionHere={onNewSessionHere}
								onDeleteWorktree={(worktree) => {
									if (worktree.isPrimary || listing?.status !== "repo") return;
									setConfirmingWorktree({
										cwd: listing.repoRoot,
										projectKey: group.key,
										worktree,
									});
								}}
								held={carried?.kind === "group" && carried.held && carried.key === group.key}
								onLift={
									projectOrder === "manual" && !searching
										? (event) =>
												drag.liftGroup(
													event,
													group.key,
													repositories.map(({ key }) => key),
												)
										: undefined
								}
								{...dragState(group.key, group.sessions)}
							/>
						);
					})}
				</div>

				{!chat && skippedProjects > 0 ? (
					<p className="chat-sidebar__message chat-sidebar__message--warning">
						{skippedProjects} repository folder{skippedProjects === 1 ? "" : "s"} could not be read,
						so this list may be incomplete.
					</p>
				) : null}
			</Reflow>

			<ServerUpdateOffer onShow={onOpenSettings} />
			{phone ? (
				newSession
			) : (
				<div className="chat-sidebar__footer">
					<SegmentedControl
						options={[
							{ value: "light", label: "Light" },
							{ value: "dark", label: "Dark" },
						]}
						value={mode}
						onChange={onSetMode}
					/>
					{settings}
				</div>
			)}

			{phoneActionSession ? (
				<Sheet open onClose={() => setOpenSessionId(null)} title={sessionLabel(phoneActionSession)}>
					<SheetRow
						icon={<PinGlyph />}
						onClick={() => {
							setOpenSessionId(null);
							togglePinnedSession(phoneActionSession.id);
						}}
					>
						{pinnedSessionIdSet.has(phoneActionSession.id) ? "Unpin" : "Pin"}
					</SheetRow>
					{moveMenus(phoneActionSession.id).map(({ label, icon, choices }) =>
						phoneMoveMenu === label ? (
							choices.map((choice) => (
								<SheetRow
									key={choice.target ?? "remove"}
									icon={icon}
									onClick={() => {
										void moveSession(phoneActionSession.id, choice.target);
										setPhoneMoveMenu(null);
										setOpenSessionId(null);
									}}
								>
									{choice.label}
								</SheetRow>
							))
						) : (
							<SheetRow key={label} icon={icon} onClick={() => setPhoneMoveMenu(label)}>
								{label}
							</SheetRow>
						),
					)}
					<SheetRow
						icon={<EditGlyph />}
						onClick={() => {
							setOpenSessionId(null);
							setEditing({ id: phoneActionSession.id, draft: phoneActionSession.title ?? "" });
						}}
					>
						Rename
					</SheetRow>
					<SheetRow
						icon={<ArchiveGlyph />}
						onClick={() =>
							void handleSetSessionArchived(phoneActionSession.id, !phoneSessionArchived)
						}
					>
						{phoneSessionArchived ? "Unarchive" : "Archive"}
					</SheetRow>
					<SheetSeparator />
					<SheetRow
						icon={<DeleteGlyph />}
						destructive
						onClick={() => handleDelete(phoneActionSession.id, sessionLabel(phoneActionSession))}
					>
						Delete
					</SheetRow>
				</Sheet>
			) : null}
			{confirmingWorktree ? (
				<DeleteWorktreeDialog
					worktree={confirmingWorktree.worktree}
					sessions={confirmingSessions}
					runningSessionIds={confirmingRunningSessionIds}
					onFetchChanges={onFetchChanges}
					onDelete={async (
						deleteLocalBranch,
						deleteUpstreamBranch,
						forceDeleteLocalBranch,
						forceDeleteWorktree,
					) => {
						const target = confirmingWorktree;
						const outcome = await onDeleteWorktree(
							target.cwd,
							target.worktree.path,
							deleteLocalBranch,
							deleteUpstreamBranch,
							forceDeleteLocalBranch,
							forceDeleteWorktree,
						);
						if (outcome.status === "deleted") {
							setConfirmingWorktree(null);
							await Promise.allSettled([
								requestCheckouts(target.projectKey, true),
								onRefreshSessions(),
							]);
						}
						return outcome;
					}}
					onSelectSession={handleSelect}
					onNewSessionHere={onNewSessionHere}
					onClose={() => setConfirmingWorktree(null)}
				/>
			) : null}
			{confirmingSession ? (
				<ConfirmDialog
					title="Delete this session?"
					label={confirmingSession.label}
					action="Delete"
					busyAction="Deleting…"
					onConfirm={() => onDeleteSession(confirmingSession.id)}
					onClose={() => setConfirmingSession(null)}
				/>
			) : null}
		</aside>
	);
});

function TranscriptSearchGroup({
	hit,
	experience,
	label,
	query,
	onSearch,
	onNavigate,
}: {
	hit: TranscriptSearchResult["hits"][number];
	experience: SessionExperience;
	label: string;
	query: string;
	onSearch: NonNullable<Props["onSearchTranscripts"]>;
	onNavigate: Props["onNavigateAnchor"];
}) {
	const [result, setResult] = useState<TranscriptSearchResult | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	async function loadMore() {
		setLoading(true);
		setError(null);
		try {
			const next = await onSearch({
				query,
				sessionId: hit.anchor.sessionId,
				cursor: result?.cursor ?? undefined,
			});
			setResult((held) => (held ? { ...next, hits: [...held.hits, ...next.hits] } : next));
		} catch (error) {
			setError(error instanceof Error ? error.message : String(error));
		} finally {
			setLoading(false);
		}
	}
	const snippet = (item: typeof hit) => (
		<>
			{item.role === "toolResult" ? (
				<small className="chat-sidebar__transcript-label">Tool output</small>
			) : null}
			<span>{item.snippet}</span>
		</>
	);
	return (
		<div>
			<button
				type="button"
				className="chat-sidebar__transcript-hit"
				onClick={() => onNavigate?.(hit.anchor)}
			>
				<strong>{label}</strong>
				{snippet(hit)}
			</button>
			{hit.matchCount && hit.matchCount > 1 ? (
				<details
					onToggle={(event) => {
						if (event.currentTarget.open && !result && !loading) void loadMore();
					}}
				>
					<summary className="text-btn">{hit.matchCount} matches</summary>
					{result?.hits
						.filter(
							(item) => experience !== "chat" || item.role === "user" || item.role === "assistant",
						)
						.map((item) => (
							<button
								key={`${item.anchor.entryId}:${item.anchor.projection}`}
								type="button"
								className="chat-sidebar__transcript-hit"
								onClick={() => onNavigate?.(item.anchor)}
							>
								{snippet(item)}
							</button>
						))}
					{loading ? <p className="chat-sidebar__message">Searching transcripts…</p> : null}
					{error ? (
						<p className="chat-sidebar__message chat-sidebar__message--error">{error}</p>
					) : null}
					{result?.cursor || error ? (
						<button type="button" className="text-btn" disabled={loading} onClick={loadMore}>
							{error ? "Retry transcript results" : "More transcript results"}
						</button>
					) : null}
				</details>
			) : null}
		</div>
	);
}
