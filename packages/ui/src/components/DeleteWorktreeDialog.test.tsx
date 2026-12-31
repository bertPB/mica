import { describe, expect, test } from "bun:test";
import type {
	CheckoutWorktree,
	GitChanges,
	SessionSummary,
	WorktreeDeletionOutcome,
} from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import {
	DeleteWorktreeDialog,
	upstreamMatchesLocalBranch,
	worktreeDeleteArguments,
} from "./DeleteWorktreeDialog.tsx";

const worktreePath = "/repo/.worktrees/feature";

function worktree(): CheckoutWorktree {
	return {
		name: "feature",
		path: worktreePath,
		branch: "feature",
		isPrimary: false,
		isCurrent: false,
	};
}

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
	return {
		id: "session-1",
		path: "/repo/.mica/sessions/session-1.jsonl",
		cwd: worktreePath,
		title: "Review parser",
		createdAt: 1,
		modifiedAt: 2,
		messageCount: 1,
		sizeBytes: 1,
		...overrides,
	};
}

function changes(): GitChanges {
	return {
		status: "repo",
		cwd: worktreePath,
		repoRoot: "/repo",
		branch: "feature",
		head: "branch",
		upstream: "origin/feature",
		ahead: 0,
		behind: 0,
		changes: [],
		truncated: false,
	};
}

const deletedOutcome: WorktreeDeletionOutcome = {
	status: "deleted",
	repoRoot: "/repo",
	worktreePath,
	branch: "feature",
	upstream: "origin/feature",
	deletedLocalBranch: true,
	deletedUpstreamBranch: true,
};

const notMergedOutcome: WorktreeDeletionOutcome = {
	status: "not_merged",
	worktreePath,
	branch: "feature",
	gitStderr: "error: the branch 'feature' is not fully merged.",
};

type DeleteCall = [
	deleteLocalBranch: boolean,
	deleteUpstreamBranch: boolean,
	forceDeleteLocalBranch: boolean,
	forceDeleteWorktree: boolean,
];

function dialogProps(overrides: Partial<Parameters<typeof DeleteWorktreeDialog>[0]> = {}) {
	const deleteCalls: DeleteCall[] = [];
	const onDelete = async (...args: DeleteCall): Promise<WorktreeDeletionOutcome> => {
		deleteCalls.push(args);
		return deletedOutcome;
	};
	return {
		worktree: worktree(),
		sessions: [] as SessionSummary[],
		runningSessionIds: new Set<string>(),
		onFetchChanges: async (_cwd: string): Promise<GitChanges> => changes(),
		onDelete,
		onSelectSession: (_sessionId: string): void => undefined,
		onNewSessionHere: (_cwd: string): void => undefined,
		onClose: (): void => undefined,
		deleteCalls,
		...overrides,
	};
}

function renderDialog(overrides: Partial<Parameters<typeof DeleteWorktreeDialog>[0]> = {}): string {
	const props = dialogProps(overrides);
	return renderToStaticMarkup(<DeleteWorktreeDialog {...props} />);
}

describe("DeleteWorktreeDialog", () => {
	test("opens with the local branch checked while the changes are read", async () => {
		const deleteCalls: DeleteCall[] = [];
		const onDelete = async (...args: DeleteCall): Promise<WorktreeDeletionOutcome> => {
			deleteCalls.push(args);
			return deletedOutcome;
		};
		const html = renderDialog({ onDelete });
		const outcome = await onDelete(true, true, false, false);

		expect(upstreamMatchesLocalBranch("feature", "origin/feature")).toBe(true);
		expect(upstreamMatchesLocalBranch("feature", "origin/other")).toBe(false);
		expect(outcome).toEqual(deletedOutcome);
		expect(deleteCalls).toEqual([[true, true, false, false]]);
		expect(html).toContain('role="dialog"');
		expect(html).toContain('aria-label="Delete this worktree"');
		expect(html).toContain("Delete worktree?");
		expect(html).toContain("feature");
		expect(html).toContain(worktreePath);
		expect(html).not.toContain("ALSO REMOVE");
		expect(html).toContain("Local branch");
		expect(html.match(/type="checkbox"/gu)).toHaveLength(1);
		expect(html.match(/\bchecked(?:="")?/gu)).toHaveLength(1);
		expect(html).toContain(">Cancel</button>");
		expect(html).toContain(">Checking…</button>");
		expect(html).not.toContain("This cannot be undone.");
		expect(html).not.toContain("unmerged commits");
	});

	test("renders live session blockers with a disabled Delete", () => {
		const html = renderDialog({
			sessions: [
				session({ id: "session-1", title: "Review parser" }),
				session({ id: "session-2", title: "Update sidebar" }),
			],
			runningSessionIds: new Set(["session-1", "session-2"]),
		});

		expect(html).toContain("Review parser");
		expect(html).toContain("Update sidebar");
		expect(html).toMatch(/<button\b[^>]*aria-label="Open session"/);
		expect(html).not.toContain("Discard uncommitted changes");
		expect(html).toContain('disabled=""');
		expect(html).not.toContain("ALSO REMOVE");
		expect(html.match(/type="checkbox"/gu)).toBeNull();
	});

	test("blocks deletion only when a listed session is running", () => {
		const html = renderDialog({
			sessions: [session()],
			runningSessionIds: new Set(["session-1"]),
		});

		expect(html).toContain("Review parser");
		expect(html).toMatch(/<button\b[^>]*aria-label="Open session"/);
		expect(html).not.toContain("1 SESSION");
		expect(html).toContain('disabled=""');
	});

	test("hides only the upstream choice while the dirty force action is armed", () => {
		expect(
			worktreeDeleteArguments({
				blocked: true,
				refused: null,
				deleteLocalBranch: true,
				deleteUpstreamBranch: true,
				forceDeleteLocalBranch: false,
				forceDeleteWorktree: true,
			}),
		).toEqual({
			deleteLocalBranch: true,
			deleteUpstreamBranch: false,
			forceDeleteLocalBranch: false,
			forceDeleteWorktree: true,
		});

		expect(
			worktreeDeleteArguments({
				blocked: true,
				refused: notMergedOutcome,
				deleteLocalBranch: true,
				deleteUpstreamBranch: true,
				forceDeleteLocalBranch: true,
				forceDeleteWorktree: true,
			}),
		).toEqual({
			deleteLocalBranch: true,
			deleteUpstreamBranch: false,
			forceDeleteLocalBranch: true,
			forceDeleteWorktree: true,
		});
	});

	test("keeps the refused outcome and force retry data at the callback boundary", async () => {
		const deleteCalls: DeleteCall[] = [];
		const onDelete = async (...args: DeleteCall): Promise<WorktreeDeletionOutcome> => {
			deleteCalls.push(args);
			return deleteCalls.length === 1 ? notMergedOutcome : deletedOutcome;
		};
		const props = dialogProps({ onDelete });
		const refused = await props.onDelete(true, true, false, false);
		const retried = await props.onDelete(true, true, true, false);

		expect(props.onDelete).toBe(onDelete);
		expect(refused).toEqual(notMergedOutcome);
		expect(refused.status).toBe("not_merged");
		expect(notMergedOutcome.gitStderr).toBe("error: the branch 'feature' is not fully merged.");
		expect(retried).toEqual(deletedOutcome);
		expect(deleteCalls).toEqual([
			[true, true, false, false],
			[true, true, true, false],
		]);
	});

	test("keeps deleting and deleted outcomes explicit at the callback boundary", async () => {
		const resolver = Promise.withResolvers<WorktreeDeletionOutcome>();
		const onDelete = (..._args: DeleteCall): Promise<WorktreeDeletionOutcome> => resolver.promise;
		const props = dialogProps({ onDelete });
		const pending = props.onDelete(true, true, false, false);
		expect(props.onDelete).toBe(onDelete);
		resolver.resolve(deletedOutcome);
		await expect(pending).resolves.toEqual(deletedOutcome);
	});
});
