/**
 * Sessions, normalized for the wire.
 *
 * Two distinct shapes on purpose:
 *
 * - `SessionSummary` is what the sidebar needs, and is readable straight off disk
 *   with no `omp` process running.
 * - `SessionState` is live agent state and only exists while a child is attached.
 *   Its absence means "not attached", never "idle" — conflating those is how a UI
 *   ends up reporting a busy session as done.
 */
import { z } from "zod";
import { AgentRunSchema } from "./agent-runs.ts";
import { GitHubRefSchema } from "./github.ts";
import { ExecutionTargetSchema } from "./pc.ts";
import { PlanStateSchema } from "./plan.ts";
import { ProjectSchema } from "./projects.ts";
import { RequestUsageRecordSchema, RootUsageAggregateSchema } from "./request-usage.ts";
import { AdmissionSettingsSchema } from "./settings.ts";
import { ThinkingLevelSchema } from "./thinking.ts";
import { WorkflowRunSchema } from "./workflows.ts";

/**
 * Coarse lifecycle from the session's last persisted entry. omp may leave it
 * unset on synthesized entries, so treat `undefined` as "not stated" rather than
 * defaulting it to anything.
 *
 * Mirrors omp's own `SessionStatus`; the server asserts the two still match at
 * compile time. Note `pending` — a session whose last entry is a user message
 * with no reply yet, which is NOT the same as `unknown`.
 */
export const SessionStatusSchema = z.enum([
	"complete",
	"interrupted",
	"aborted",
	"error",
	"pending",
	"unknown",
]);
export type SessionStatus = z.infer<typeof SessionStatusSchema>;
export const SessionExperienceSchema = z.enum(["code", "chat"]);
export type SessionExperience = z.infer<typeof SessionExperienceSchema>;

export const SessionSummarySchema = z.object({
	id: z.string(),
	experience: SessionExperienceSchema.optional(),
	/** Absolute path of the session's JSONL file; omp's real handle for it. */
	path: z.string(),
	/** Active working directory. Empty for very old sessions. */
	cwd: z.string(),
	/** Set when the session's shell and file tools run on a paired Windows PC. */
	target: ExecutionTargetSchema.optional(),
	workspaceOriginCwd: z.string().optional(),
	title: z.string().optional(),
	/** Set when this session was forked from another. */
	parentSessionPath: z.string().optional(),
	createdAt: z.number(),
	modifiedAt: z.number(),
	messageCount: z.int().nonnegative(),
	sizeBytes: z.int().nonnegative(),
	/**
	 * The repository this session's directory belongs to.
	 *
	 * Shared by every git worktree of one repo, so the sidebar can group them together
	 * instead of showing each worktree as its own unrelated project. Absent when the
	 * directory is not in a repository at all.
	 */
	repoRoot: z.string().optional(),
	/** The worktree's own name, when this session is in one rather than in the main checkout. */
	worktree: z.string().optional(),
	githubLinks: z.array(GitHubRefSchema).optional(),
	status: SessionStatusSchema.optional(),
	/** First user message, for a preview line. */
	preview: z.string().optional(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** The result of a turn that no paired device has opened yet. */
export const SessionResultSchema = z.enum(["finished", "failed"]);
export type SessionResult = z.infer<typeof SessionResultSchema>;

export const SessionFolderSchema = z.object({
	id: z.string(),
	name: z.string(),
	experience: SessionExperienceSchema,
	sessionIds: z.array(z.string()),
});
export type SessionFolder = z.infer<typeof SessionFolderSchema>;

export const SessionListResultSchema = z.object({
	sessions: z.array(SessionSummarySchema),
	skippedProjects: z.number().int().nonnegative(),
	streamingSessionIds: z.array(z.string()),
	/** Sessions that a job or watch will wake with its result. */
	awaitingSessionIds: z.array(z.string()).default([]),
	/** Session IDs hidden from the sidebar on every paired device. */
	archivedSessionIds: z.array(z.string()).default([]),
	sessionFolders: z.array(SessionFolderSchema).default([]),
	projects: z.array(ProjectSchema).default([]),
	/** The latest turn result that remains unseen on every paired device. */
	unseenSessionResults: z.record(z.string(), SessionResultSchema).default({}),
});
export type SessionListResult = z.infer<typeof SessionListResultSchema>;

export const SessionArchiveResultSchema = z.object({
	sessionId: z.string(),
	archived: z.boolean(),
});
export type SessionArchiveResult = z.infer<typeof SessionArchiveResultSchema>;

export const ContextUsageSchema = z.object({
	tokens: z.number(),
	contextWindow: z.number(),
	percent: z.number(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const ModelRefSchema = z.object({
	provider: z.string(),
	id: z.string(),
});
export type ModelRef = z.infer<typeof ModelRefSchema>;

export const ModelInfoSchema = ModelRefSchema.extend({
	name: z.string().optional(),
	contextWindow: z.number().optional(),
	maxOutput: z.number().optional(),
	/** Upstream cost per million input/output tokens, when advertised. */
	priceIn: z.number().finite().optional(),
	priceOut: z.number().finite().optional(),
	/** Whether the model is intended for the main agent or helper agents. */
	scope: z.enum(["main", "helpers"]).optional(),
	/** Thinking levels this model accepts. Empty means it does not support thinking. */
	thinkingLevels: z.array(ThinkingLevelSchema).default([]),
});
export type ModelInfo = z.infer<typeof ModelInfoSchema>;

export const ModelChangeSchema = z.object({
	id: z.string(),
	/** Unix ms. */
	timestamp: z.number(),
	from: ModelRefSchema.optional(),
	to: ModelRefSchema,
	thinkingLevel: ThinkingLevelSchema.optional(),
	actor: z.enum(["you", "auto"]),
	turnsAgo: z.int().nonnegative().optional(),
});
export type ModelChange = z.infer<typeof ModelChangeSchema>;
export const ModelCatalogStatusSchema = z.enum(["cached", "refreshing", "ready", "failed"]);
export type ModelCatalogStatus = z.infer<typeof ModelCatalogStatusSchema>;
export const ModelCatalogResultSchema = z.object({
	models: z.array(ModelInfoSchema),
	status: ModelCatalogStatusSchema,
	defaultModel: ModelRefSchema.optional(),
	defaultThinkingLevel: ThinkingLevelSchema.optional(),
	/** Models the user chose to hide from the picker, as "provider/id". */
	hidden: z.array(z.string()).default([]),
});
export type ModelCatalogResult = z.infer<typeof ModelCatalogResultSchema>;

export const HiddenModelsResultSchema = z.object({ hidden: z.array(z.string()) }).strict();
export type HiddenModelsResult = z.infer<typeof HiddenModelsResultSchema>;

/** A message that waits for the agent. `images` says how many go with it. */
export const QueuedMessageSchema = z.object({
	id: z.string(),
	mode: z.enum(["steer", "followUp"]),
	text: z.string(),
	images: z.int().positive().optional(),
	files: z.array(z.string()).optional(),
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

export const ProjectTrustPartSchema = z.object({
	kind: z.enum([
		"extensions",
		"packages",
		"mcpServers",
		"plugins",
		"agents",
		"workflows",
		"skills",
		"prompts",
		"settings",
	]),
	items: z.array(
		z.object({
			name: z.string(),
			/** The command it starts, or the address it connects to. */
			runs: z.string().optional(),
		}),
	),
	/** How many there are beside those in `items`. */
	more: z.number().int().positive().optional(),
});
export type ProjectTrustPart = z.infer<typeof ProjectTrustPartSchema>;

/** What a repository brings along that loads only after a person trusts it. */
export const ProjectTrustQuestionSchema = z.object({
	repository: z.string(),
	parts: z.array(ProjectTrustPartSchema),
});
export type ProjectTrustQuestion = z.infer<typeof ProjectTrustQuestionSchema>;

/** Live state of an attached session. Mirrors omp's RpcSessionState, trimmed. */
export const SessionStateSchema = z.object({
	sessionId: z.string(),
	experience: SessionExperienceSchema.optional(),
	sessionPath: z.string().optional(),
	sessionName: z.string().optional(),
	model: ModelRefSchema.optional(),
	thinkingLevel: ThinkingLevelSchema.optional(),
	/** Model currently serving the session. It can differ during an automatic fallback. */
	activeModel: ModelRefSchema.optional(),
	activeThinkingLevel: ThinkingLevelSchema.optional(),
	isStreaming: z.boolean(),
	/** Background children keep a quiet parent host alive. Absent on older hosts. */
	backgroundAgentIds: z.array(z.string()).optional(),
	backgroundMcpTaskCount: z.number().int().nonnegative().optional(),
	/**
	 * Every helper this session has run, by the extension's agent id, as the host saw it.
	 *
	 * Built from the extension's lifecycle events as they fire, and seeded at start from
	 * the `subagents:record` entries in the session file, so a helper's end is known the
	 * moment it happens and survives a restart. The conversation cannot be relied on for
	 * this: a collect suppresses the notice, a record evicted before a late collect is
	 * answered with "Agent not found", and a branch can strand the notice on the side the
	 * reader left. Absent when the host has seen no helpers.
	 */
	agentRuns: z.record(z.string(), AgentRunSchema).optional(),
	/** Authoritative live and persisted workflow snapshots, keyed by stable run id. */
	workflowRuns: z.record(z.string(), WorkflowRunSchema).optional(),
	usageRequests: z.array(RequestUsageRecordSchema).optional(),
	usageAggregate: RootUsageAggregateSchema.optional(),
	admission: z
		.array(
			z.object({
				requestId: z.string(),
				agentId: z.string().optional(),
				status: z.enum(["waiting", "blocked"]),
				reason: z.string(),
			}),
		)
		.optional(),
	admissionLimits: AdmissionSettingsSchema.optional(),
	/** New in-memory session lifetime, used to identify interrupted historical work. */
	runtimeStartedAt: z.number().nonnegative().optional(),
	isCompacting: z.boolean(),
	steeringMode: z.enum(["all", "one-at-a-time"]),
	followUpMode: z.enum(["all", "one-at-a-time"]),
	interruptMode: z.enum(["immediate", "wait"]),
	autoCompactionEnabled: z.boolean(),
	fastModeEnabled: z.boolean(),
	fastModeActive: z.boolean(),
	tokensPerSecond: z.number().nullable(),
	messageCount: z.int().nonnegative(),
	queuedMessageCount: z.int().nonnegative(),
	/** The waiting messages, in the order the agent takes them. Absent on older hosts. */
	queuedMessages: z.array(QueuedMessageSchema).optional(),
	/** The user stopped the agent, so what waits needs a new message from them to go on. */
	queueParked: z.boolean().optional(),
	contextUsage: ContextUsageSchema.optional(),
	/**
	 * The session's plan, when the session has one.
	 *
	 * Absent means nothing has been planned yet: plan mode itself is server-owned and
	 * always available, so its absence says nothing about the build.
	 */
	plan: PlanStateSchema.optional(),
	/** Waits for `setProjectTrust`. The session works meanwhile, without these parts. */
	projectTrust: ProjectTrustQuestionSchema.optional(),
});
export type SessionState = z.infer<typeof SessionStateSchema>;

export function sessionHasBackgroundWork(state: SessionState | undefined): boolean {
	return (state?.backgroundAgentIds?.length ?? 0) > 0 || (state?.backgroundMcpTaskCount ?? 0) > 0;
}

export const CacheHealthSchema = z.object({
	retention: z.enum(["none", "known", "unknown"]),
	ttlMs: z.number().nonnegative().nullable(),
	lastRefreshAt: z.number().nullable(),
	prefixHash: z.string().nullable(),
	cacheRead: z.number(),
	cacheWrite: z.number(),
	estimatedRebuildCost: z.number().nonnegative().nullable(),
	reason: z.object({ evidence: z.enum(["observed", "inferred"]), name: z.string() }).nullable(),
	context: z
		.object({
			estimated: z.literal(true),
			instructions: z.number(),
			tools: z.number(),
			conversation: z.number(),
			inheritedHandoff: z.number().nullable(),
		})
		.nullable(),
});

export const SessionStatsSchema = z.object({
	sessionId: z.string(),
	sessionPath: z.string().optional(),
	userMessages: z.int().nonnegative(),
	assistantMessages: z.int().nonnegative(),
	toolCalls: z.int().nonnegative(),
	toolResults: z.int().nonnegative(),
	totalMessages: z.int().nonnegative(),
	tokens: z.object({
		input: z.number(),
		output: z.number(),
		reasoning: z.number(),
		cacheRead: z.number(),
		cacheWrite: z.number(),
		total: z.number(),
	}),
	cost: z.number(),
	premiumRequests: z.number(),
	contextUsage: ContextUsageSchema.optional(),
	cacheHealth: CacheHealthSchema.optional(),
});
export type SessionStats = z.infer<typeof SessionStatsSchema>;

/**
 * Whether the server currently holds a child process for a session, and if not,
 * why. Surfaced rather than hidden: an evicted session looks identical to an idle
 * one from the outside, and the user deserves to know which they are looking at.
 */
export const AttachmentStateSchema = z.enum(["attached", "detached", "evicted", "failed"]);
export type AttachmentState = z.infer<typeof AttachmentStateSchema>;

/**
 * One level of a directory walk, for choosing a working directory.
 *
 * Directories only — this never exposes file contents. `parent` is absent at the
 * filesystem root so a client can tell it cannot go up further.
 */
export const DirectoryListingSchema = z.object({
	path: z.string(),
	parent: z.string().optional(),
	entries: z.array(
		z.object({
			name: z.string(),
			path: z.string(),
			/** True when the directory looks like a git repository. */
			isRepo: z.boolean().optional(),
		}),
	),
	/**
	 * Entries skipped because they could not be read (permissions, races). Reported
	 * rather than hidden, so a partial listing is never shown as complete.
	 */
	skipped: z.int().nonnegative(),
});
export type DirectoryListing = z.infer<typeof DirectoryListingSchema>;

/**
 * A local branch and the worktree that currently checks it out, if any.
 *
 * Counts are derived from the sessions persisted by mica for that checkout.
 * `dirty` is the live git worktree state; `dirtyCount` is the number of porcelain
 * status rows currently reported by git.
 */
export const WorkspaceBranchSchema = z.object({
	name: z.string(),
	isDefault: z.boolean(),
	isCurrent: z.boolean(),
	dirty: z.boolean(),
	dirtyCount: z.int().nonnegative(),
	sessionCount: z.int().nonnegative(),
	lastCommitAt: z.int().nonnegative(),
	merged: z.boolean(),
	upstream: z.string().optional(),
	worktreePath: z.string().optional(),
});
export type WorkspaceBranch = z.infer<typeof WorkspaceBranchSchema>;

/** One checkout reported by `git worktree list`; dirtyCount comes from git status. */
export const WorkspaceWorktreeSchema = z.object({
	/** Git's worktree identity; the branch name for attached checkouts. */
	name: z.string(),
	path: z.string(),
	branch: z.string().optional(),
	/** Upstream ref as git names it, for example `origin/feature`. */
	upstream: z.string().optional(),
	isPrimary: z.boolean(),
	isCurrent: z.boolean(),
	dirty: z.boolean(),
	dirtyCount: z.int().nonnegative(),
	ahead: z.int().nonnegative(),
	behind: z.int().nonnegative(),
	sessionCount: z.int().nonnegative(),
});
export type WorkspaceWorktree = z.infer<typeof WorkspaceWorktreeSchema>;

/**
 * Result of inspecting an absolute directory.
 *
 * A directory outside a repository is a successful result with `status: "no_repo"`;
 * malformed paths and filesystem failures remain protocol errors. Keeping no-repo as
 * data lets the new-session picker explain why branch choices are unavailable without
 * treating an ordinary directory as a failed request.
 */
export const WorkspaceListingSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("repo"),
		cwd: z.string(),
		repoRoot: z.string(),
		repositoryId: z.string().min(1).optional(),
		defaultBranch: z.string().optional(),
		/** What a new branch starts from, for example `origin/master`. */
		defaultBase: z.string().optional(),
		/** `owner/repo` of the GitHub `origin` remote, when it has one. */
		originRepository: z.string().optional(),
		currentBranch: z.string().optional(),
		branches: z.array(WorkspaceBranchSchema),
		worktrees: z.array(WorkspaceWorktreeSchema),
	}),
	z.object({
		status: z.literal("no_repo"),
		cwd: z.string(),
	}),
]);
export type WorkspaceListing = z.infer<typeof WorkspaceListingSchema>;

export const CheckoutWorktreeSchema = WorkspaceWorktreeSchema.pick({
	name: true,
	path: true,
	branch: true,
	isPrimary: true,
	isCurrent: true,
});
export type CheckoutWorktree = z.infer<typeof CheckoutWorktreeSchema>;

/**
 * The branches and checkouts of a repository, without anything git has to read from each
 * checkout or its history. The left-out fields are unknown, so a reader cannot mistake a
 * checkout nobody looked at for a clean one.
 */
export const CheckoutListingSchema = z.discriminatedUnion("status", [
	WorkspaceListingSchema.options[0].extend({
		branches: z.array(
			WorkspaceBranchSchema.pick({
				name: true,
				isDefault: true,
				isCurrent: true,
				worktreePath: true,
			}),
		),
		worktrees: z.array(CheckoutWorktreeSchema),
	}),
	WorkspaceListingSchema.options[1],
]);
export type CheckoutListing = z.infer<typeof CheckoutListingSchema>;

/** Result returned after creating a new branch and linked checkout. */
export const WorktreeCreationResultSchema = z.object({
	repoRoot: z.string(),
	baseBranch: z.string(),
	branch: z.string(),
	worktree: z.string(),
	cwd: z.string(),
	/** True when this request created the checkout. */
	created: z.boolean().optional(),
	/** Ref a new branch started from, and whether it was fetched just now. */
	baseRef: z.string().optional(),
	fetched: z.boolean().optional(),
});
export type WorktreeCreationResult = z.infer<typeof WorktreeCreationResultSchema>;

/** Result of moving the main checkout's branch into a linked worktree. */
export const MainCheckoutMoveResultSchema = z.object({
	branch: z.string(),
	cwd: z.string(),
	/** Set when the tracked changes could not be reapplied and are kept in this stash. */
	stash: z.string().optional(),
});
export type MainCheckoutMoveResult = z.infer<typeof MainCheckoutMoveResultSchema>;

/** Result returned after removing one linked checkout and any selected branches. */
export const WorktreeDeletionOutcomeSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("deleted"),
		repoRoot: z.string(),
		worktreePath: z.string(),
		branch: z.string().optional(),
		upstream: z.string().optional(),
		deletedLocalBranch: z.boolean(),
		deletedUpstreamBranch: z.boolean(),
	}),
	z.object({
		status: z.literal("not_merged"),
		worktreePath: z.string(),
		branch: z.string(),
		gitStderr: z.string(),
	}),
]);
export type WorktreeDeletionOutcome = z.infer<typeof WorktreeDeletionOutcomeSchema>;

export const BranchDeletionOutcomeSchema = z.discriminatedUnion("status", [
	z.object({
		status: z.literal("deleted"),
		repoRoot: z.string(),
		branch: z.string(),
		upstream: z.string().optional(),
		deletedUpstreamBranch: z.boolean(),
	}),
	z.object({
		status: z.literal("not_merged"),
		branch: z.string(),
		gitStderr: z.string(),
	}),
]);
export type BranchDeletionOutcome = z.infer<typeof BranchDeletionOutcomeSchema>;

/**
 * The sibling turns that a user message can switch between.
 *
 * The target ids point to the end of each sibling branch. The UI can move to the
 * next or previous sibling without knowing how the session tree is stored.
 */
export const BranchNavigationSchema = z.object({
	position: z.int().min(1),
	total: z.int().min(2),
	previousEntryId: z.string().min(1).optional(),
	nextEntryId: z.string().min(1).optional(),
});
export type BranchNavigation = z.infer<typeof BranchNavigationSchema>;

/**
 * A point a conversation can be rewound to.
 *
 * omp identifies these by session-entry id, which is distinct from the `msg:<n>`
 * ids used for display — entry ids are omp's own and are what `branch` expects.
 */
export const BranchPointSchema = z.object({
	entryId: z.string(),
	text: z.string(),
	branch: BranchNavigationSchema.optional(),
});
export type BranchPoint = z.infer<typeof BranchPointSchema>;
