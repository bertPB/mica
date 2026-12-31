import { describe, expect, test } from "bun:test";
import type { PanelRow } from "./types.ts";
import {
	branchOptions,
	branchPanelRows,
	detectPullRequest,
	folderPanelRows,
	highlightedRowIndex,
	selectablePositions,
	sessionBranchName,
} from "./types.ts";

const rows: PanelRow[] = [
	{
		key: "parent",
		kind: "folder",
		selectable: true,
		option: { id: "parent", path: "/tmp", label: "../" },
	},
	{
		key: "missing-branch",
		kind: "branch",
		selectable: false,
		option: { id: "missing-branch", name: "feature" },
	},
	{ key: "main", kind: "worktree", selectable: true },
	{
		key: "topic",
		kind: "branch",
		selectable: true,
		option: { id: "topic", name: "topic" },
	},
];

describe("picker row navigation", () => {
	test("skips rows that cannot be selected", () => {
		expect(selectablePositions(rows)).toEqual([0, 2, 3]);
		expect(highlightedRowIndex(rows, 0)).toBe(0);
		expect(highlightedRowIndex(rows, 1)).toBe(2);
		expect(highlightedRowIndex(rows, 2)).toBe(3);
	});

	test("keeps the last selectable row highlighted when the list shrinks", () => {
		expect(highlightedRowIndex(rows, 99)).toBe(3);
		expect(highlightedRowIndex([] as PanelRow[], 0)).toBe(-1);
	});
	test("keeps a folder picker unselected when no row is current", () => {
		expect(highlightedRowIndex(rows, -1)).toBe(-1);
	});
});

describe("branch picker order", () => {
	const items = [
		{ id: "a", name: "feature/one" },
		{ id: "b", name: "master", worktree: "/repo" },
		{ id: "c", name: "fix/two" },
		{ id: "d", name: "feature/three", worktree: "/repo/.worktrees/three" },
	];

	test("puts the branches without a worktree after the create row, still selectable", () => {
		const rows = branchPanelRows(items, { ready: true, canCreateWorktree: true });

		expect(rows.map((row) => `${row.kind}:${row.key}`)).toEqual([
			"worktree:worktree",
			"branch:b",
			"branch:d",
			"branch:a",
			"branch:c",
		]);
		expect(selectablePositions(rows)).toEqual([0, 1, 2, 3, 4]);
	});

	test("filters branches by name but keeps the create row", () => {
		const rows = branchPanelRows(items, {
			ready: true,
			canCreateWorktree: true,
			query: "FEATURE",
		});
		expect(rows.map((row) => row.key)).toEqual(["worktree", "d", "a"]);
		const none = branchPanelRows(items, { ready: true, canCreateWorktree: true, query: "zzz" });
		expect(none.map((row) => row.key)).toEqual(["worktree"]);
	});

	test("drops the create row when there is nothing to branch from", () => {
		const rows = branchPanelRows(items, { ready: true, canCreateWorktree: false });

		expect(rows.some((row) => row.kind === "worktree")).toBe(false);
	});

	test("keeps the groups while the listing is not ready", () => {
		const rows = branchPanelRows(items, { ready: false, canCreateWorktree: true });

		expect(rows.filter((row) => row.kind === "branch").every((row) => !row.selectable)).toBe(true);
		expect(rows[0]?.key).toBe("worktree");
	});
});

test("orders PR, new, main, linked, then unchecked branches other than the default", () => {
	const linked = {
		path: "/linked",
		name: "label",
		branch: "topic",
		isPrimary: false,
		isCurrent: false,
		dirty: true,
		dirtyCount: 1,
		ahead: 0,
		behind: 0,
		sessionCount: 0,
	};
	const main = { ...linked, path: "/repo", isPrimary: true };
	const branch = {
		isDefault: false,
		isCurrent: false,
		dirty: false,
		dirtyCount: 0,
		sessionCount: 0,
		lastCommitAt: 0,
		merged: false,
	};
	const repo = {
		status: "repo" as const,
		cwd: "/repo",
		repoRoot: "/repo",
		defaultBranch: "main",
		branches: [
			{ ...branch, name: "main" },
			{ ...branch, name: "idle" },
		],
		worktrees: [linked, { ...main, branch: undefined }],
	};
	const options = branchOptions(repo);
	const pr = detectPullRequest("Review https://github.com/Owner/Repo/pull/42", "owner/repo");
	const rows = branchPanelRows([{ id: "pr", name: `PR #${pr}`, pullRequest: pr }, ...options], {
		ready: true,
		canCreateWorktree: true,
	});
	expect(rows.map(({ key, selectable }) => [key, selectable])).toEqual([
		["pr", true],
		["worktree", true],
		["checkout:/repo", false],
		["checkout:/linked", true],
		["branch:idle", true],
	]);
	expect(options[0]).toMatchObject({ name: "Detached", reason: "Not on main", canMoveMain: false });
	expect(
		branchOptions({ ...repo, worktrees: [main, { ...linked, branch: "main" }] })[0],
	).toMatchObject({ reason: "main is checked out in /linked", canMoveMain: false });
	expect(branchOptions({ ...repo, worktrees: [main] })[0]).toMatchObject({
		reason: "Not on main",
		canMoveMain: true,
	});
	expect(options[1]?.name).toBe("topic");
	expect(
		branchOptions({ ...repo, worktrees: [{ ...main, branch: "main" }] })[0]?.reason,
	).toBeUndefined();
	expect(branchOptions({ ...repo, defaultBranch: undefined })[0]?.reason).toBeUndefined();
});

test("slugs up to six words and 40 characters, with a timestamp for no words", () => {
	expect(sessionBranchName("Fix, THE page in these six words now!")).toBe(
		"fix-the-page-in-these-six",
	);
	expect(sessionBranchName(`${"a".repeat(39)} b`)).toBe("a".repeat(39));
	expect(sessionBranchName("!?", new Date("2026-03-19T13:05:01Z"))).toBe("session-20260319-1305");
});

describe("folder picker order", () => {
	const items = [
		{ id: "parent", path: "/home", label: "../" },
		{ id: "/home/me/src", path: "/home/me/src", label: "src" },
	];
	const recent = [{ id: "recent:/repo", path: "/repo", label: "repo" }];

	test("leads with recent projects while the panel is untouched", () => {
		const rows = folderPanelRows(items, recent, { showRecent: true, listingLabel: "me" });
		expect(rows.map((row) => `${row.kind}:${row.key}`)).toEqual([
			"heading:recent-heading",
			"recent:recent:/repo",
			"heading:listing-heading",
			"folder:parent",
			"folder:/home/me/src",
		]);
		expect(highlightedRowIndex(rows, 0)).toBe(1);
	});

	test("hides recent projects once the user browses", () => {
		const rows = folderPanelRows(items, recent, { showRecent: false, listingLabel: "me" });
		expect(rows.every((row) => row.kind === "folder")).toBe(true);
	});

	test("adds no heading when there are no recent projects", () => {
		const rows = folderPanelRows(items, [], { showRecent: true, listingLabel: "me" });
		expect(rows.some((row) => row.kind === "heading")).toBe(false);
	});
});
