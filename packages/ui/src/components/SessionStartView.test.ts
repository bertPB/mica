import { describe, expect, test } from "bun:test";
import type { WorkspaceBranch, WorkspaceListing, WorkspaceWorktree } from "@mica/protocol";
import { branchSelection } from "./SessionStartView.tsx";

const MAIN = "/repo";
const LINKED = "/repo/.worktrees/wt-session";

function worktree(overrides: Partial<WorkspaceWorktree> = {}): WorkspaceWorktree {
	return {
		name: "master",
		path: MAIN,
		branch: "master",
		isPrimary: true,
		isCurrent: false,
		dirty: false,
		dirtyCount: 0,
		ahead: 0,
		behind: 0,
		sessionCount: 0,
		...overrides,
	};
}

function branch(overrides: Partial<WorkspaceBranch> = {}): WorkspaceBranch {
	return {
		name: "master",
		isDefault: true,
		isCurrent: false,
		dirty: false,
		dirtyCount: 0,
		sessionCount: 0,
		lastCommitAt: 0,
		merged: false,
		...overrides,
	};
}

/**
 * The shape the server reports for a linked checkout. Branches arrive sorted by name,
 * so `master` is listed before the branch that is actually checked out.
 */
function listing(overrides: Partial<Extract<WorkspaceListing, { status: "repo" }>> = {}) {
	return {
		status: "repo" as const,
		cwd: LINKED,
		repoRoot: MAIN,
		defaultBranch: "master",
		currentBranch: "wt-session",
		branches: [
			branch({ name: "master", worktreePath: MAIN }),
			branch({ name: "wt-session", isDefault: false, isCurrent: true, worktreePath: LINKED }),
		],
		worktrees: [
			worktree({ isCurrent: false }),
			worktree({
				name: "wt-session",
				path: LINKED,
				branch: "wt-session",
				isPrimary: false,
				isCurrent: true,
			}),
		],
		...overrides,
	};
}

describe("branchSelection", () => {
	test("names the branch of the checkout that was selected", () => {
		expect(branchSelection(listing(), LINKED)).toEqual({
			label: "wt-session",
			name: "wt-session",
			isDefault: false,
			worktree: LINKED,
		});
	});

	/*
	 * A linked checkout lives inside the main one, so an older server marks both as
	 * current. The main checkout is listed first, and `master` sorts before the real
	 * branch, so an order-driven lookup answers `master`.
	 */
	test("ignores the main checkout when it also claims to be current", () => {
		const stale = listing({
			worktrees: [
				worktree({ isCurrent: true }),
				worktree({
					name: "wt-session",
					path: LINKED,
					branch: "wt-session",
					isPrimary: false,
					isCurrent: true,
				}),
			],
		});

		expect(branchSelection(stale, LINKED).name).toBe("wt-session");
	});

	test("falls back to the current checkout when the path is not known", () => {
		expect(branchSelection(listing({ currentBranch: undefined }), undefined).name).toBe(
			"wt-session",
		);
	});

	test("names the main branch from the main checkout", () => {
		const fromMain = listing({
			cwd: MAIN,
			currentBranch: "master",
			worktrees: [
				worktree({ isCurrent: true }),
				worktree({
					name: "wt-session",
					path: LINKED,
					branch: "wt-session",
					isPrimary: false,
					isCurrent: false,
				}),
			],
		});

		expect(branchSelection(fromMain, MAIN)).toEqual({
			label: "master",
			name: "master",
			isDefault: true,
			worktree: MAIN,
		});
	});

	test("reports no branch outside a repository", () => {
		expect(branchSelection({ status: "no_repo", cwd: "/tmp/plain" }, "/tmp/plain")).toEqual({
			label: "No branch",
			name: "",
		});
		expect(branchSelection(undefined, undefined)).toEqual({ label: "No branch", name: "" });
	});
});
