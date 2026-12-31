/**
 * What one finished turn used.
 *
 * The server writes one record when a turn ends. A record ties the turn to the model
 * that served it, and to the token and cost change the agent reports.
 */
import { z } from "zod";
import { ModelRefSchema } from "./sessions.ts";

const FiniteNumberSchema = z.number().finite();

/**
 * Token counts the turn added.
 *
 * These are differences between two readings of the agent's own running totals. A
 * value can be negative, because compaction and branching both shrink a session.
 */
export const TurnTokenDeltaSchema = z
	.object({
		input: FiniteNumberSchema,
		output: FiniteNumberSchema,
		reasoning: FiniteNumberSchema,
		cacheRead: FiniteNumberSchema,
		cacheWrite: FiniteNumberSchema,
		total: FiniteNumberSchema,
	})
	.strict();
export type TurnTokenDelta = z.infer<typeof TurnTokenDeltaSchema>;

/**
 * What helpers this turn started reported spending.
 *
 * A helper runs in a session of its own, so its spend never enters the agent's own
 * running totals and `tokens` above cannot see it. This is the same figure the
 * interface shows on each helper, added up.
 *
 * Cost is the extension's estimate from the model's listed rates rather than a billed
 * number, which is why it is kept apart from the turn's own cost instead of folded
 * into it. Two estimates of different things read better than one number that is
 * partly measured and partly guessed.
 *
 * `tokens` counts only helpers that reported an exact number. A helper that ran in
 * the foreground reports its tokens as wording, like "7.3k token", and a figure
 * parsed back out of that would be a guess dressed as a count. Cost is exact in both
 * modes, so cost is the one that is always here.
 */
export const DelegatedSpendSchema = z
	.object({
		/** Helpers that reported back during the turn. */
		helpers: z.int().nonnegative(),
		cost: FiniteNumberSchema.optional(),
		tokens: FiniteNumberSchema.optional(),
		/** Helpers whose tokens were only ever wording, so `tokens` omits them. */
		unmeasuredHelpers: z.int().nonnegative().optional(),
	})
	.strict();
export type DelegatedSpend = z.infer<typeof DelegatedSpendSchema>;

/**
 * Where a turn began, so it can be put back.
 *
 * `before` is the working directory as it stood when the prompt was sent, captured
 * before anything ran. `after` is the same directory once the turn settled, which is
 * how a file changed by somebody else afterwards is told apart from one the turn
 * changed itself. Both are git tree hashes.
 *
 * Absent when the session's directory is not a git repository, which is the one case
 * a revert cannot be offered for.
 */
export const TurnCheckpointSchema = z
	.object({
		before: z.string(),
		after: z.string().optional(),
		/** The user message this turn started from, for rewinding the conversation. */
		anchor: z.string().optional(),
	})
	.strict();
export type TurnCheckpoint = z.infer<typeof TurnCheckpointSchema>;

export const TurnUsageRecordSchema = z
	.object({
		/** Server-minted id for this turn. The agent does not give turns an id. */
		turnId: z.string(),
		sessionId: z.string(),
		cwd: z.string(),
		startedAt: FiniteNumberSchema,
		endedAt: FiniteNumberSchema,
		/** The model that served the turn. An automatic fallback shows up here. */
		activeModel: ModelRefSchema.optional(),
		/** The model the session was set to. It differs from the active one during a fallback. */
		configuredModel: ModelRefSchema.optional(),
		/** Absent when the server had no earlier reading to compare against. */
		tokens: TurnTokenDeltaSchema.optional(),
		/** Cost the turn added, in USD, from the agent's own running total. */
		cost: FiniteNumberSchema.optional(),
		/** Absent when the turn started no helper that reported back. */
		delegated: DelegatedSpendSchema.optional(),
		premiumRequests: FiniteNumberSchema.optional(),
		/** Absent outside a git repository, where a revert cannot be offered. */
		checkpoint: TurnCheckpointSchema.optional(),
	})
	.strict();
export type TurnUsageRecord = z.infer<typeof TurnUsageRecordSchema>;

/** One file a revert would touch, and what would happen to it. */
export const RevertFileSchema = z
	.object({
		path: z.string(),
		/** What the turn did: `added` gets deleted, `deleted` comes back, `modified` is put back. */
		status: z.enum(["added", "modified", "deleted"]),
		/**
		 * True when this file also changed after the turn finished.
		 *
		 * That is work the agent did not do, so reverting would throw it away. It is the
		 * one thing a person has to see before agreeing.
		 */
		changedSince: z.boolean(),
	})
	.strict();
export type RevertFile = z.infer<typeof RevertFileSchema>;

export const RevertPreviewSchema = z
	.object({
		turnId: z.string(),
		/** False when there is nothing to revert to, with `reason` saying why. */
		available: z.boolean(),
		reason: z.string().optional(),
		files: z.array(RevertFileSchema),
		/** True when the conversation can be rewound as well as the files. */
		rewindsConversation: z.boolean(),
	})
	.strict();
export type RevertPreview = z.infer<typeof RevertPreviewSchema>;

export const RevertResultSchema = z
	.object({
		reverted: z.array(RevertFileSchema),
		conversationRewound: z.boolean(),
		/**
		 * What the reverted turn asked for.
		 *
		 * Rewinding goes past the prompt, so the question leaves the transcript with the
		 * rest of the turn. Handing it back means it is one edit away rather than lost.
		 */
		promptText: z.string().optional(),
	})
	.strict();
export type RevertResult = z.infer<typeof RevertResultSchema>;
