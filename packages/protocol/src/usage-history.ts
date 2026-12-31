/**
 * Spend history, read from the transcripts themselves.
 *
 * The turn ledger answers "what did the last thousand turns cost"; this answers
 * "what has this machine spent, ever". It is derived from session files, so it
 * covers sessions this server never ran, including ones started from the CLI.
 *
 * One row per day, session, and model. Anything coarser (a day total, a model
 * total, a project total) is a sum over these rows, so the client can pivot
 * without asking again.
 */
import { z } from "zod";

const FiniteNumberSchema = z.number().finite();

export const UsageHistoryRowSchema = z
	.object({
		/** Local calendar day, `YYYY-MM-DD`. */
		date: z.string(),
		sessionId: z.string(),
		/** Working directory the session ran in. Empty for very old sessions. */
		cwd: z.string(),
		/** Session title, when the store knows one. */
		title: z.string().optional(),
		provider: z.string(),
		model: z.string(),
		input: FiniteNumberSchema,
		output: FiniteNumberSchema,
		reasoning: FiniteNumberSchema,
		cacheRead: FiniteNumberSchema,
		cacheWrite: FiniteNumberSchema,
		cost: FiniteNumberSchema,
		/** Assistant messages counted into this row. */
		messages: z.int().nonnegative(),
	})
	.strict();
export type UsageHistoryRow = z.infer<typeof UsageHistoryRowSchema>;

export const UsageHistoryResultSchema = z
	.object({
		rows: z.array(UsageHistoryRowSchema),
		/** Transcripts that contributed at least one row. */
		sessions: z.int().nonnegative(),
		/** Transcripts read, including ones with no usage in range. */
		scanned: z.int().nonnegative(),
		/** Day window applied, or absent when the whole history was returned. */
		days: z.int().positive().optional(),
		generatedAt: FiniteNumberSchema,
	})
	.strict();
export type UsageHistoryResult = z.infer<typeof UsageHistoryResultSchema>;
