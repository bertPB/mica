import { z } from "zod";
import { CompactedMessagePageSchema, MessageIdSchema } from "./messages.ts";

export const HistoryAnchorSchema = z.object({
	sessionId: z.string().min(1),
	entryId: z.string().min(1),
	/** Counts Pi projections before non-displayable messages are removed. */
	projection: z.int().nonnegative(),
	/** Omitted prefers the selected branch, then the newest descendant containing the entry. */
	leafId: z.string().min(1).optional(),
});
export type HistoryAnchor = z.infer<typeof HistoryAnchorSchema>;

export const HistoryCursorSchema = z.object({
	leafId: z.string().nullable(),
	version: z.string().min(1),
	compacted: z.boolean(),
});
export type HistoryCursor = z.infer<typeof HistoryCursorSchema>;

export const HistoryWindowSchema = CompactedMessagePageSchema.extend({
	cursor: HistoryCursorSchema,
	anchors: z.array(z.object({ messageId: MessageIdSchema, anchor: HistoryAnchorSchema })),
});

export const ResolvedHistoryAnchorSchema = z.object({
	anchor: HistoryAnchorSchema,
	leafId: z.string().nullable(),
	onSelectedBranch: z.boolean(),
	compacted: z.boolean(),
	messageIds: z.array(MessageIdSchema),
	/** Read-only navigation, even when the resolved branch is currently selected. */
	page: HistoryWindowSchema,
});
export type ResolvedHistoryAnchor = z.infer<typeof ResolvedHistoryAnchorSchema>;
