import { describe, expect, test } from "bun:test";
import type {
	CheckoutWorktree,
	CodeProject,
	PendingAsk,
	Project,
	SessionExperience,
	SessionFolder,
	SessionResult,
	SessionSummary,
} from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorktreeSessionGroup } from "../lib/sessions.ts";
import { useSidebarPreferences } from "../lib/sidebar-preferences.ts";
import { filterArchivedSessions, SessionSidebar } from "./SessionSidebar.tsx";
import { ProjectGroup, SessionSection } from "./session-sidebar/SessionGroups.tsx";
import { type RowContext, rowActions } from "./session-sidebar/SessionRows.tsx";

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id: "session-1",
		path: "/tmp/scratch/.mica/sessions/session-1.jsonl",
		cwd: "/tmp/scratch",
		title: "Draft the migration",
		createdAt: 1,
		modifiedAt: 2,
		messageCount: 1,
		sizeBytes: 1,
		...overrides,
	};
}

function bucket(
	branch: string,
	sessions: SessionSummary[],
	worktree: Partial<CheckoutWorktree> = {},
): WorktreeSessionGroup {
	const path = `/tmp/${branch}`;
	return {
		key: path,
		label: branch,
		path,
		sessions,
		modifiedAt: 2,
		worktree: { name: branch, path, branch, isPrimary: false, isCurrent: false, ...worktree },
	};
}

const rowContext = (overrides: Partial<RowContext> = {}): RowContext => ({
	projects: [],
	query: "",
	selectedSessionId: null,
	unseenSessionResults: {},
	asks: {},
	isWaiting: () => false,
	isWorking: () => false,
	pinnedSessionIds: new Set(),
	archivedSessionIds: new Set(),
	editing: null,
	setEditing: () => undefined,
	commitRename: async () => undefined,
	onSelect: () => undefined,
	onTogglePin: () => undefined,
	onSetArchived: () => undefined,
	onDelete: () => undefined,
	openSessionId: null,
	onToggleMenu: () => undefined,
	onCloseMenu: () => undefined,
	moveMenus: () => [],
	onMove: () => undefined,
	carried: null,
	...overrides,
});

function renderSection(props: {
	sessions: SessionSummary[];
	worktrees?: WorktreeSessionGroup[];
	collapsedWorktrees?: string[];
	archivedSessionIds?: string[];
	pinnedSessionIds?: string[];
	unseenSessionResults?: Record<string, SessionResult>;
	collapsed?: boolean;
	showAll?: boolean;
}): string {
	return renderToStaticMarkup(
		<SessionSection
			rows={rowContext({
				unseenSessionResults: props.unseenSessionResults ?? {},
				pinnedSessionIds: new Set(props.pinnedSessionIds),
				archivedSessionIds: new Set(props.archivedSessionIds),
			})}
			group={{
				key: "/tmp/scratch",
				label: "scratch",
				sessions: props.sessions,
				modifiedAt: 2,
				createdAt: 1,
			}}
			worktrees={props.worktrees}
			collapsedWorktrees={new Set(props.collapsedWorktrees)}
			collapsed={props.collapsed ?? false}
			onToggle={() => undefined}
			showAll={props.showAll ?? true}
			onShowAll={() => undefined}
		/>,
	);
}

function renderSidebar(props: {
	sessions: SessionSummary[];
	archivedSessionIds?: string[];
	sessionFolders?: SessionFolder[];
	projects?: Project[];
	experience?: SessionExperience;
	activity?: Record<string, boolean>;
	awaiting?: Record<string, boolean>;
	asks?: Record<string, PendingAsk>;
}): string {
	return renderToStaticMarkup(
		<SessionSidebar
			experience={props.experience}
			sessions={props.sessions}
			archivedSessionIds={props.archivedSessionIds ?? []}
			sessionFolders={props.sessionFolders ?? []}
			setSessionFolders={async () => undefined}
			projects={props.projects ?? []}
			onNewProject={() => undefined}
			selectedSessionId={null}
			activity={props.activity ?? {}}
			awaiting={props.awaiting ?? {}}
			asks={props.asks ?? {}}
			unseenSessionResults={{}}
			loaded
			error={null}
			skippedProjects={0}
			mobileOpen={false}
			onSelect={() => undefined}
			onNewSession={() => undefined}
			onNewSessionHere={() => undefined}
			onOpenSettings={() => undefined}
			mode="light"
			onSetMode={() => undefined}
			status="open"
			onSetSessionArchived={async () => undefined}
			onDeleteSession={async () => undefined}
			onRename={async () => undefined}
			onListCheckouts={async () => undefined as never}
			onFetchChanges={async () => undefined as never}
			onDeleteWorktree={async () => undefined as never}
			onRefreshSessions={async () => undefined}
		/>,
	);
}

function withPinned<T>(ids: string[], run: () => T): T {
	const preferences = useSidebarPreferences.getInitialState();
	const previous = preferences.pinnedSessionIds;
	try {
		preferences.pinnedSessionIds = ids;
		return run();
	} finally {
		preferences.pinnedSessionIds = previous;
	}
}

const listed = (markup: string) =>
	[...markup.matchAll(/data-session-id="([^"]+)"/g)].map((match) => match[1]);

describe("a repository's sessions", () => {
	/*
	 * The three ways a repository ends up with no worktrees to draw: a folder with no git in
	 * it, a listing that has not arrived yet, and a listing that failed. All three used to
	 * leave the body empty under a header that still counted the sessions.
	 */
	test("are one flat list when there are no worktrees to group by", () => {
		expect(listed(renderSection({ sessions: [session()], worktrees: [] }))).toEqual(["session-1"]);
	});

	test("sit under their worktrees, with the primary one kept and other empty ones dropped", () => {
		const markup = renderSection({
			sessions: [session()],
			worktrees: [
				bucket("feature", [session()]),
				bucket("main", [], { isPrimary: true }),
				bucket("stale", []),
			],
		});
		expect(markup).toContain(">feature<");
		expect(markup).toContain(">main<");
		expect(markup).not.toContain("stale");
		expect(listed(markup)).toEqual(["session-1"]);
	});

	test("are counted by a header that folds them away, and only then", () => {
		const count = '<span class="chat-sidebar__group-count">1</span>';
		expect(renderSection({ sessions: [session()] })).not.toContain(count);
		expect(renderSection({ sessions: [session()], collapsed: true })).toContain(count);

		const folded = renderSection({
			sessions: [session()],
			worktrees: [bucket("feature", [session()])],
			collapsedWorktrees: ["/tmp/scratch::/tmp/feature"],
		});
		expect(folded).toContain(count);
		expect(listed(folded)).toEqual([]);
	});

	test("stop at seven rows until the rest are asked for", () => {
		const sessions = Array.from({ length: 9 }, (_, index) => session({ id: `s-${index}` }));
		const short = renderSection({ sessions, showAll: false });
		expect(listed(short)).toHaveLength(7);
		expect(short).toContain(">2 more<");
		const full = renderSection({ sessions, showAll: true });
		expect(listed(full)).toHaveLength(9);
		expect(full).not.toContain(" more<");
	});
});

describe("session row actions", () => {
	const actions = (overrides: Partial<RowContext> = {}) =>
		rowActions(rowContext(overrides), session(), "Draft the migration").map(({ name, key }) => [
			name,
			key,
		]);

	test("each has the key that fires it", () => {
		expect(actions()).toEqual([
			["Pin", "P"],
			["Rename", "R"],
			["Archive", "A"],
			["Delete", "D"],
		]);
	});

	test("undo what was done to the session", () => {
		expect(
			actions({
				archivedSessionIds: new Set(["session-1"]),
				pinnedSessionIds: new Set(["session-1"]),
			}),
		).toEqual([
			["Unpin", "U"],
			["Rename", "R"],
			["Unarchive", undefined],
			["Delete", "D"],
		]);
	});
});

test("a result nobody has seen shows on its row, and on the header that hides the row", () => {
	const unseen = (result: SessionResult, collapsed = false) =>
		renderSection({
			sessions: [session()],
			unseenSessionResults: { "session-1": result },
			collapsed,
		});
	expect(unseen("finished")).toContain('aria-label="Draft the migration finished"');
	expect(unseen("failed")).toContain('aria-label="Draft the migration failed"');
	expect(unseen("failed")).not.toContain('aria-label="scratch failed"');
	expect(unseen("failed", true)).toContain('aria-label="scratch failed"');
});

test("a folded Chat project says that a chat inside it waits, works or finished", () => {
	const folded = (rows: Partial<RowContext>) =>
		renderToStaticMarkup(
			<ProjectGroup
				rows={rowContext(rows)}
				project={{
					id: "trip",
					experience: "chat",
					name: "Trip",
					instructions: "",
					createdAt: 1,
					artifacts: [],
					sessionIds: ["flights", "hotels"],
				}}
				home={undefined}
				sessions={[session({ id: "flights" }), session({ id: "hotels" })]}
				unstarted={[]}
				listedAbove={false}
				collapsed
				onToggle={() => undefined}
				showAll
				onShowAll={() => undefined}
			/>,
		);
	const unseenSessionResults = { hotels: "finished" } as const;
	const isWorking = (id: string) => id === "flights";
	expect(folded({ unseenSessionResults })).toContain('aria-label="Trip finished"');
	expect(folded({ unseenSessionResults, isWorking })).toContain('aria-label="Trip is working"');
	expect(folded({ unseenSessionResults, isWorking, isWaiting: (id) => id === "hotels" })).toContain(
		">1 waiting<",
	);
});

describe("archived session visibility", () => {
	test("shows sessions listed by the server when enabled", () => {
		const archived = new Set(["session-1"]);
		expect(filterArchivedSessions([session()], archived, true)).toEqual([session()]);
	});
	test("hides sessions listed by the server", () => {
		const markup = renderSidebar({
			sessions: [session()],
			archivedSessionIds: ["session-1"],
		});
		expect(markup).not.toContain("Draft the migration");
	});
});

test("a project's conversations are listed under it and nowhere else", () => {
	const threadOf = (id: string, state: "working" | "idle") => ({
		id,
		title: id,
		repoRoot: "/tmp/scratch",
		sessionId: id,
		state,
		createdAt: 1,
	});
	const markup = renderSidebar({
		sessions: [
			session({ id: "coordinator", title: "Billing rewrite" }),
			session({ id: "running", title: "Parse invoices" }),
			session({ id: "finished", title: "Rename columns" }),
			session({ id: "added", title: "Fix totals" }),
			session({ id: "other", title: "Unrelated work" }),
		],
		projects: [
			{
				id: "p",
				name: "Billing rewrite",
				instructions: "",
				repositories: ["/tmp/scratch"],
				coordinatorSessionId: "coordinator",
				createdAt: 1,
				threads: [
					threadOf("running", "working"),
					threadOf("finished", "idle"),
					{ ...threadOf("added", "idle"), added: true },
					{ ...threadOf("next", "idle"), sessionId: undefined, state: "queued", title: "Next up" },
				],
				artifacts: [],
			},
		],
	});
	const rows = listed(markup);
	expect(markup).toContain(">Next up<");
	expect(rows.filter((id) => id === "coordinator")).toHaveLength(1);
	expect(rows.filter((id) => id === "running")).toHaveLength(1);
	expect(rows).not.toContain("finished");
	expect(rows.filter((id) => id === "added")).toHaveLength(1);
	expect(rows).toContain("other");
});

test("Chat lists its own projects, with their chats under them and out of Recent", () => {
	const projects: Project[] = [
		{
			id: "trip",
			experience: "chat",
			name: "Trip",
			instructions: "",
			createdAt: 1,
			artifacts: [],
			sessionIds: ["flights"],
		},
		{
			id: "p",
			name: "Billing rewrite",
			instructions: "",
			repositories: ["/tmp/scratch"],
			coordinatorSessionId: "coordinator",
			createdAt: 1,
			threads: [],
			artifacts: [],
		},
	];
	const sessions = [
		session({ id: "flights", title: "Flights", experience: "chat" }),
		session({ id: "loose", title: "Recipe", experience: "chat" }),
		session({ id: "coordinator", title: "Billing rewrite" }),
	];
	const rows = (experience: SessionExperience) =>
		listed(renderSidebar({ sessions, projects, experience }));
	expect(rows("chat")).toEqual(["trip", "flights", "loose"]);
	expect(rows("code")).toEqual(["coordinator"]);
});

test("a session is listed once, in the first group that claims it", () => {
	const markup = withPinned(["running", "pinned"], () =>
		renderSidebar({
			sessions: ["running", "pinned", "filed", "other"].map((id) => session({ id, title: id })),
			activity: { running: true },
			sessionFolders: [
				{
					id: "folder",
					name: "Planning",
					experience: "code",
					sessionIds: ["running", "pinned", "filed"],
				},
			],
		}),
	);
	const order = [
		">Working<",
		'data-session-id="running"',
		">Pinned<",
		'data-session-id="pinned"',
		">Planning<",
		'data-session-id="filed"',
		">scratch<",
		'data-session-id="other"',
	].map((text) => markup.indexOf(text));
	expect(order).not.toContain(-1);
	expect(order).toEqual([...order].sort((a, b) => a - b));
	expect(listed(markup)).toHaveLength(4);
});

const billing = (threads: Partial<CodeProject["threads"][number]>[]): CodeProject => ({
	id: "p",
	name: "Billing",
	instructions: "",
	repositories: ["/tmp/scratch"],
	coordinatorSessionId: "coordinator",
	createdAt: 1,
	threads: threads.map((thread, index) => ({
		id: `t-${index}`,
		title: `t-${index}`,
		repoRoot: "/tmp/scratch",
		sessionId: `t-${index}`,
		state: "idle",
		createdAt: 100 - index,
		...thread,
	})),
	artifacts: [],
});

const asking = (sessionId: string): PendingAsk => ({
	askId: sessionId,
	askedAt: 1,
	questions: [{ id: "q", question: "Which one?", options: [{ label: "A" }, { label: "B" }] }],
});

describe("what the sessions of a project do", () => {
	const ids = ["coordinator", "t-0", "t-1", "t-2", "loose-asks", "loose-works"];
	const render = (props: Partial<Parameters<typeof renderSidebar>[0]> = {}) =>
		renderSidebar({
			sessions: ids.map((id) => session({ id, title: id })),
			projects: [billing([{}, { state: "waiting" }, { added: true }])],
			activity: { "t-0": true, "loose-works": true, coordinator: true },
			asks: { "t-2": asking("t-2"), "loose-asks": asking("loose-asks") },
			...props,
		});
	const inProject = (markup: string) => markup.slice(markup.indexOf('data-group="project:p"'));

	test("shows under it, and only what belongs to no project goes to the top", () => {
		const markup = render();
		expect(listed(markup)).toEqual([
			"loose-asks",
			"loose-works",
			"coordinator",
			"t-0",
			"t-1",
			"t-2",
		]);
		for (const shown of [
			'aria-label="Billing is working"',
			'aria-label="t-0 is working"',
			">waiting<",
			">1 question<",
		])
			expect(inProject(markup)).toContain(shown);
	});

	test("shows on the project's own row when it is the coordinator that asks", () => {
		const markup = render({ asks: { coordinator: asking("coordinator") } });
		expect(listed(markup)[0]).toBe("loose-works");
		expect(inProject(markup)).toContain(">1 question<");
		expect(markup).not.toContain('aria-label="Billing is working"');
	});

	test("is the same while a job or watch keeps them waiting", () => {
		const activity = { "t-0": true, "loose-works": true, coordinator: true };
		expect(render({ activity: {}, awaiting: activity })).toBe(render({ activity }));
		const asks = { "t-0": asking("t-0") };
		expect(render({ activity: {}, awaiting: { "t-0": true }, asks })).not.toContain("is working");
	});

	test("does not take a pinned one out of Pinned", () => {
		const markup = withPinned(["t-0"], () => render());
		expect(listed(markup).filter((id) => id === "t-0")).toHaveLength(1);
		expect(inProject(markup)).not.toContain('data-session-id="t-0"');
		expect(markup.slice(markup.indexOf(">Pinned<"))).toContain('aria-label="t-0 is working"');
	});

	test("shows past the limit of the list, in the order the threads were made", () => {
		const threads = Array.from({ length: 10 }, () => ({ added: true }));
		const markup = render({
			sessions: threads.map((_, index) => session({ id: `t-${index}`, title: `t-${index}` })),
			projects: [billing(threads)],
			activity: {},
			awaiting: { "t-8": true },
			asks: { "t-9": asking("t-9") },
		});
		expect(listed(markup).slice(1)).toEqual([0, 1, 2, 3, 4, 5, 6, 8, 9].map((n) => `t-${n}`));
		expect(markup).toContain(">1 more<");
		expect(markup).toContain('aria-label="t-8 is working"');
	});
});

test("a folded project shows a question before work, and work before a result", () => {
	const folded = (rows: Partial<RowContext>) =>
		renderToStaticMarkup(
			<ProjectGroup
				rows={rowContext({ ...rows, isWaiting: (id) => rows.asks?.[id] !== undefined })}
				project={billing([{}, {}])}
				home={session({ id: "coordinator" })}
				sessions={[session({ id: "t-0" }), session({ id: "t-1" })]}
				unstarted={[]}
				listedAbove={false}
				collapsed
				onToggle={() => undefined}
				showAll
				onShowAll={() => undefined}
			/>,
		);
	const unseenSessionResults = { "t-1": "failed" } as const;
	const working = 'aria-label="Billing is working"';
	expect(folded({ unseenSessionResults })).toContain('aria-label="Billing failed"');
	expect(folded({ unseenSessionResults, isWorking: (id) => id === "t-0" })).toContain(working);
	const both = folded({
		unseenSessionResults,
		isWorking: (id) => id === "coordinator",
		asks: { "t-0": asking("t-0") },
	});
	expect(both).toContain(">1 question<");
	expect(both).not.toContain(working);
	expect(folded({ asks: { "t-0": asking("t-0"), coordinator: asking("coordinator") } })).toContain(
		">2 questions<",
	);
});
