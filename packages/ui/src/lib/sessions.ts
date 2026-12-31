/**
 * Session list helpers.
 *
 * Ported from OpenChamber's `packages/ui/src/apps/MobileSessionsSheet.tsx` (MIT, see
 * NOTICE). Its mobile sheet solves the same problem as this sidebar at a comparable
 * size — the desktop sidebar there is ~250KB across 30 files, which mica does not
 * need — so these are adapted rather than re-derived.
 *
 * Adapted, not copied verbatim: mica's `SessionSummary` carries a plain `cwd`
 * string where OpenChamber threads a `Session` object with project and worktree
 * metadata, so the shapes differ even where the logic does not.
 */
import type { CheckoutWorktree, ExecutionTarget, SessionSummary } from "@mica/protocol";

/**
 * A path in a form two paths can be compared in.
 *
 * Windows separators and trailing slashes both make the same directory look like two,
 * which would split one project into two groups.
 */
export function normalizePath(value: string | null | undefined): string {
	return (value || "").replace(/\\/gu, "/").replace(/\/+$/gu, "");
}

/**
 * What to call a project in a group header.
 *
 * The last path segment, with separators turned into spaces — `my-api_v2` reads better
 * as "my api v2" in a narrow sidebar. Falls back to the whole path when there is no
 * segment to take, so a root directory still gets a name.
 */
export function projectLabel(path: string | null | undefined, segmentCount = 1): string {
	const normalized = normalizePath(path);
	if (!normalized) return "";
	const segments = normalized.split("/").filter(Boolean);
	const taken = segments.slice(-Math.max(1, segmentCount));
	return taken.length > 0 ? taken.join("/").replace(/[-_]/gu, " ") : normalized;
}

/**
 * Whether a path sits inside a root.
 *
 * Guarded by a separator so `/srv/ui-secrets` does not read as being under `/srv/ui` —
 * the same trap the static asset server has to avoid, for the same reason.
 */
export function pathBelongsToRoot(path: string, root: string): boolean {
	const normalizedPath = normalizePath(path);
	const normalizedRoot = normalizePath(root);
	if (!normalizedPath || !normalizedRoot) return false;
	return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

/**
 * A short, stable age.
 *
 * Switches to a date after a week, because the previous version counted days forever
 * and a session from last year read as "312d ago" — technically true and useless. The
 * short forms are unsuffixed (`5m`, not `5m ago`) so they fit a narrow column.
 *
 * `now` is injected so the boundaries can be tested without waiting for a clock.
 */
export function formatRelativeShort(timestamp: number, now: number = Date.now()): string {
	if (!Number.isFinite(timestamp) || timestamp <= 0) return "";

	const diffMs = now - timestamp;
	// A clock skew or a file written "in the future" should read as recent, not blank.
	if (diffMs < 60_000) return "now";

	const minutes = Math.floor(diffMs / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	if (days < 7) return `${days}d`;

	return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(
		new Date(timestamp),
	);
}

/**
 * Whether a session matches what was typed in the search box.
 *
 * A plain substring over the things a person actually remembers about a session: what
 * it was called, where it ran, and what it opened with. Deliberately not fuzzy —
 * fuzzy matching on 57 sessions surfaces confident nonsense, and the list is small
 * enough that substring is enough.
 *
 * The id is included so a session can be found by a value pasted from a log or a URL.
 */
export function sessionMatchesQuery(session: SessionSummary, query: string): boolean {
	const needle = query.trim().toLowerCase();
	if (needle.length === 0) return true;

	const haystack = [
		session.title ?? "",
		session.preview ?? "",
		session.id,
		session.cwd,
		projectLabel(session.cwd),
	]
		.join(" ")
		.toLowerCase();

	return haystack.includes(needle);
}

/**
 * What to call a session.
 *
 * omp supplies a title for new sessions. The preview fallback keeps sessions created
 * before titling readable, and the final label is deliberately quiet.
 *
 * Shared so the sidebar and a notification call the same session the same thing.
 */
export function sessionLabel(session: SessionSummary): string {
	if (session.title) return session.title;
	const preview = session.preview?.trim();
	if (preview) return preview;
	return "empty session";
}

/** The sessions, latest first, in an order that is the same on every render. */
export function byRecency(sessions: readonly SessionSummary[]): SessionSummary[] {
	return [...sessions].sort(
		(a, b) =>
			b.modifiedAt - a.modifiedAt ||
			b.createdAt - a.createdAt ||
			(a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
	);
}

/**
 * Give every session one place in the sidebar: waiting on the user, working, pinned, or the
 * rest, which is listed where it belongs.
 *
 * Working sessions are written to all the time, so ordering the first two by activity would
 * swap their rows under the pointer. They keep the order they were created in.
 */
export function splitSessions(
	sessions: readonly SessionSummary[],
	isWaiting: (id: string) => boolean,
	isWorking: (id: string) => boolean,
	pinnedIds: readonly string[],
): Record<"waiting" | "working" | "pinned" | "rest", SessionSummary[]> {
	const newest = (a: SessionSummary, b: SessionSummary): number =>
		b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1);
	const waiting = sessions.filter(({ id }) => isWaiting(id)).sort(newest);
	const working = sessions.filter(({ id }) => !isWaiting(id) && isWorking(id)).sort(newest);
	const settled = sessions.filter(({ id }) => !isWaiting(id) && !isWorking(id));
	return {
		waiting,
		working,
		pinned: pinnedIds.flatMap((id) => settled.find((session) => session.id === id) ?? []),
		rest: settled.filter(({ id }) => !pinnedIds.includes(id)),
	};
}

/**
 * What to call a session on its own, away from the list.
 *
 * `sessionLabel` says "empty session" for a chat omp has not titled yet, which reads
 * fine in a sidebar full of other sessions and says nothing at all as the whole title
 * of a notification. The project it runs in is the next best name, and it is one a
 * person recognises.
 */
export function sessionNoticeName(session: SessionSummary | undefined): string {
	if (!session) return "a session";
	if (session.title) return session.title;
	const preview = session.preview?.trim();
	if (preview) return preview;
	const project = projectLabel(session.repoRoot ?? session.cwd).trim();
	return project.length > 0 ? project : "a session";
}

export type SessionGroup = {
	/** Normalized `cwd`, and the key collapse state is stored under. */
	key: string;
	label: string;
	sessions: SessionSummary[];
	/** Set when the group is one paired PC: its key is not a directory on the server. */
	pc?: ExecutionTarget;
	/** Newest `modifiedAt` in the group, which is what groups are ordered by. */
	modifiedAt: number;
	/** Newest `createdAt` in the group. */
	createdAt: number;
};

/** Where sessions with no working directory go. Old sessions predate omp recording it. */
export const UNKNOWN_PROJECT_KEY = "";
const UNKNOWN_PROJECT_LABEL = "Unknown repository";

type Workplace = Pick<SessionSummary, "cwd" | "repoRoot"> & {
	target?: Pick<ExecutionTarget, "deviceId" | "deviceName">;
};

/** The repository a session belongs to, its folder without one, or the PC it runs on. */
export function repositoryOf(session: Workplace): { key: string; label: string } {
	// A PC session's cwd is a scratch folder on the server; the machine is what it belongs to.
	if (session.target)
		return { key: `pc:${session.target.deviceId}`, label: session.target.deviceName };
	const key = normalizePath(session.repoRoot || session.cwd);
	return { key, label: key === UNKNOWN_PROJECT_KEY ? UNKNOWN_PROJECT_LABEL : projectLabel(key) };
}

/**
 * Group sessions by the repository they belong to, or by directory when there is none.
 *
 * Grouping on `cwd` alone put every git worktree of one repo in its own group, so
 * working across three worktrees produced three unrelated-looking projects. The server
 * resolves each session's repository from git's own records, and that is what groups
 * them here; a worktree keeps its name on the session row instead.
 *
 * Groups are ordered by their most recent session rather than alphabetically, so what
 * you touched last is at the top — the ordering the flat list already had, lifted a
 * level. Sessions inside a group keep the same rule.
 *
 * Sessions with no `cwd` are collected rather than dropped: an old session with no
 * recorded directory is still a session you may want to open.
 */
export function groupSessionsByProject(sessions: readonly SessionSummary[]): SessionGroup[] {
	const groups = new Map<string, SessionGroup>();

	for (const session of sessions) {
		const { key, label } = repositoryOf(session);
		const existing = groups.get(key);
		if (existing) {
			existing.sessions.push(session);
			existing.modifiedAt = Math.max(existing.modifiedAt, session.modifiedAt);
			existing.createdAt = Math.max(existing.createdAt, session.createdAt);
			continue;
		}
		groups.set(key, {
			key,
			label,
			...(session.target ? { pc: session.target } : {}),
			sessions: [session],
			modifiedAt: session.modifiedAt,
			createdAt: session.createdAt,
		});
	}

	const ordered = [...groups.values()];
	disambiguate(ordered.filter((group) => !group.pc));
	for (const group of ordered) {
		group.sessions.sort((a, b) => b.modifiedAt - a.modifiedAt);
	}
	return ordered.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export type ProjectOrder = "manual" | "alphabetic" | "newest" | "recent";

/** Return project groups in the selected display order without changing the input. */
export function orderProjectGroups(
	groups: readonly SessionGroup[],
	order: ProjectOrder,
	manualOrder: readonly string[],
): SessionGroup[] {
	const ordered = [...groups];
	if (order === "alphabetic") {
		return ordered.sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
	}
	if (order === "newest") {
		return ordered.sort((a, b) => b.createdAt - a.createdAt || b.modifiedAt - a.modifiedAt);
	}
	if (order === "manual" && manualOrder.length > 0) {
		const position = new Map(manualOrder.map((key, index) => [key, index]));
		return ordered.sort((a, b) => {
			const aPosition = position.get(a.key);
			const bPosition = position.get(b.key);
			if (aPosition !== undefined && bPosition !== undefined) return aPosition - bPosition;
			if (aPosition !== undefined) return -1;
			if (bPosition !== undefined) return 1;
			return b.modifiedAt - a.modifiedAt;
		});
	}
	return ordered.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

export type WorktreeSessionGroup = {
	key: string;
	label: string;
	path: string;
	sessions: SessionSummary[];
	modifiedAt: number;
	worktree?: CheckoutWorktree;
};

/**
 * Group project sessions by checkout and seed rows for worktrees with no sessions.
 *
 * The longest matching path wins. Linked worktrees commonly sit below the main checkout,
 * so testing the main checkout first would put every linked session in the wrong group.
 *
 * `allSessions` includes those listed elsewhere, such as archived ones: a main checkout
 * that has any keeps its place at the top.
 */
export function groupSessionsByWorktree(
	sessions: readonly SessionSummary[],
	worktrees: readonly CheckoutWorktree[],
	allSessions: readonly SessionSummary[] = sessions,
): WorktreeSessionGroup[] {
	const groups = new Map<string, WorktreeSessionGroup>();
	const worktreesByDepth = [...worktrees].sort((a, b) => b.path.length - a.path.length);
	const worktreeOf = (session: SessionSummary): CheckoutWorktree | undefined =>
		worktreesByDepth.find((worktree) => pathBelongsToRoot(session.cwd, worktree.path));

	for (const worktree of worktrees) {
		const key = normalizePath(worktree.path);
		groups.set(key, {
			key,
			label: worktree.name,
			path: worktree.path,
			sessions: [],
			modifiedAt: 0,
			worktree,
		});
	}

	for (const session of sessions) {
		const matched = worktreeOf(session);
		const fallbackKey = session.worktree
			? `${normalizePath(session.repoRoot || session.cwd)}::${session.worktree}`
			: normalizePath(session.repoRoot || session.cwd);
		const key = matched ? normalizePath(matched.path) : fallbackKey;
		const existing = groups.get(key);
		if (existing) {
			existing.sessions.push(session);
			existing.modifiedAt = Math.max(existing.modifiedAt, session.modifiedAt);
			continue;
		}
		groups.set(key, {
			key,
			label: matched?.name ?? session.worktree ?? "Main worktree",
			path: matched?.path ?? session.cwd,
			sessions: [session],
			modifiedAt: session.modifiedAt,
			...(matched ? { worktree: matched } : {}),
		});
	}

	for (const group of groups.values()) {
		group.sessions.sort((a, b) => b.modifiedAt - a.modifiedAt);
	}
	const isActive = ({ sessions: shown, worktree }: WorktreeSessionGroup): boolean =>
		shown.length > 0 ||
		(worktree?.isPrimary === true &&
			allSessions.some((session) => worktreeOf(session) === worktree));
	const active: WorktreeSessionGroup[] = [];
	const empty: WorktreeSessionGroup[] = [];
	for (const group of groups.values()) (isActive(group) ? active : empty).push(group);
	const primaryFirst = (a: WorktreeSessionGroup, b: WorktreeSessionGroup): number =>
		Number(Boolean(b.worktree?.isPrimary)) - Number(Boolean(a.worktree?.isPrimary));
	const stableLabel = (a: WorktreeSessionGroup, b: WorktreeSessionGroup): number =>
		a.label.localeCompare(b.label) || a.path.localeCompare(b.path) || a.key.localeCompare(b.key);
	const branchLabel = (group: WorktreeSessionGroup): string =>
		group.worktree?.branch ?? group.worktree?.name ?? group.label;

	active.sort((a, b) => primaryFirst(a, b) || b.modifiedAt - a.modifiedAt || stableLabel(a, b));
	empty.sort(
		(a, b) =>
			primaryFirst(a, b) || branchLabel(a).localeCompare(branchLabel(b)) || stableLabel(a, b),
	);
	return [...active, ...empty];
}

/**
 * Make sure no two groups read as the same place.
 *
 * A label is the last path segment, so `.../acme-mono/apps/dashboard` and
 * `.../other/dashboard` both come out as "dashboard". Two identical headers over different
 * projects is worse than a long name: there is nothing to pick between them, and
 * clicking the wrong one is silent.
 *
 * Only ambiguous labels grow, and only by as much as it takes — one parent segment at a
 * time, until they differ or the paths run out. Every other group keeps its short name.
 */
function disambiguate(groups: SessionGroup[]): SessionGroup[] {
	const byLabel = new Map<string, SessionGroup[]>();
	for (const group of groups) {
		const held = byLabel.get(group.label);
		if (held) held.push(group);
		else byLabel.set(group.label, [group]);
	}

	for (const clashing of byLabel.values()) {
		if (clashing.length < 2) continue;

		const segments = new Map(
			clashing.map((group) => [group, normalizePath(group.key).split("/").filter(Boolean)]),
		);
		for (let depth = 2; depth <= 4; depth += 1) {
			for (const group of clashing) {
				group.label = projectLabel((segments.get(group) ?? []).slice(-depth).join("/"), depth);
			}
			const labels = new Set(clashing.map((group) => group.label));
			if (labels.size === clashing.length) break;
		}
	}

	return groups;
}
