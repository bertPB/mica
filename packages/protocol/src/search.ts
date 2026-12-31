import { z } from "zod";
import { HistoryAnchorSchema } from "./history.ts";

export const TranscriptSearchCommandSchema = z.object({
	command: z.literal("searchTranscripts"),
	query: z.string().trim().min(1).max(512),
	limit: z.int().min(1).max(50).optional(),
	sessionId: z.string().optional(),
	cursor: z.object({ version: z.int().nonnegative(), after: z.int().nonnegative() }).optional(),
});
export type TranscriptSearchQuery = Omit<z.infer<typeof TranscriptSearchCommandSchema>, "command">;
export const TranscriptSearchStateSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("idle") }),
	z.object({
		status: z.literal("indexing"),
		completed: z.int().nonnegative(),
		total: z.int().nonnegative(),
	}),
	z.object({ status: z.literal("error"), message: z.string() }),
]);
export type TranscriptSearchState = z.infer<typeof TranscriptSearchStateSchema>;
export const TranscriptSearchResultSchema = z.object({
	state: TranscriptSearchStateSchema,
	hits: z.array(
		z.object({
			anchor: HistoryAnchorSchema,
			snippet: z.string().max(512),
			matchCount: z.int().positive().optional(),
			role: z.enum(["user", "assistant", "toolResult", "custom"]).optional(),
		}),
	),
	cursor: z.object({ version: z.int().nonnegative(), after: z.int().nonnegative() }).nullable(),
});
export type TranscriptSearchResult = z.infer<typeof TranscriptSearchResultSchema>;
