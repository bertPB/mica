import { z } from "zod";

/** One item returned by the local memory search tool. */
export const MemoryHitSchema = z.object({
	id: z.string().min(1),
	content: z.string(),
	kind: z.enum([
		"user",
		"agent",
		"project",
		"repository",
		"task",
		"topic",
		"event",
		"procedure",
		"knowledge",
		"artifact",
	]),
	status: z.enum(["current", "historical", "conflicted"]),
	match: z.enum(["exact", "profile", "view", "lexical", "semantic", "anchored"]),
	resourceType: z.enum(["memory", "knowledge", "artifact", "evidence", "search", "unknown"]),
	sanitized: z.boolean(),
	provisional: z.boolean().optional(),
	projection: z.enum(["provisional_latest", "shadowed_by_pending"]).optional(),
	shadowedByPendingId: z.string().optional(),
	artifactChunkIndex: z.number().int().nonnegative().optional(),
	byteStart: z.number().int().nonnegative().optional(),
	byteEnd: z.number().int().nonnegative().optional(),
});
export type MemoryHit = z.infer<typeof MemoryHitSchema>;

const MemorySearchDiagnosticsSchema = z.object({
	durationMs: z.number().nonnegative().optional(),
	stages: z.record(z.string(), z.number()).optional(),
	candidateCount: z.number().int().nonnegative().optional(),
	selectedHitCount: z.number().int().nonnegative().optional(),
	returnedBytes: z.number().int().nonnegative().optional(),
	estimatedReturnedTokens: z.number().nonnegative().optional(),
	truncated: z.boolean().optional(),
	limit: z.number().int().positive().optional(),
	artifact: z
		.object({
			artifactBytes: z.number().int().nonnegative(),
			chunksScanned: z.number().int().nonnegative(),
			bytesRead: z.number().int().nonnegative(),
			returnedBytes: z.number().int().nonnegative(),
			estimatedReturnedTokens: z.number().nonnegative(),
		})
		.optional(),
});

/** The complete result from the `search_memory` tool. */
export const MemorySearchResultSchema = z.object({
	found: z.boolean(),
	entityFound: z.boolean().optional(),
	contentFound: z.boolean().optional(),
	lookupMode: z.enum(["exact_id", "anchored_query", "global_query", "list"]).optional(),
	artifactId: z.string().optional(),
	resourceType: z.enum(["memory", "artifact", "evidence", "search", "unknown"]),
	anchored: z.boolean(),
	reason: z
		.enum([
			"not_found",
			"scope_denied",
			"not_ready",
			"expired",
			"failed",
			"ambiguous",
			"unavailable",
			"invalid_memory_id",
			"no_direct_memory_support",
		])
		.optional(),
	summary: z.string().optional(),
	hits: z.array(MemoryHitSchema),
	traceId: z.string().optional(),
	consistency: z.literal("pending_relationship").optional(),
	provisionalLatestId: z.string().optional(),
	pendingRelationshipIds: z.array(z.string()).optional(),
	supportLevel: z.enum(["direct", "related", "weak", "none"]).optional(),
	noDirectSupport: z.boolean().optional(),
	alreadySearchedThisTurn: z.boolean().optional(),
	searchLimitReachedThisTurn: z.boolean().optional(),
	diagnostics: MemorySearchDiagnosticsSchema.optional(),
});
export type MemorySearchResult = z.infer<typeof MemorySearchResultSchema>;

/** The complete result from the `commit_memory` tool. */
export const MemoryCommitResultSchema = z.object({
	outcome: z.enum([
		"remembered",
		"updated",
		"reinforced",
		"retracted",
		"pending_review",
		"rejected_sensitive",
		"unavailable",
		"failed",
	]),
	id: z.string().optional(),
	summary: z.string(),
	readable: z.boolean(),
	recallable: z.boolean().optional(),
	reason: z.string().optional(),
	relationDecision: z
		.enum(["reinforce", "supersede", "retract", "conflict", "coexist", "unrelated", "uncertain"])
		.optional(),
	traceId: z.string().optional(),
	relationshipState: z.enum(["provisional", "consolidated"]).optional(),
	relationshipLearning: z.literal("scheduled").optional(),
});
export type MemoryCommitResult = z.infer<typeof MemoryCommitResultSchema>;
