import { z } from "zod";

const CountSchema = z.number().finite().nonnegative();
const UsageModelSchema = z.object({ provider: z.string(), modelId: z.string() }).strict();

export const RequestTokensSchema = z
	.object({
		input: CountSchema,
		output: CountSchema,
		reasoning: CountSchema.optional(),
		cacheRead: CountSchema,
		cacheWrite: CountSchema,
		total: CountSchema,
	})
	.strict();
export type RequestTokens = z.infer<typeof RequestTokensSchema>;

export const RequestUsageRecordSchema = z
	.object({
		requestId: z.string().min(1),
		rootSessionId: z.string().min(1),
		rootRunId: z.string().optional(),
		childAgentId: z.string().optional(),
		attempt: z.int().nonnegative().optional(),
		originTurnId: z.string().optional(),
		kind: z.enum(["assistant", "compaction", "warming", "failed"]),
		requestedModel: UsageModelSchema.optional(),
		effectiveModel: UsageModelSchema.optional(),
		tokens: RequestTokensSchema.optional(),
		cost: CountSchema.optional(),
		at: CountSchema,
	})
	.strict();
export type RequestUsageRecord = z.infer<typeof RequestUsageRecordSchema>;

export const RootUsageAggregateSchema = z.object({
	rootSessionId: z.string(),
	requests: CountSchema,
	tokens: RequestTokensSchema,
	knownCost: CountSchema,
	unknownUsageRequests: CountSchema,
	unknownCostRequests: CountSchema,
});
export type RootUsageAggregate = z.infer<typeof RootUsageAggregateSchema>;

export function aggregateRequestUsage(
	rootSessionId: string,
	records: readonly RequestUsageRecord[],
	baseline?: RootUsageAggregate,
): RootUsageAggregate {
	const result: RootUsageAggregate = {
		rootSessionId,
		requests: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		knownCost: 0,
		unknownUsageRequests: 0,
		unknownCostRequests: 0,
	};
	if (baseline) Object.assign(result, { ...baseline, tokens: { ...baseline.tokens } });
	const seen = new Set<string>();
	for (const record of records) {
		if (record.rootSessionId !== rootSessionId || seen.has(record.requestId)) continue;
		seen.add(record.requestId);
		result.requests++;
		if (record.tokens) {
			for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
				result.tokens[key] += record.tokens[key];
			if (record.tokens.reasoning !== undefined)
				result.tokens.reasoning = (result.tokens.reasoning ?? 0) + record.tokens.reasoning;
		} else result.unknownUsageRequests++;
		if (record.cost === undefined) result.unknownCostRequests++;
		else result.knownCost += record.cost;
	}
	return result;
}
