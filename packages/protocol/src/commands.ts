/**
 * Client -> server commands.
 */
import { z } from "zod";
import { AgentDefinitionInputSchema } from "./agents.ts";
import { ArtifactIdSchema } from "./artifacts.ts";
import { AskAnswerSchema, MAX_ASK_QUESTIONS } from "./ask.ts";
import {
	BROWSER_SIGN_IN_MAX_BYTES,
	BrowserInputEventSchema,
	BrowserMaxWidthSchema,
	BrowserQualitySchema,
} from "./browser.ts";
import { type ImagePart, ImagePartSchema } from "./content.ts";
import { GitHubRefSchema } from "./github.ts";
import { HistoryAnchorSchema, HistoryCursorSchema } from "./history.ts";
import { GetMarketplaceInventorySchema, SyncMarketplaceSchema } from "./marketplace.ts";
import { McpCommandSchemas } from "./mcp.ts";
import {
	EndPcGrantSchema,
	ExecutionTargetSchema,
	LimitToPcSchema,
	ListPcHostsSchema,
	PcRunOutputSchema,
	RegisterPcCopySchema,
	RegisterPcHostSchema,
	RegisterPcScreenSchema,
	ResolvePcGrantSchema,
	ResolvePcRunSchema,
	RevokePcAccessSchema,
} from "./pc.ts";
import { PlanDecisionSchema, PlanModeSchema, PlanWorkflowSchema } from "./plan.ts";
import { ProjectCommandSchemas } from "./projects.ts";
import {
	CancelProviderAuthSchema,
	ListProviderAuthSchema,
	RemoveProviderAuthSchema,
	StartProviderAuthSchema,
	SubmitProviderAuthSchema,
} from "./provider-auth.ts";
import { TranscriptSearchCommandSchema } from "./search.ts";
import { ServiceDefinitionInputSchema, ServiceLogQuerySchema } from "./services.ts";
import { SessionExperienceSchema, SessionFolderSchema } from "./sessions.ts";
import { SettingScopeSchema } from "./settings.ts";
import { TERMINAL_MAX_INPUT_BYTES, TerminalColsSchema, TerminalRowsSchema } from "./terminal.ts";
import { ThinkingLevelSchema } from "./thinking.ts";
/** Bounds for images sent with a user turn before base64 encoding. */
export const MAX_PROMPT_IMAGES = 4;
export const MAX_PROMPT_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_PROMPT_IMAGE_DATA_LENGTH = Math.ceil(MAX_PROMPT_IMAGE_BYTES / 3) * 4;

/**
 * Bounds for files sent with a user turn before base64 encoding. A PDF is converted
 * to text; a `text/plain` file is a data file the server saves to disk instead.
 */
export const MAX_PROMPT_FILES = 4;
export const MAX_PROMPT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_PROMPT_FILE_DATA_LENGTH = Math.ceil(MAX_PROMPT_FILE_BYTES / 3) * 4;

const PromptImageSchema = ImagePartSchema.extend({
	mimeType: z.string().regex(/^image\/(?:png|jpeg|webp|gif|avif)$/i),
	data: z.string().min(1).max(MAX_PROMPT_IMAGE_DATA_LENGTH),
});
const PromptImagesSchema = z.array(PromptImageSchema).min(1).max(MAX_PROMPT_IMAGES).optional();

const PromptFileSchema = z.object({
	name: z.string().min(1).max(256),
	mimeType: z.enum(["application/pdf", "text/plain"]),
	data: z.string().min(1).max(MAX_PROMPT_FILE_DATA_LENGTH),
});
const PromptFilesSchema = z.array(PromptFileSchema).min(1).max(MAX_PROMPT_FILES).optional();
export type PromptFile = z.infer<typeof PromptFileSchema>;

function hasPromptContent(value: {
	text: string;
	images?: readonly unknown[];
	files?: readonly unknown[];
}): boolean {
	return (
		value.text.trim().length > 0 ||
		(value.images?.length ?? 0) > 0 ||
		(value.files?.length ?? 0) > 0
	);
}

/**
 * Attach if needed and stream this session to the caller.
 *
 * `passive` follows a session that already has an agent without attaching one, and
 * without counting the caller as a watcher: a background session keeps its transcript
 * current on the client, but it is not being looked at, so nobody is there to answer
 * an approval and nothing should keep an idle agent alive for it.
 */
const SubscribeSchema = z.object({
	command: z.literal("subscribe"),
	sessionId: z.string(),
	onlyIfRunning: z.boolean().optional(),
	passive: z.boolean().optional(),
	revision: z.string().min(1).optional(),
	afterSequence: z.int().nonnegative().optional(),
});

const UnsubscribeSchema = z.object({
	command: z.literal("unsubscribe"),
	sessionId: z.string(),
});

/**
 * Turn delivery.
 *
 * `prompt` starts a turn when idle. `steer` injects mid-turn. `followUp` queues
 * for after the current turn. They are separate commands rather than one command
 * with a mode flag because omp treats them as distinct operations with different
 * queueing rules, and collapsing them would hide that.
 */
const PromptSchema = z
	.object({
		command: z.literal("prompt"),
		sessionId: z.string(),
		text: z.string(),
		images: PromptImagesSchema,
		files: PromptFilesSchema,
	})
	.refine(hasPromptContent, {
		message: "a prompt needs text, an image, or a file",
		path: ["text"],
	});

/** The sender's own id for a message that may wait, which `removeQueued` takes. */
const QueuedIdSchema = z.string().min(1).max(128).optional();

const SteerSchema = z
	.object({
		command: z.literal("steer"),
		sessionId: z.string(),
		messageId: QueuedIdSchema,
		text: z.string(),
		images: PromptImagesSchema,
		files: PromptFilesSchema,
	})
	.refine(hasPromptContent, {
		message: "a steer needs text, an image, or a file",
		path: ["text"],
	});

const FollowUpSchema = z
	.object({
		command: z.literal("followUp"),
		sessionId: z.string(),
		messageId: QueuedIdSchema,
		text: z.string(),
		images: PromptImagesSchema,
		files: PromptFilesSchema,
	})
	.refine(hasPromptContent, {
		message: "a follow-up needs text, an image, or a file",
		path: ["text"],
	});

/** A person's Stop: the agent goes on with what they have queued, until a second one. */
const AbortSchema = z.object({
	command: z.literal("abort"),
	sessionId: z.string(),
});

/** Take back a message that waits. */
const RemoveQueuedSchema = z.object({
	command: z.literal("removeQueued"),
	sessionId: z.string(),
	messageId: z.string().min(1),
});
/** Without `message` the agent had already taken it. */
export type RemoveQueuedResult = { message?: { text: string; images: ImagePart[] } };

/** Search the selected session's long-term memory. */
const SearchMemorySchema = z
	.object({
		command: z.literal("searchMemory"),
		sessionId: z.string(),
		query: z.string().min(1).optional(),
		id: z.string().min(1).optional(),
	})
	.refine((value) => value.query !== undefined || value.id !== undefined, {
		message: "memory search needs a query or id",
		path: ["query"],
	});

/** List the memories that are available to the selected session. */
const ListMemorySchema = z.object({
	command: z.literal("listMemory"),
	sessionId: z.string(),
});

/** Commit one explicit statement to long-term memory. */
const CommitMemorySchema = z.object({
	command: z.literal("commitMemory"),
	sessionId: z.string(),
	content: z.string().trim().min(1),
});

const NewSessionSchema = z
	.object({
		command: z.literal("newSession"),
		/** Absolute working directory for the new session. */
		cwd: z.string().min(1).optional(),
		/** Original repository root for an explicitly selected local checkout. */
		repoRoot: z.string().min(1).optional(),
		repositoryId: z.string().min(1).optional(),
		/** The linked worktree at `cwd` was created for this session and may be removed with it. */
		ownsCheckout: z.boolean().optional(),
		experience: SessionExperienceSchema.optional(),
		/** Run the session's shell and file tools on a paired Windows PC. Code only. */
		target: ExecutionTargetSchema.optional(),
		/** Fork from this session path, when branching off an existing conversation. */
		parentSessionPath: z.string().optional(),
		/** Start the chat in this project. A Code project starts its own threads. */
		projectId: z.string().min(1).optional(),
	})
	.refine((command) => command.projectId === undefined || command.experience === "chat", {
		message: "projectId requires a chat",
		path: ["projectId"],
	})
	.refine(
		(command) =>
			command.experience === "chat" ||
			command.cwd !== undefined ||
			command.target !== undefined ||
			command.parentSessionPath !== undefined,
		{ message: "Code sessions require cwd", path: ["cwd"] },
	)
	.refine((command) => command.target === undefined || command.experience !== "chat", {
		message: "Chat sessions cannot run on a PC",
		path: ["target"],
	})
	.refine((command) => command.repositoryId === undefined || command.repoRoot !== undefined, {
		message: "repositoryId requires repoRoot",
		path: ["repositoryId"],
	})
	.refine(
		(command) =>
			command.repoRoot === undefined ||
			(command.cwd !== undefined &&
				command.target === undefined &&
				command.parentSessionPath === undefined &&
				command.experience !== "chat"),
		{ message: "repoRoot requires a local Code checkout", path: ["repoRoot"] },
	);

/**
 * Answer a pending approval.
 *
 * `allow: false` blocks the call and the reason is returned to the model as the
 * tool's error, so it can react rather than silently retrying.
 */
const ResolveApprovalSchema = z.object({
	command: z.literal("resolveApproval"),
	sessionId: z.string(),
	approvalId: z.string(),
	allow: z.boolean(),
	reason: z.string().max(500).optional(),
	/**
	 * Do not ask about this exact call again for the rest of this session.
	 *
	 * Same tool, same arguments — nothing broader. Ignored alongside a denial: a
	 * standing veto built out of "not right now" would keep refusing a call the user
	 * meant to reconsider.
	 */
	remember: z.boolean().optional(),
});

/**
 * Drop every decision this session has remembered.
 *
 * Leaves the gate itself alone, so the next call of every kind asks again while the
 * agent keeps running. The way back from approving something too readily.
 */
const ForgetApprovalsSchema = z.object({
	command: z.literal("forgetApprovals"),
	sessionId: z.string(),
});

/** Answer whether the session's repository may load what it brings along. */
const SetProjectTrustSchema = z.object({
	command: z.literal("setProjectTrust"),
	sessionId: z.string(),
	trusted: z.boolean(),
});

/**
 * Turn the approval gate on or off for a session.
 *
 * Off by default, which is how it shipped when omp's own `tools.approvalMode` sat
 * underneath it and a `yolo` setup was meant to keep working. Base Pi has no approval
 * setting, so with the gate off nothing asks before a tool call runs.
 */
const SetApprovalGateSchema = z.object({
	command: z.literal("setApprovalGate"),
	sessionId: z.string(),
	enabled: z.boolean(),
});

/** List project-scoped service definitions for this session's canonical cwd. */
const ListServiceDefinitionsSchema = z.object({
	command: z.literal("listServiceDefinitions"),
	sessionId: z.string(),
});

/** Create or update one project-scoped service definition. */
const SaveServiceDefinitionSchema = z.object({
	command: z.literal("saveServiceDefinition"),
	sessionId: z.string(),
	definition: ServiceDefinitionInputSchema,
});

/** Delete a definition. Existing running instances are deliberately unaffected. */
const DeleteServiceDefinitionSchema = z.object({
	command: z.literal("deleteServiceDefinition"),
	sessionId: z.string(),
	definitionId: z.uuid(),
});

/** Start the current contents of a saved definition. */
const StartServiceSchema = z.object({
	command: z.literal("startService"),
	sessionId: z.string(),
	definitionId: z.uuid(),
});

/** List running and finished service instances visible to a session. */
const ListServicesSchema = z.object({
	command: z.literal("listServices"),
	sessionId: z.string().optional(),
	cwd: z.string().min(1).optional(),
});

const ServiceLogsSchema = ServiceLogQuerySchema.safeExtend({
	command: z.literal("serviceLogs"),
	sessionId: z.string(),
	serviceId: z.string().min(1).max(200),
});

/** Stop one service visible to the requested session. */
const StopServiceSchema = z.object({
	command: z.literal("stopService"),
	sessionId: z.string(),
	serviceId: z.string().min(1),
});

/** Stop a service if it runs, then start it again under the same definition snapshot. */
const RestartServiceSchema = z.object({
	command: z.literal("restartService"),
	sessionId: z.string(),
	serviceId: z.string().min(1),
});

/** Inspect git branches and linked worktrees for an absolute working directory. */
const ListWorkspaceSchema = z.object({
	command: z.literal("listWorkspace"),
	/** Absolute directory to inspect; subdirectories resolve to their repository root. */
	cwd: z.string().min(1),
	/** Answer with a `CheckoutListing`, which does not wait for the state of every checkout. */
	checkoutsOnly: z.boolean().optional(),
});

/** Read the git branch, tracking state and changed paths for an absolute directory. */
const GitChangesCommandSchema = z.object({
	command: z.literal("gitChanges"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
});

/** Read one staged or worktree diff for a repository-relative path. */
const GitFileDiffCommandSchema = z.object({
	command: z.literal("gitFileDiff"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
	path: z.string().min(1),
	side: z.enum(["staged", "unstaged"]),
});

/** Stage one or more repository-relative paths. */
const GitStageSchema = z.object({
	command: z.literal("gitStage"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
	paths: z.array(z.string().min(1)).min(1).max(1000),
});

/** Remove one or more paths from the index without changing the worktree. */
const GitUnstageSchema = z.object({
	command: z.literal("gitUnstage"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
	paths: z.array(z.string().min(1)).min(1).max(1000),
});

/** Discard worktree changes for one or more repository-relative paths. */
const GitDiscardSchema = z.object({
	command: z.literal("gitDiscard"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
	paths: z.array(z.string().min(1)).min(1).max(1000),
});

/** Commit the current staged paths with a message. */
const GitCommitSchema = z.object({
	command: z.literal("gitCommit"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
	message: z.string().min(1),
});

/** Read the name and email address of commits made on the server. */
const GetGitIdentitySchema = z.object({ command: z.literal("getGitIdentity") });

/** Write them to git's global configuration, and answer what is then in effect. */
const SetGitIdentitySchema = z.object({
	command: z.literal("setGitIdentity"),
	name: z.string(),
	email: z.string(),
});

/** Answers a `ServerUpdate`, or null from a server that was not installed from a package. */
const GetServerUpdateSchema = z.object({ command: z.literal("getServerUpdate") });

/** Each answers the `GitHubLogin` of the server's user that is then in effect. */
const GetGitHubLoginSchema = z.object({ command: z.literal("getGitHubLogin") });
const StartGitHubSignInSchema = z.object({ command: z.literal("startGitHubSignIn") });
const CancelGitHubSignInSchema = z.object({ command: z.literal("cancelGitHubSignIn") });
const SignOutOfGitHubSchema = z.object({ command: z.literal("signOutOfGitHub") });

/** Fetch the current branch's remote so the ahead and behind counts are fresh. */
const GitFetchSchema = z.object({
	command: z.literal("gitFetch"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
});

/** Fast-forward the current branch onto its upstream. */
const GitPullSchema = z.object({
	command: z.literal("gitPull"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
});

/** Push the current branch to its upstream. Never creates one. */
const GitPushSchema = z.object({
	command: z.literal("gitPush"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
});

/** Push the current branch to the remote and set it as upstream. */
const GitPublishSchema = z.object({
	command: z.literal("gitPublish"),
	cwd: z.string().min(1),
	sessionId: z.string().optional(),
});

/**
 * Resolve a checkout for a branch, creating a linked worktree under the main checkout's
 * `.worktrees/<dir>` when none holds it.
 *
 * `<dir>` is `name` with `/` replaced by `-`, suffixed `-2`, `-3`, ... when the path is
 * taken. The default branch always resolves to the main checkout. Without
 * `existingBranch`, `name` is a new branch from `baseBranch`, or from the fetched
 * `origin/<default>` when `baseBranch` is omitted.
 */
const CreateWorktreeSchema = z.object({
	command: z.literal("createWorktree"),
	/** Absolute directory inside the repository to create the worktree in. */
	cwd: z.string().min(1),
	baseBranch: z.string().optional(),
	name: z.string().min(1),
	existingBranch: z.boolean().optional(),
	repositoryId: z.string().min(1).optional(),
});

/** Resolve a checkout on a GitHub pull request's head, creating a worktree when needed. */
const CheckoutPullRequestSchema = z.object({
	command: z.literal("checkoutPullRequest"),
	cwd: z.string().min(1),
	number: z.int().positive(),
	repositoryId: z.string().min(1).optional(),
});

/**
 * Put the main checkout back on the default branch and move the branch it held, with
 * its tracked changes, into a new linked worktree. Untracked files stay where they are.
 */
const MoveMainCheckoutSchema = z.object({
	command: z.literal("moveMainCheckout"),
	cwd: z.string().min(1),
	repositoryId: z.string().min(1).optional(),
});

export const SessionWorkspaceSelectionSchema = z
	.object({
		cwd: z.string().min(1).optional(),
		branch: z.string().min(1).optional(),
		baseBranch: z.string().min(1).optional(),
	})
	.refine(({ cwd, branch, baseBranch }) => (cwd ? !branch && !baseBranch : !!branch), {
		message: "Choose either a checkout path or a branch with an optional base branch",
	});
export type SessionWorkspaceSelection = z.infer<typeof SessionWorkspaceSelectionSchema>;

const SwitchSessionWorkspaceSchema = SessionWorkspaceSelectionSchema.safeExtend({
	command: z.literal("switchSessionWorkspace"),
	sessionId: z.string().min(1),
});

/** Remove one linked checkout and optionally its local and upstream branches. */
const DeleteWorktreeSchema = z.object({
	command: z.literal("deleteWorktree"),
	/** Absolute directory inside the repository used to find the main checkout. */
	cwd: z.string().min(1),
	/** Absolute path of the linked worktree to remove. */
	worktreePath: z.string().min(1),
	deleteLocalBranch: z.boolean(),
	deleteUpstreamBranch: z.boolean(),
	/**
	 * Permit `git worktree remove --force` after the user confirms dirty-file removal.
	 * Session-owned and nested worktrees remain protected.
	 */
	forceDeleteWorktree: z.boolean(),
	/**
	 * Permit `git branch -D` after the server reports that the selected local branch
	 * is not fully merged.
	 */
	forceDeleteLocalBranch: z.boolean(),
});

const DeleteBranchSchema = z.object({
	command: z.literal("deleteBranch"),
	cwd: z.string().min(1),
	branch: z.string().min(1),
	force: z.boolean(),
	deleteUpstreamBranch: z.boolean(),
});
/** List models for a new-session directory before a session exists. */
const ListModelsForDirectorySchema = z
	.object({
		command: z.literal("listModelsForDirectory"),
		/** Absolute directory whose project settings/providers should be used. */
		cwd: z.string().min(1).optional(),
		experience: SessionExperienceSchema.optional(),
	})
	.refine((command) => command.experience === "chat" || command.cwd !== undefined, {
		message: "Code model discovery requires cwd",
		path: ["cwd"],
	});

/** Walk the filesystem to choose a working directory. Omit `path` to start at home. */
const ListDirectoriesSchema = z.object({
	command: z.literal("listDirectories"),
	path: z.string().optional(),
});

const SearchFilesSchema = z.object({
	command: z.literal("searchFiles"),
	cwd: z.string().min(1),
	query: z.string(),
	limit: z.int().positive().max(200).optional(),
});

/** Points this conversation can be rewound to. Requires an attached session. */
const GetBranchPointsSchema = z.object({
	command: z.literal("getBranchPoints"),
	sessionId: z.string(),
});

/** Rewind to an earlier entry and continue from there. */
const BranchSchema = z.object({
	command: z.literal("branch"),
	sessionId: z.string(),
	entryId: z.string(),
});

/**
 * Read a window of history.
 *
 * Anchored at the **end** by default, because a chat is read newest-first. omp's own
 * paging runs forward from offset 0 with an opaque snapshot-bound cursor, so using it
 * directly meant opening a 300-message session and landing on message 1 with the
 * recent work unreachable.
 *
 * Paging is therefore expressed as "give me up to `limit` messages before index
 * `before`" — indices are stable within a snapshot and let the client walk backwards
 * without holding server state. omp's cursor is still used internally to talk to the
 * child; it just never reaches a client.
 */
const GetMessagesSchema = z.object({
	command: z.literal("getMessages"),
	sessionId: z.string(),
	/** Return messages with a lower index than this. Omit for the newest window. */
	before: z.int().nonnegative().optional(),
	limit: z.int().min(1).max(256).optional(),
});

/** Read history omitted from omp's active transcript by compaction or a clear boundary. */
const GetCompactedMessagesSchema = z.object({
	command: z.literal("getCompactedMessages"),
	sessionId: z.string(),
	/** Return messages with a lower full-transcript index. Omit for the newest archive window. */
	before: z.int().nonnegative().optional(),
	limit: z.int().min(1).max(256).optional(),
	after: z.int().nonnegative().optional(),
	cursor: HistoryCursorSchema.optional(),
});

export const ResolveHistoryAnchorCommandSchema = z.object({
	command: z.literal("resolveHistoryAnchor"),
	anchor: HistoryAnchorSchema,
	/** Complete user turns, ending with the anchor's turn. Defaults to five. */
	limit: z.int().min(1).max(256).optional(),
});

const GetToolResultSchema = z.object({
	command: z.literal("getToolResult"),
	sessionId: z.string(),
	toolCallId: z.string().min(1),
});

const GetStateSchema = z.object({
	command: z.literal("getState"),
	sessionId: z.string(),
});

const GetStatsSchema = z.object({
	command: z.literal("getStats"),
	sessionId: z.string(),
});

/**
 * Read the server's per-turn usage ledger.
 *
 * For analysis, not for the chat surface. Records come back newest first.
 */
const GetTurnUsageSchema = z.object({
	command: z.literal("getTurnUsage"),
	/** Restrict to one session. Omit for every session the ledger holds. */
	sessionId: z.string().optional(),
	/** How many records to return. */
	limit: z.int().min(1).max(1000).optional(),
});

/**
 * Read spend history derived from the session transcripts on disk.
 *
 * Unlike the turn ledger this is not capped and is not limited to turns this
 * server ran, so it is the source for a usage dashboard.
 */
const GetUsageHistorySchema = z.object({
	command: z.literal("getUsageHistory"),
	/** Only days this recent. Omit for the whole history. */
	days: z.int().min(1).max(3650).optional(),
});

/**
 * Is anyone there. Answered at once with nothing in it.
 *
 * A browser cannot see a server that accepted its socket and then stopped: the
 * socket stays open and every request simply never returns. When a request has
 * waited with no frame of any kind arriving, or a tab comes back from the
 * background, the client sends this and replaces the socket if it goes unanswered.
 */
const PingSchema = z.object({
	command: z.literal("ping"),
});

const ListSessionsSchema = z.object({
	command: z.literal("listSessions"),
	/** Restrict to one working directory. Omit for all known sessions. */
	cwd: z.string().optional(),
});

/** Clear the shared unseen turn result after a device opens a session. */
const MarkSessionViewedSchema = z.object({
	command: z.literal("markSessionViewed"),
	sessionId: z.string(),
});

const SetModelSchema = z.object({
	command: z.literal("setModel"),
	sessionId: z.string(),
	provider: z.string(),
	modelId: z.string(),
	thinkingLevel: ThinkingLevelSchema.optional(),
});

const CycleModelSchema = z.object({
	command: z.literal("cycleModel"),
	sessionId: z.string(),
});

const ListModelsSchema = z.object({
	command: z.literal("listModels"),
	sessionId: z.string(),
});

/**
 * Read provider quota for this machine.
 *
 * No session and no directory: the credentials live in one store for the whole
 * agent directory, so the answer is the same whoever asks.
 */
const GetUsageSchema = z.object({
	command: z.literal("getUsage"),
	/**
	 * Go back to the providers rather than take the server's held answer.
	 *
	 * Opening the panel does not set this, so reopening it costs nothing. The refresh
	 * control does, because a button that returns the same numbers has not refreshed.
	 */
	refresh: z.boolean().optional(),
});

/**
 * Read the stored series of quota readings.
 *
 * Separate from `getUsage`, which asks the providers what is true now. This asks the
 * server what it has already written down, so a view can put the readings beside the
 * turn ledger and show how one moved with the other.
 *
 * Account-level, like the readings themselves. A sample says what the whole
 * subscription had used, never what one session or one turn accounted for.
 */
const GetQuotaSamplesSchema = z.object({
	command: z.literal("getQuotaSamples"),
	/** Oldest reading to return, as a millisecond timestamp. Omitted means all of them. */
	since: z.number().finite().optional(),
});

/**
 * What reverting a turn would change, without changing anything.
 *
 * Read-only on purpose: the answer is what a person reads before agreeing to it, and
 * the list is what they can then trim.
 */
const PreviewRevertSchema = z.object({
	command: z.literal("previewRevert"),
	sessionId: z.string(),
	turnId: z.string(),
});

/**
 * Put the working directory back to before a turn, and the conversation with it.
 *
 * Not undoable, by design: reverting exists to make the work go away. The turn itself
 * stays in the session file, so branching reaches it again once a later prompt gives it
 * a sibling, and git holds any tracked file somebody wants back.
 */
const RevertTurnSchema = z.object({
	command: z.literal("revertTurn"),
	sessionId: z.string(),
	turnId: z.string(),
	/** Files to put back. Omitted means every file the preview listed. */
	paths: z.array(z.string()).optional(),
	/** Leave the conversation alone and restore only the files. */
	filesOnly: z.boolean().optional(),
});

const SetThinkingLevelSchema = z.object({
	command: z.literal("setThinkingLevel"),
	sessionId: z.string(),
	level: ThinkingLevelSchema,
});

const CompactSchema = z.object({
	command: z.literal("compact"),
	sessionId: z.string(),
	instructions: z.string().optional(),
});

const SetAutoCompactionSchema = z.object({
	command: z.literal("setAutoCompaction"),
	sessionId: z.string(),
	enabled: z.boolean(),
});

/**
 * The slash commands this session can run.
 *
 * Session-scoped rather than global: skills, extensions, project command files, and
 * MCP prompts all contribute, so two sessions in different directories genuinely
 * offer different lists.
 */
const ListCommandsSchema = z.object({
	command: z.literal("listCommands"),
	sessionId: z.string(),
});

/**
 * The slash commands a directory would offer, with no session in it yet.
 *
 * For the new-session composer, which has a folder but no child to ask. The server
 * reads the folder from disk instead: builtins, the skills discovered there, and the
 * command files it contains. Extension commands and MCP prompts are absent, because
 * both only exist once a runtime is up, so this is a subset rather than a promise.
 */
const ListCommandsForDirectorySchema = z.object({
	command: z.literal("listCommandsForDirectory"),
	/** Absolute directory whose skills and command files should be read. */
	cwd: z.string().min(1),
});

/** Set whether one session is hidden from the sidebar on every paired device. */
const SetSessionArchivedSchema = z.object({
	command: z.literal("setSessionArchived"),
	sessionId: z.string().min(1),
	archived: z.boolean(),
});
/**
 * Give a session a name.
 *
 * Carried out with `/rename`, because `RpcClient` exposes no method for it even
 * though `set_session_name` exists in omp's RPC protocol. That makes it a prompt, so
 * it cannot run while a turn is in flight.
 *
 * omp records every rename with source `user`, including ones mica generates —
 * it has no way to say "auto" over this route.
 */

const RenameSessionSchema = z.object({
	command: z.literal("renameSession"),
	sessionId: z.string(),
	title: z.string().min(1).max(200),
});

/**
 * Delete a session and everything omp kept beside it.
 *
 * Irreversible and not undoable: deleting does not archive the session or keep a copy.
 * The transcript, the helpers' transcripts, the `local://` artifacts and the overflow
 * logs all go together, because leaving the sibling directory behind would accumulate
 * orphans that nothing in the UI can ever reach again.
 *
 * Only the id crosses the wire. The server resolves the paths itself, so a client
 * can never name what gets removed.
 */
const DeleteSessionSchema = z.object({
	command: z.literal("deleteSession"),
	sessionId: z.string(),
});

/**
 * Set exploratory planning intent without changing tool permissions or discarding drafts.
 *
 * Server-owned and answered from the server's own plan state, so it works before a
 * session has a child attached. See `PlanCoordinator.setMode`.
 */
const SetPlanModeSchema = z.object({
	command: z.literal("setPlanMode"),
	sessionId: z.string(),
	mode: PlanModeSchema,
	workflow: PlanWorkflowSchema.optional(),
});

/**
 * The model roles this session could hand execution to.
 *
 * Session-scoped because project config can add or replace a role, so two sessions in
 * different directories genuinely offer different lists.
 */
const ListModelRolesSchema = z.object({
	command: z.literal("listModelRoles"),
	sessionId: z.string(),
});

/** Read the current draft and planning intent. */
const GetPlanSchema = z.object({
	command: z.literal("getPlan"),
	sessionId: z.string(),
});

/** Start, discuss, or discard the current draft using its latest revision ID. */
const ResolvePlanApprovalSchema = z.object({
	command: z.literal("resolvePlanApproval"),
	sessionId: z.string(),
	approvalId: z.string(),
	decision: PlanDecisionSchema,
});

/**
 * Answer a question the agent is waiting on.
 *
 * The whole batch travels at once. A question is one payload and one round trip, so a
 * client answers every question before anything reaches the agent.
 *
 * `chat` declines the list instead of answering it. The agent is told, and raises the
 * questions in prose. `answers` is empty in that case and ignored if it is not.
 *
 * `note` is one per batch, not per question: it is the "yes, but" a list of options has
 * no room for, and it reads as one remark rather than several.
 */
const AnswerAskSchema = z
	.object({
		command: z.literal("answerAsk"),
		sessionId: z.string(),
		askId: z.string(),
		answers: z.array(AskAnswerSchema).max(MAX_ASK_QUESTIONS).default([]),
		note: z.string().max(4_000).optional(),
		chat: z.boolean().optional(),
	})
	.refine((command) => command.chat === true || command.answers.length > 0, {
		message: "an answer needs at least one question answered, unless it is a chat",
		path: ["answers"],
	});

/**
 * Read the settings schema and the current values of both scopes.
 *
 * Session-scoped because the project file is `<session cwd>/.omp/config.yml` — two
 * sessions in different directories genuinely have different project settings.
 */
const GetSettingsSchema = z.object({
	command: z.literal("getSettings"),
	sessionId: z.string(),
});

/** Read settings for a directory before a session exists. */
const GetSettingsForDirectorySchema = z
	.object({
		command: z.literal("getSettingsForDirectory"),
		cwd: z.string().min(1).optional(),
		experience: SessionExperienceSchema.optional(),
	})
	.refine((command) => command.experience === "chat" || command.cwd !== undefined, {
		message: "Code settings require cwd",
		path: ["cwd"],
	});

/**
 * Write one setting, or clear it with `value: null`.
 *
 * Clearing removes the key from that file so the next scope down takes over, which is
 * different from writing the default value — and a user who wants "let global decide"
 * needs the first, not the second.
 */
const SetSettingSchema = z.object({
	command: z.literal("setSetting"),
	sessionId: z.string(),
	scope: SettingScopeSchema,
	key: z.string().min(1),
	value: z.unknown(),
});

/** Write one setting for a directory before a session exists. */
const SetSettingForDirectorySchema = z
	.object({
		command: z.literal("setSettingForDirectory"),
		cwd: z.string().min(1).optional(),
		experience: SessionExperienceSchema.optional(),
		scope: SettingScopeSchema,
		key: z.string().min(1),
		value: z.unknown(),
	})
	.refine((command) => command.experience === "chat" || command.cwd !== undefined, {
		message: "Code settings require cwd",
		path: ["cwd"],
	});

/** List effective installed skills without starting a session or installing packages. */
const ListSkillsForDirectorySchema = z.object({
	command: z.literal("listSkillsForDirectory"),
	cwd: z.string().min(1).optional(),
	experience: SessionExperienceSchema.optional(),
});

const ReadSkillForDirectorySchema = z.object({
	command: z.literal("readSkillForDirectory"),
	cwd: z.string().min(1).optional(),
	experience: SessionExperienceSchema.optional(),
	scope: SettingScopeSchema,
	path: z.string().min(1),
});

const SaveSkillForDirectorySchema = z.object({
	command: z.literal("saveSkillForDirectory"),
	cwd: z.string().min(1).optional(),
	experience: SessionExperienceSchema.optional(),
	scope: SettingScopeSchema,
	content: z.string(),
	target: z.discriminatedUnion("type", [
		z.object({ type: z.literal("create"), name: z.string().min(1) }),
		z.object({ type: z.literal("edit"), path: z.string().min(1), revision: z.string().min(1) }),
	]),
});

const ListMcpServersForDirectorySchema = z.object({
	command: z.literal("listMcpServersForDirectory"),
	cwd: z.string().min(1),
});

const ListAgentsForDirectorySchema = z.object({
	command: z.literal("listAgentsForDirectory"),
	cwd: z.string().min(1),
	scope: SettingScopeSchema,
});

const SaveAgentForDirectorySchema = z.object({
	command: z.literal("saveAgentForDirectory"),
	cwd: z.string().min(1),
	scope: SettingScopeSchema,
	previousName: z.string().optional(),
	agent: AgentDefinitionInputSchema,
});

const DeleteAgentForDirectorySchema = z.object({
	command: z.literal("deleteAgentForDirectory"),
	cwd: z.string().min(1),
	scope: SettingScopeSchema,
	name: z.string(),
});

/** Replace the models hidden from the picker on every paired device. */
const SetHiddenModelsSchema = z.object({
	command: z.literal("setHiddenModels"),
	hidden: z.array(z.string()),
});

const SetSessionFoldersSchema = z.object({
	command: z.literal("setSessionFolders"),
	folders: z.array(SessionFolderSchema),
});

/**
 * Browse a session's files.
 *
 * Distinct from `listDirectories`, which walks the whole filesystem to pick a working
 * directory and returns directories only. These three commands carry file contents.
 * Their roots say where the tree opens, rather than limiting what can be read.
 */
const ListFilesSchema = z.object({
	command: z.literal("listFiles"),
	sessionId: z.string(),
	/** Absolute. Omit for both roots. */
	path: z.string().optional(),
	scope: z.literal("repo-tree").optional(),
});

const ReadFileSchema = z.object({
	command: z.literal("readFile"),
	sessionId: z.string(),
	path: z.string().min(1),
});

/** Size and mtime only. What the freshness poll calls, so it must never read contents. */
const StatFileSchema = z.object({
	command: z.literal("statFile"),
	sessionId: z.string(),
	path: z.string().min(1),
});

/**
 * Read a helper's own transcript.
 *
 * The subagents extension appends a helper's conversation to its own JSONL file while
 * the helper works. Reading by byte offset follows a running one by appending rather
 * than re-reading all of it, so pass back the `nextByte` from the previous answer.
 *
 * Only an agent id travels here. The server builds the path from the session's own
 * working directory and id, because a path from a client would be an arbitrary file
 * read.
 */
const GetSubagentTranscriptSchema = z.object({
	command: z.literal("getSubagentTranscript"),
	sessionId: z.string(),
	subagentId: z.string(),
	/** Omit to read from the beginning. */
	fromByte: z.int().nonnegative().optional(),
});

/** Stop a workflow run without stopping the parent session turn. */
const StopWorkflowSchema = z.object({
	command: z.literal("stopWorkflow"),
	sessionId: z.string(),
	workflowId: z.string().min(1),
});

/** Skip one workflow worker using its stable index within the workflow run. */
const StopWorkflowWorkerSchema = z.object({
	command: z.literal("stopWorkflowWorker"),
	sessionId: z.string(),
	workflowId: z.string().min(1),
	workerIndex: z.int().nonnegative(),
});

const PreviewWorkflowRecoverySchema = z.object({
	command: z.literal("previewWorkflowRecovery"),
	sessionId: z.string(),
	runId: z.string().min(1),
});
const ResumeWorkflowSchema = z.object({
	command: z.literal("resumeWorkflow"),
	sessionId: z.string(),
	runId: z.string().min(1),
	mode: z.enum(["continue", "discard"]),
});

/** Mint a pairing code without the server-host CLI, which is unreachable in a container. */
const CreatePairingCodeSchema = z.object({
	command: z.literal("createPairingCode"),
	/** Pair this known device again, so that it keeps its id. */
	deviceId: z.string().min(1).optional(),
});

/**
 * A code for the `mica-runner` that the calling desktop app sets up on its PC. The runner then offers
 * that PC under the app's device id. A command of its own, so that an older server refuses it
 * instead of pairing the PC a second time.
 */
const CreateRunnerPairingCodeSchema = z.object({
	command: z.literal("createRunnerPairingCode"),
});

/** List paired devices for management when the server host is out of reach in a container. */
const ListDevicesSchema = z.object({
	command: z.literal("listDevices"),
});

/** Revoke a paired device without the server-host CLI, which is unreachable in a container. */
const RevokeDeviceSchema = z.object({
	command: z.literal("revokeDevice"),
	deviceId: z.string().min(1),
});

/**
 * Start a shell for this session, in the session's own working directory.
 *
 * There is no `cwd` field. A terminal belongs to a session, the session already has a
 * directory, and a shell can `cd` anywhere in one keystroke, so a second source of
 * truth for the starting directory would buy nothing.
 */
const OpenTerminalSchema = z.object({
	command: z.literal("openTerminal"),
	sessionId: z.string(),
	cols: TerminalColsSchema,
	rows: TerminalRowsSchema,
});

/** This session's terminals, ordered by index. */
const ListTerminalsSchema = z.object({
	command: z.literal("listTerminals"),
	sessionId: z.string(),
});

/**
 * Take over a terminal and get its recent output back.
 *
 * Carries geometry because the client taking over may be a different size than the
 * one that had it, and the PTY can only be one size.
 */
const AttachTerminalSchema = z.object({
	command: z.literal("attachTerminal"),
	terminalId: z.uuid(),
	cols: TerminalColsSchema,
	rows: TerminalRowsSchema,
});

/** Stop receiving this terminal's output. The shell keeps running. */
const DetachTerminalSchema = z.object({
	command: z.literal("detachTerminal"),
	terminalId: z.uuid(),
});

const TerminalInputSchema = z.object({
	command: z.literal("terminalInput"),
	terminalId: z.uuid(),
	data: z.string().min(1).max(TERMINAL_MAX_INPUT_BYTES),
});

const TerminalResizeSchema = z.object({
	command: z.literal("terminalResize"),
	terminalId: z.uuid(),
	cols: TerminalColsSchema,
	rows: TerminalRowsSchema,
});

const CloseTerminalSchema = z.object({
	command: z.literal("closeTerminal"),
	terminalId: z.uuid(),
});

/** This session's browser tabs, ordered by index. */
const ListBrowserTabsSchema = z.object({
	command: z.literal("listBrowserTabs"),
	sessionId: z.string(),
});

/**
 * Take over a tab's live view, and get its current frame back with the reply.
 *
 * The frame comes back here rather than arriving as the first event because CDP
 * emits only when the page repaints. A still page would otherwise leave the pane
 * blank until something happened to it, which looks exactly like a broken view.
 *
 * Quality and width are the client's choice: it knows whether it is next to the
 * server or across a slow link, and the server does not.
 */
const AttachBrowserTabSchema = z.object({
	command: z.literal("attachBrowserTab"),
	tabId: z.uuid(),
	quality: BrowserQualitySchema,
	maxWidth: BrowserMaxWidthSchema,
});

/** Stop receiving frames. The page keeps running and the agent keeps driving it. */
const DetachBrowserTabSchema = z.object({
	command: z.literal("detachBrowserTab"),
	tabId: z.uuid(),
});

/**
 * Put a real event on the page, while the user holds control.
 *
 * Refused while a browser tool call is in flight. Two hands on one page is the
 * defect found in omp's shared-tab registry, where three agents fought over one
 * keyboard, and a user racing the agent is that same fault with a person on one
 * side of it.
 */
const BrowserInputSchema = z.object({
	command: z.literal("browserInput"),
	tabId: z.uuid(),
	event: BrowserInputEventSchema,
});

const BrowserNavigateSchema = z.object({
	command: z.literal("browserNavigate"),
	sessionId: z.string(),
	tabId: z.uuid(),
	action: z.enum(["goto", "back", "forward", "reload"]),
	url: z.string().optional(),
});

/** Kill a tab. For a wedged page the agent cannot recover on its own. */
const CloseBrowserTabSchema = z.object({
	command: z.literal("closeBrowserTab"),
	tabId: z.uuid(),
});

/** Sites the agents' browsers start signed in to. */
const ListBrowserSignInsSchema = z.object({ command: z.literal("listBrowserSignIns") });

/** Save an export from the person's own browser as the sign-in for `origin`. */
const SaveBrowserSignInSchema = z.object({
	command: z.literal("saveBrowserSignIn"),
	origin: z.url({ protocol: /^https?$/ }),
	data: z.string().min(1).max(BROWSER_SIGN_IN_MAX_BYTES),
});

const RemoveBrowserSignInSchema = z.object({
	command: z.literal("removeBrowserSignIn"),
	origin: z.string().min(1),
});

const ListAllArtifactsSchema = z.object({ command: z.literal("listAllArtifacts") });
const ListArtifactsSchema = z.object({
	command: z.literal("listArtifacts"),
	sessionId: z.string(),
});
const GetArtifactSchema = z.object({
	command: z.literal("getArtifact"),
	sessionId: z.string(),
	artifactId: ArtifactIdSchema,
	version: z.int().positive().optional(),
});
const ShareArtifactSchema = z.object({
	command: z.literal("shareArtifact"),
	sessionId: z.string(),
	artifactId: ArtifactIdSchema,
	version: z.int().positive(),
});
/** Give one version a private address for a while, to read it in a browser tab. */
const OpenArtifactPageSchema = z.object({
	command: z.literal("openArtifactPage"),
	sessionId: z.string(),
	artifactId: ArtifactIdSchema,
	version: z.int().positive(),
});
const ListArtifactSharesSchema = z.object({
	command: z.literal("listArtifactShares"),
	sessionId: z.string(),
});
const RevokeArtifactShareSchema = z.object({
	command: z.literal("revokeArtifactShare"),
	sessionId: z.string(),
	token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
const DeleteArtifactSchema = z.object({
	command: z.literal("deleteArtifact"),
	sessionId: z.string(),
	artifactId: ArtifactIdSchema,
});

export const ClientCommandSchema = z.discriminatedUnion("command", [
	z.object({ command: z.literal("githubSummaries"), refs: z.array(GitHubRefSchema).max(30) }),
	z.object({ command: z.literal("githubDetails"), refs: z.array(GitHubRefSchema).max(30) }),
	z.object({ command: z.literal("githubSuggestion"), sessionId: z.string() }),
	z.object({
		command: z.literal("githubAttach"),
		sessionId: z.string(),
		url: z.string().max(2048),
	}),
	z.object({ command: z.literal("githubDetach"), sessionId: z.string(), ref: GitHubRefSchema }),
	z.object({ command: z.literal("githubWatches"), sessionId: z.string() }),
	z.object({
		command: z.literal("githubStartWatch"),
		sessionId: z.string(),
		url: z.string().max(2048),
	}),
	z.object({ command: z.literal("githubStopWatch"), sessionId: z.string(), watchId: z.string() }),
	ListAllArtifactsSchema,
	ListArtifactsSchema,
	GetArtifactSchema,
	ShareArtifactSchema,
	OpenArtifactPageSchema,
	ListArtifactSharesSchema,
	RevokeArtifactShareSchema,
	DeleteArtifactSchema,
	SubscribeSchema,
	UnsubscribeSchema,
	LimitToPcSchema,
	RegisterPcCopySchema,
	RegisterPcHostSchema,
	RegisterPcScreenSchema,
	ResolvePcGrantSchema,
	EndPcGrantSchema,
	PcRunOutputSchema,
	ResolvePcRunSchema,
	ListPcHostsSchema,
	RevokePcAccessSchema,
	PromptSchema,
	SteerSchema,
	FollowUpSchema,
	AbortSchema,
	RemoveQueuedSchema,
	SearchMemorySchema,
	ListMemorySchema,
	CommitMemorySchema,
	NewSessionSchema,
	ListWorkspaceSchema,
	GitChangesCommandSchema,
	GitFileDiffCommandSchema,
	GitStageSchema,
	GitUnstageSchema,
	GitDiscardSchema,
	GitCommitSchema,
	GetGitIdentitySchema,
	SetGitIdentitySchema,
	GetServerUpdateSchema,
	GetGitHubLoginSchema,
	StartGitHubSignInSchema,
	CancelGitHubSignInSchema,
	SignOutOfGitHubSchema,
	GitFetchSchema,
	GitPullSchema,
	GitPushSchema,
	GitPublishSchema,
	ListModelsForDirectorySchema,
	CreateWorktreeSchema,
	CheckoutPullRequestSchema,
	MoveMainCheckoutSchema,
	SwitchSessionWorkspaceSchema,
	DeleteWorktreeSchema,
	DeleteBranchSchema,
	ListDirectoriesSchema,
	SearchFilesSchema,
	GetTurnUsageSchema,
	GetUsageHistorySchema,
	ResolveApprovalSchema,
	SetApprovalGateSchema,
	ForgetApprovalsSchema,
	SetProjectTrustSchema,
	ListServiceDefinitionsSchema,
	SaveServiceDefinitionSchema,
	DeleteServiceDefinitionSchema,
	StartServiceSchema,
	ListServicesSchema,
	ServiceLogsSchema,
	StopServiceSchema,
	RestartServiceSchema,
	GetBranchPointsSchema,
	BranchSchema,
	GetMessagesSchema,
	GetCompactedMessagesSchema,
	ResolveHistoryAnchorCommandSchema,
	TranscriptSearchCommandSchema,
	GetToolResultSchema,
	GetStateSchema,
	GetStatsSchema,
	PingSchema,
	ListSessionsSchema,
	MarkSessionViewedSchema,
	SetModelSchema,
	CycleModelSchema,
	ListModelsSchema,
	GetUsageSchema,
	GetQuotaSamplesSchema,
	PreviewRevertSchema,
	RevertTurnSchema,
	SetThinkingLevelSchema,
	CompactSchema,
	SetAutoCompactionSchema,
	ListCommandsSchema,
	ListCommandsForDirectorySchema,
	RenameSessionSchema,
	DeleteSessionSchema,
	SetSessionArchivedSchema,
	SetPlanModeSchema,
	GetPlanSchema,
	ListModelRolesSchema,
	ResolvePlanApprovalSchema,
	AnswerAskSchema,
	ListFilesSchema,
	ReadFileSchema,
	StatFileSchema,
	GetSubagentTranscriptSchema,
	StopWorkflowSchema,
	StopWorkflowWorkerSchema,
	PreviewWorkflowRecoverySchema,
	ResumeWorkflowSchema,
	GetSettingsSchema,
	GetSettingsForDirectorySchema,
	SetSettingSchema,
	SetSettingForDirectorySchema,
	ListSkillsForDirectorySchema,
	GetMarketplaceInventorySchema,
	SyncMarketplaceSchema,
	ReadSkillForDirectorySchema,
	SaveSkillForDirectorySchema,
	ListMcpServersForDirectorySchema,
	...McpCommandSchemas,
	ListAgentsForDirectorySchema,
	SaveAgentForDirectorySchema,
	DeleteAgentForDirectorySchema,
	SetHiddenModelsSchema,
	SetSessionFoldersSchema,
	CreatePairingCodeSchema,
	CreateRunnerPairingCodeSchema,
	ListDevicesSchema,
	RevokeDeviceSchema,
	ListTerminalsSchema,
	OpenTerminalSchema,
	AttachTerminalSchema,
	DetachTerminalSchema,
	TerminalInputSchema,
	TerminalResizeSchema,
	CloseTerminalSchema,
	ListBrowserTabsSchema,
	AttachBrowserTabSchema,
	DetachBrowserTabSchema,
	BrowserInputSchema,
	BrowserNavigateSchema,
	CloseBrowserTabSchema,
	ListBrowserSignInsSchema,
	SaveBrowserSignInSchema,
	RemoveBrowserSignInSchema,
	...ProjectCommandSchemas,
	ListProviderAuthSchema,
	StartProviderAuthSchema,
	SubmitProviderAuthSchema,
	CancelProviderAuthSchema,
	RemoveProviderAuthSchema,
]);
export type ClientCommand = z.infer<typeof ClientCommandSchema>;

/** What the client actually sends. `id` is echoed back on the matching result. */
export const ClientFrameSchema = z.object({
	id: z.string().min(1),
	payload: ClientCommandSchema,
});
export type ClientFrame = z.infer<typeof ClientFrameSchema>;
