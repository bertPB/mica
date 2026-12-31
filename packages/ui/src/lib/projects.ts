import {
	type ChatProject,
	type CodeProject,
	folderKey,
	type GitHubDetails,
	type GitHubRef,
	gitHubRefUrl,
	type PcHost,
	type Project,
	type ProjectFolder,
	type ProjectThread,
	type SessionSummary,
	WindowsPathSchema,
} from "@mica/protocol";

export type ThreadGroup = "waiting" | "review" | "working" | "queued" | "done";

/** In the order they are shown: what needs the user first. */
export const THREAD_GROUPS: readonly { id: ThreadGroup; label: string }[] = [
	{ id: "waiting", label: "Waiting on you" },
	{ id: "review", label: "Ready for review" },
	{ id: "working", label: "Working" },
	{ id: "queued", label: "Queued" },
	{ id: "done", label: "Done" },
];

/** A thread with what its session and pull request add to it. */
export type ThreadEntry = {
	thread: ProjectThread;
	group: ThreadGroup;
	session?: SessionSummary;
	pull?: GitHubRef;
};

export type ProjectMembership = { project: Project; thread?: ProjectThread };

/** `id` is a session, or a project itself, which stands in for one on a project's page. */
export function projectOf(
	projects: readonly Project[],
	id: string | null | undefined,
): ProjectMembership | undefined {
	if (!id) return undefined;
	for (const project of projects) {
		if (project.id === id) return { project };
		if (project.experience === "chat") {
			if (project.sessionIds.includes(id)) return { project };
			continue;
		}
		if (project.coordinatorSessionId === id) return { project };
		const thread = project.threads.find((candidate) => candidate.sessionId === id);
		if (thread) return { project, thread };
	}
	return undefined;
}

/** A coordinator and the threads it started stay in their project. */
export const canLeave = ({ project, thread }: ProjectMembership): boolean =>
	project.experience === "chat" || thread?.added === true;

/**
 * What a project opens on, and the id its artifacts are listed under: the coordinator in
 * Code, the project's own page in Chat.
 */
export const projectHome = (project: Project): string =>
	project.experience === "chat" ? project.id : project.coordinatorSessionId;

/** Where the coordinator runs, none when all of the project's folders are on a PC. */
export const serverFolder = (project: CodeProject): string | undefined =>
	project.repositories.find((folder) => typeof folder === "string");

export const folderPath = (folder: ProjectFolder): string =>
	typeof folder === "string" ? folder : folder.cwd;

export type FolderPlace = {
	/** The PC the folders are on, absent for the server. */
	host?: PcHost;
	folders: ProjectFolder[];
};

/**
 * Folders that can still be added to a project, the server's first and then those of each PC
 * that takes work. A path typed in full leads, and anything typed narrows the rest.
 */
export function folderPlaces(
	sessions: readonly SessionSummary[],
	hosts: readonly PcHost[],
	added: readonly ProjectFolder[],
	typed: string,
): FolderPlace[] {
	const recent = sessions.toSorted((a, b) => b.modifiedAt - a.modifiedAt);
	const taken = new Set(added.map(folderKey));
	const offer = (folders: ProjectFolder[]): ProjectFolder[] =>
		[...new Map(folders.map((folder) => [folderKey(folder), folder])).values()].filter(
			(folder) =>
				!taken.has(folderKey(folder)) &&
				folderPath(folder).toLowerCase().includes(typed.toLowerCase()),
		);
	return [
		{
			folders: offer([
				...(typed.startsWith("/") ? [typed] : []),
				...recent.flatMap(({ target, repoRoot }) => (!target && repoRoot) || []),
			]),
		},
		...hosts
			.filter(({ allowed }) => allowed)
			.map((host) => ({
				host,
				folders: offer(
					[
						...(WindowsPathSchema.safeParse(typed).success ? [typed] : []),
						...recent.flatMap(({ target }) =>
							// The worktrees that threads work in belong to a folder that is here itself.
							target?.deviceId === host.deviceId && !/[\\/]\.worktrees[\\/]/.test(target.cwd)
								? target.cwd
								: [],
						),
						...host.roots,
					].map((cwd) => ({
						kind: "pc",
						deviceId: host.deviceId,
						deviceName: host.name,
						cwd,
					})),
				),
			})),
	];
}

/** Chat projects, the one with the newest conversation first. */
export function byLastUse(
	projects: readonly ChatProject[],
	sessions: readonly SessionSummary[],
): ChatProject[] {
	const modified = new Map(sessions.map((session) => [session.id, session.modifiedAt]));
	const lastUse = (project: ChatProject): number =>
		Math.max(project.createdAt, ...project.sessionIds.map((id) => modified.get(id) ?? 0));
	return [...projects].sort((a, b) => lastUse(b) - lastUse(a));
}

/** Whether results for `id` still have a place on screen. A project's page selects no session. */
export const isOpen = (
	app: { selectedSessionId: string | null; projects: readonly Project[] },
	id: string,
): boolean => app.selectedSessionId === id || app.projects.some((project) => project.id === id);

export function threadEntry(
	thread: ProjectThread,
	sessions: readonly SessionSummary[],
	github: Readonly<Record<string, GitHubDetails>>,
): ThreadEntry {
	const session = thread.sessionId
		? sessions.find((candidate) => candidate.id === thread.sessionId)
		: undefined;
	const pulls = session?.githubLinks?.filter((ref) => ref.kind === "pull") ?? [];
	const open = pulls.find((ref) => {
		const state = github[gitHubRefUrl(ref)]?.state;
		return state === "open" || state === "draft";
	});
	const pull = open ?? pulls[0];
	return {
		thread,
		group: thread.state === "idle" ? (open ? "review" : "done") : thread.state,
		...(session ? { session } : {}),
		...(pull ? { pull } : {}),
	};
}

/** Every thread of a project, what needs the user first and the newest first within that. */
export function threadEntries(
	project: CodeProject,
	sessions: readonly SessionSummary[],
	github: Readonly<Record<string, GitHubDetails>>,
): ThreadEntry[] {
	const entries = project.threads.map((thread) => threadEntry(thread, sessions, github));
	return THREAD_GROUPS.flatMap(({ id }) =>
		entries
			.filter((entry) => entry.group === id)
			.sort((a, b) => b.thread.createdAt - a.thread.createdAt),
	);
}

export const threadsOf = (project: Project): ProjectThread[] =>
	project.experience === "chat" ? [] : project.threads;

export const waitingCount = (project: Project): number =>
	threadsOf(project).filter((thread) => thread.state === "waiting").length;
