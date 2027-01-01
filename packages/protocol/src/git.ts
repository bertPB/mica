import { z } from "zod";

/** How git described one side of a change. `untracked` and `conflicted` are worktree-only. */
export const GitChangeKindSchema = z.enum([
	"added",
	"modified",
	"deleted",
	"renamed",
	"copied",
	"type_changed",
	"untracked",
	"conflicted",
]);
export type GitChangeKind = z.infer<typeof GitChangeKindSchema>;

/**
 * One row of the change list: one path on one side of the index.
 *
 * A file modified in the index and modified again in the worktree is two rows, which is
 * what git itself reports and the only shape in which the counts and the diff are
 * unambiguous.
 */
export const GitChangeSchema = z.object({
	/** Repository-relative, forward slashes, exactly as git printed it. */
	path: z.string().min(1),
	/** Where a rename or copy came from. */
	oldPath: z.string().min(1).optional(),
	side: z.enum(["staged", "unstaged"]),
	kind: GitChangeKindSchema,
	insertions: z.int().nonnegative(),
	deletions: z.int().nonnegative(),
	/** No line counts exist for this row: a binary file, or an untracked one. */
	countsUnknown: z.boolean(),
});
export type GitChange = z.infer<typeof GitChangeSchema>;

export const GitChangesSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("repo"),
		cwd: z.string(),
		repoRoot: z.string(),
		/** Absent only when HEAD is detached. An unborn branch still has a name. */
		branch: z.string().optional(),
		head: z.enum(["branch", "detached", "unborn"]),
		/** Upstream ref as git names it, for example `origin/main`. */
		upstream: z.string().optional(),
		ahead: z.int().nonnegative(),
		behind: z.int().nonnegative(),
		/** A merge, rebase, cherry-pick or revert is half finished. */
		operation: z.enum(["merge", "rebase", "cherry-pick", "revert"]).optional(),
		changes: z.array(GitChangeSchema),
		/** Set when there were more than 1000 rows and the list was cut. */
		truncated: z.boolean(),
	}),
	z.object({ status: z.literal("no_repo"), cwd: z.string() }),
]);
export type GitChanges = z.infer<typeof GitChangesSchema>;

export const GitFileDiffSchema = z.object({
	path: z.string(),
	side: z.enum(["staged", "unstaged"]),
	/** Unified diff text. Empty when the file is binary or nothing differs. */
	diff: z.string(),
	binary: z.boolean(),
	/** Set when the diff was longer than this many bytes and was cut. */
	truncatedAtBytes: z.int().nonnegative().optional(),
});
export type GitFileDiff = z.infer<typeof GitFileDiffSchema>;

export const GitCommitResultSchema = z.object({
	/** Full SHA of the new commit. */
	commit: z.string(),
	/** The change list after the commit, so the caller needs no second request. */
	changes: GitChangesSchema,
});
export type GitCommitResult = z.infer<typeof GitCommitResultSchema>;

/** The name and email address git puts on commits made on the server. */
export const GitIdentitySchema = z.object({
	name: z.string().optional(),
	email: z.string().optional(),
	/** The server's environment decides them, so they cannot be set. */
	fixed: z.boolean(),
});
export type GitIdentity = z.infer<typeof GitIdentitySchema>;

/**
 * The outcome of a push.
 *
 * A push the remote refused as non-fast-forward is not an error the user has to read:
 * the branch is behind, and the footer says so and promotes Pull. The server fetches
 * before answering so the returned counts already show the distance.
 */
export const GitPushResultSchema = z.object({
	rejected: z.boolean(),
	changes: GitChangesSchema,
});
export type GitPushResult = z.infer<typeof GitPushResultSchema>;
