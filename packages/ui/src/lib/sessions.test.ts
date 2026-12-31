import { describe, expect, test } from "bun:test";
import type { CheckoutWorktree, SessionSummary } from "@mica/protocol";
import {
	byRecency,
	formatRelativeShort,
	groupSessionsByProject,
	groupSessionsByWorktree,
	normalizePath,
	orderProjectGroups,
	pathBelongsToRoot,
	projectLabel,
	sessionMatchesQuery,
	sessionNoticeName,
	splitSessions,
	UNKNOWN_PROJECT_KEY,
} from "./sessions.ts";

const session = (overrides: Partial<SessionSummary> = {}): SessionSummary => ({
	id: "s1",
	path: "/sessions/s1.jsonl",
	cwd: "/home/me/projects/api",
	createdAt: 1,
	modifiedAt: 1,
	messageCount: 2,
	sizeBytes: 10,
	...overrides,
});

describe("normalizing paths", () => {
	test("windows separators and trailing slashes collapse", () => {
		// Otherwise one project shows up as two groups.
		expect(normalizePath("C:\\work\\api\\")).toBe("C:/work/api");
		expect(normalizePath("/home/me/api///")).toBe("/home/me/api");
	});

	test("nothing in, nothing out", () => {
		expect(normalizePath(undefined)).toBe("");
		expect(normalizePath(null)).toBe("");
	});
});

describe("project labels", () => {
	test("takes the last segment and makes it readable", () => {
		expect(projectLabel("/home/me/projects/my-api_v2")).toBe("my api v2");
	});

	test("a root path still gets a name", () => {
		expect(projectLabel("/")).toBe("");
		expect(projectLabel("/opt")).toBe("opt");
	});
});

describe("path containment", () => {
	test("a real child belongs", () => {
		expect(pathBelongsToRoot("/srv/ui/assets", "/srv/ui")).toBe(true);
		expect(pathBelongsToRoot("/srv/ui", "/srv/ui")).toBe(true);
	});

	test("a sibling sharing the prefix does not", () => {
		// The reason this is checked with a separator rather than startsWith alone.
		expect(pathBelongsToRoot("/srv/ui-secrets/keys", "/srv/ui")).toBe(false);
	});

	test("empty paths never belong", () => {
		expect(pathBelongsToRoot("", "/srv")).toBe(false);
		expect(pathBelongsToRoot("/srv", "")).toBe(false);
	});
});

describe("relative time", () => {
	const now = Date.UTC(2026, 0, 15, 12, 0, 0);
	const ago = (ms: number): string => formatRelativeShort(now - ms, now);

	test("under a minute reads as now", () => {
		expect(ago(0)).toBe("now");
		expect(ago(59_000)).toBe("now");
	});

	test("boundaries step cleanly", () => {
		expect(ago(60_000)).toBe("1m");
		expect(ago(59 * 60_000)).toBe("59m");
		expect(ago(60 * 60_000)).toBe("1h");
		expect(ago(23 * 3_600_000)).toBe("23h");
		expect(ago(24 * 3_600_000)).toBe("1d");
		expect(ago(6 * 86_400_000)).toBe("6d");
	});

	test("past a week it becomes a date, not a growing day count", () => {
		/*
		 * The whole point of replacing the old helper: it counted days forever, so a
		 * session from last year read "312d ago".
		 */
		const old = formatRelativeShort(now - 400 * 86_400_000, now);
		expect(old).not.toMatch(/d$/);
		expect(old.length).toBeGreaterThan(0);
	});

	test("a missing or future timestamp does not produce nonsense", () => {
		expect(formatRelativeShort(0, now)).toBe("");
		expect(formatRelativeShort(Number.NaN, now)).toBe("");
		// Clock skew must read as recent rather than blank or negative.
		expect(formatRelativeShort(now + 10_000, now)).toBe("now");
	});
});

describe("search", () => {
	const target = session({
		id: "019fd20b-ec25",
		title: "Fix the upload retries",
		cwd: "/home/me/projects/api",
		preview: "the uploader drops files over 2MB",
	});

	test("an empty query matches everything", () => {
		expect(sessionMatchesQuery(target, "   ")).toBe(true);
	});

	test("matches on title, project name, path, preview, and id", () => {
		for (const query of ["upload", "api", "/home/me", "2MB", "019fd20b"]) {
			expect(sessionMatchesQuery(target, query)).toBe(true);
		}
	});

	test("is case insensitive", () => {
		expect(sessionMatchesQuery(target, "FIX THE UPLOAD")).toBe(true);
	});

	test("a miss is a miss", () => {
		// Falling back to "show everything" would make search look broken.
		expect(sessionMatchesQuery(target, "kubernetes")).toBe(false);
	});
});

test("recency falls back to created time and id when sessions were touched together", () => {
	const ordered = byRecency([
		session({ id: "z", modifiedAt: 10, createdAt: 2 }),
		session({ id: "b", modifiedAt: 10, createdAt: 3 }),
		session({ id: "a", modifiedAt: 10, createdAt: 3 }),
		session({ id: "latest", modifiedAt: 11, createdAt: 1 }),
	]);

	expect(ordered.map((entry) => entry.id)).toEqual(["latest", "a", "b", "z"]);
});

test("every session has one place, and activity does not reorder the ones at the top", () => {
	const sessions = [
		session({ id: "asks", createdAt: 1, modifiedAt: 1 }),
		session({ id: "runs-old", createdAt: 2, modifiedAt: 99 }),
		session({ id: "runs-new", createdAt: 3, modifiedAt: 3 }),
		session({ id: "pinned", createdAt: 4, modifiedAt: 4 }),
		session({ id: "plain", createdAt: 5, modifiedAt: 5 }),
	];
	const running = new Set(["asks", "runs-old", "runs-new"]);
	const split = splitSessions(
		sessions,
		(id) => id === "asks",
		(id) => running.has(id),
		["runs-old", "pinned", "gone"],
	);

	const ids = (list: SessionSummary[]) => list.map(({ id }) => id);
	expect(ids(split.waiting)).toEqual(["asks"]);
	expect(ids(split.working)).toEqual(["runs-new", "runs-old"]);
	expect(ids(split.pinned)).toEqual(["pinned"]);
	expect(ids(split.rest)).toEqual(["plain"]);
});

describe("grouping by project", () => {
	test("groups by directory, newest group first", () => {
		const groups = groupSessionsByProject([
			session({ id: "a", cwd: "/work/api", modifiedAt: 100 }),
			session({ id: "b", cwd: "/work/web", modifiedAt: 300 }),
			session({ id: "c", cwd: "/work/api", modifiedAt: 200 }),
		]);

		expect(groups.map((group) => group.label)).toEqual(["web", "api"]);
		// Within a group, newest first too.
		expect(groups[1]?.sessions.map((entry) => entry.id)).toEqual(["c", "a"]);
		expect(groups[1]?.modifiedAt).toBe(200);
	});

	test("sessions on a paired PC group under the machine, whatever folder they used", () => {
		const onPc = (id: string, cwd: string) =>
			session({
				id,
				cwd: "/agent/.mica/pc/5f6f09f4b8237566",
				target: { kind: "pc", deviceId: "d1", deviceName: "Personal Desktop", cwd },
			});
		const groups = groupSessionsByProject([onPc("a", "C:\\Repos"), onPc("b", "C:\\Users\\me")]);

		expect(groups.map((group) => [group.key, group.label, group.sessions.length])).toEqual([
			["pc:d1", "Personal Desktop", 2],
		]);
	});

	test("paths differing only by a trailing slash are one project", () => {
		const groups = groupSessionsByProject([
			session({ id: "a", cwd: "/work/api" }),
			session({ id: "b", cwd: "/work/api/" }),
		]);
		expect(groups).toHaveLength(1);
	});

	test("sessions with no directory are collected, not dropped", () => {
		// Old sessions predate omp recording a cwd; they are still openable.
		const groups = groupSessionsByProject([session({ id: "a", cwd: "" })]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.key).toBe(UNKNOWN_PROJECT_KEY);
		expect(groups[0]?.label).toBe("Unknown repository");
	});

	test("an empty list produces no groups", () => {
		expect(groupSessionsByProject([])).toEqual([]);
	});
});

describe("worktrees of one repo", () => {
	const at = (cwd: string, over: Partial<SessionSummary> = {}): SessionSummary =>
		({
			id: cwd,
			path: `${cwd}.jsonl`,
			cwd,
			modifiedAt: 1,
			messageCount: 0,
			...over,
		}) as SessionSummary;

	test("share a group instead of appearing as separate projects", () => {
		const groups = groupSessionsByProject([
			at("/p/openchamber", { repoRoot: "/p/openchamber" }),
			at("/p/openchamber/.claude/worktrees/oh-my-pi", {
				repoRoot: "/p/openchamber",
				worktree: "oh-my-pi",
			}),
			at("/p/other-wt", { repoRoot: "/p/openchamber", worktree: "second" }),
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.label).toBe("openchamber");
		expect(groups[0]?.sessions).toHaveLength(3);
	});

	test("a directory in no repository still groups on itself", () => {
		const groups = groupSessionsByProject([at("/scratch/notes"), at("/scratch/other")]);
		expect(groups.map((group) => group.label).sort()).toEqual(["notes", "other"]);
	});
});

describe("project ordering", () => {
	const groups = groupSessionsByProject([
		session({ id: "api-old", cwd: "/work/api", createdAt: 10, modifiedAt: 500 }),
		session({ id: "web-new", cwd: "/work/web", createdAt: 400, modifiedAt: 100 }),
		session({ id: "docs", cwd: "/work/docs", createdAt: 200, modifiedAt: 300 }),
	]);

	test("supports recent, newest, and alphabetic order", () => {
		expect(orderProjectGroups(groups, "recent", []).map((group) => group.label)).toEqual([
			"api",
			"docs",
			"web",
		]);
		expect(orderProjectGroups(groups, "newest", []).map((group) => group.label)).toEqual([
			"web",
			"docs",
			"api",
		]);
		expect(orderProjectGroups(groups, "alphabetic", []).map((group) => group.label)).toEqual([
			"api",
			"docs",
			"web",
		]);
	});

	test("keeps listed projects first in manual order and appends new projects by activity", () => {
		const web = groups.find((group) => group.label === "web");
		expect(web).toBeDefined();
		expect(
			orderProjectGroups(groups, "manual", [web?.key ?? ""]).map((group) => group.label),
		).toEqual(["web", "api", "docs"]);
	});
});

describe("grouping by worktree", () => {
	const worktree = (
		overrides: Partial<CheckoutWorktree> & Pick<CheckoutWorktree, "name" | "path">,
	): CheckoutWorktree => ({
		branch: overrides.branch ?? overrides.name,
		isPrimary: false,
		isCurrent: false,
		...overrides,
	});

	test("uses the longest checkout path and keeps an empty linked worktree", () => {
		const main = worktree({
			name: "main",
			path: "/work/app",
			isPrimary: true,
		});
		const feature = worktree({
			name: "feature",
			path: "/work/app/.worktrees/feature",
		});
		const empty = worktree({ name: "empty", path: "/work/app/.worktrees/empty" });

		const groups = groupSessionsByWorktree(
			[
				session({ id: "main", cwd: "/work/app/packages/ui", modifiedAt: 20 }),
				session({
					id: "feature",
					cwd: "/work/app/.worktrees/feature/packages/ui",
					modifiedAt: 30,
				}),
			],
			[main, feature, empty],
		);

		expect(groups.map((group) => group.label)).toEqual(["main", "feature", "empty"]);
		expect(groups[0]?.sessions.map((entry) => entry.id)).toEqual(["main"]);
		expect(groups[1]?.sessions.map((entry) => entry.id)).toEqual(["feature"]);
		expect(groups[2]?.sessions).toEqual([]);
	});
	test("orders active worktrees by primary then activity, followed by empty branches", () => {
		const primary = worktree({
			name: "main",
			path: "/repo",
			isPrimary: true,
		});
		const recent = worktree({
			name: "zeta",
			path: "/repo/.worktrees/zeta",
		});
		const earlier = worktree({
			name: "beta",
			path: "/repo/.worktrees/beta",
		});
		const emptyAlpha = worktree({ name: "alpha", path: "/repo/.worktrees/alpha" });
		const emptyOmega = worktree({ name: "omega", path: "/repo/.worktrees/omega" });

		const groups = groupSessionsByWorktree(
			[
				session({ id: "primary", cwd: "/repo/src", modifiedAt: 10 }),
				session({
					id: "recent",
					cwd: "/repo/.worktrees/zeta/src",
					modifiedAt: 30,
				}),
				session({
					id: "earlier",
					cwd: "/repo/.worktrees/beta/src",
					modifiedAt: 20,
				}),
			],
			[primary, recent, earlier, emptyOmega, emptyAlpha],
		);

		expect(groups.map((group) => group.label)).toEqual(["main", "zeta", "beta", "alpha", "omega"]);
	});

	test("puts the primary worktree first when it is in the empty partition", () => {
		const primary = worktree({
			name: "zeta",
			path: "/repo",
			isPrimary: true,
		});
		const emptyAlpha = worktree({ name: "alpha", path: "/repo/.worktrees/alpha" });
		const active = worktree({
			name: "active",
			path: "/repo/.worktrees/active",
		});

		const groups = groupSessionsByWorktree(
			[session({ id: "active", cwd: "/repo/.worktrees/active/src", modifiedAt: 10 })],
			[primary, emptyAlpha, active],
		);

		expect(groups.map((group) => group.label)).toEqual(["active", "zeta", "alpha"]);

		const shown = session({ id: "active", cwd: "/repo/.worktrees/active/src", modifiedAt: 10 });
		const archived = session({ id: "archived", cwd: "/repo", modifiedAt: 1 });
		const withArchived = groupSessionsByWorktree(
			[shown],
			[primary, emptyAlpha, active],
			[shown, archived],
		);
		expect(withArchived.map((group) => group.label)).toEqual(["zeta", "active", "alpha"]);
	});
});

/**
 * Two headers reading the same is worse than one long one: there is nothing to pick
 * between them, and opening the wrong project is silent.
 */
describe("groups that would read the same", () => {
	const at = (cwd: string, modifiedAt = 1): SessionSummary =>
		({ id: cwd, path: `${cwd}.jsonl`, cwd, modifiedAt, messageCount: 0 }) as SessionSummary;

	test("grow by a parent segment until they differ", () => {
		const groups = groupSessionsByProject([
			at("/p/acme-mono/apps/dashboard"),
			at("/p/elsewhere/dashboard"),
		]);
		expect(groups.map((group) => group.label).sort()).toEqual([
			"apps/dashboard",
			"elsewhere/dashboard",
		]);
	});

	test("only the clashing ones grow", () => {
		const groups = groupSessionsByProject([
			at("/p/a/dashboard"),
			at("/p/b/dashboard"),
			at("/p/something-unique"),
		]);
		const labels = groups.map((group) => group.label);
		expect(labels).toContain("something unique");
		expect(labels.filter((label) => label.includes("dashboard")).sort()).toEqual([
			"a/dashboard",
			"b/dashboard",
		]);
	});

	test("a single group keeps its short name", () => {
		expect(groupSessionsByProject([at("/p/a/dashboard")])[0]?.label).toBe("dashboard");
	});
});

describe("naming a session in a notification", () => {
	test("uses the title when omp has given one", () => {
		expect(sessionNoticeName(session({ title: "Fix the parser" }))).toBe("Fix the parser");
	});

	test("falls back to what was said first", () => {
		expect(sessionNoticeName(session({ preview: "  run the tests  " }))).toBe("run the tests");
	});

	/*
	 * "empty session" reads fine in a sidebar full of other sessions. As the whole title
	 * of a notification it says nothing, so the project it runs in stands in instead.
	 */
	test("names the project when the session has neither", () => {
		expect(sessionNoticeName(session({ cwd: "/home/me/projects/api" }))).toContain("api");
	});

	test("prefers the repository root over the working directory", () => {
		const named = sessionNoticeName(
			session({ cwd: "/home/me/projects/api/packages/ui", repoRoot: "/home/me/projects/api" }),
		);
		expect(named).toContain("api");
		expect(named).not.toContain("packages");
	});

	test("says something rather than nothing for a session it cannot find", () => {
		expect(sessionNoticeName(undefined)).toBe("a session");
	});

	test("says something rather than nothing when there is no directory either", () => {
		expect(sessionNoticeName(session({ cwd: "" }))).toBe("a session");
	});
});
