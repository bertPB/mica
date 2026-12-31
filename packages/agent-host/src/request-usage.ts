import {
	RequestTokensSchema,
	type RequestUsageRecord,
	RequestUsageRecordSchema,
} from "@mica/protocol";

export function requestUsageFromEntry(
	rootSessionId: string,
	entry: unknown,
	originTurnId?: string,
): RequestUsageRecord | undefined {
	if (typeof entry !== "object" || entry === null) return undefined;
	const value = entry as Record<string, unknown>;
	if (value.type === "custom" && value.customType === "subagents:usage") {
		return childRequestUsage(rootSessionId, value.data);
	}
	if (value.type === "custom" && value.customType === "mica:requestUsage") {
		const parsed = RequestUsageRecordSchema.safeParse(value.data);
		return parsed.success && parsed.data.rootSessionId === rootSessionId ? parsed.data : undefined;
	}
	if (
		value.type === "compaction" &&
		Array.isArray((value.details as { usageRequestIds?: unknown } | undefined)?.usageRequestIds)
	)
		return undefined;
	const message = value.message as Record<string, unknown> | undefined;
	const assistant = value.type === "message" && message?.role === "assistant";
	if (!assistant && value.type !== "usage" && value.type !== "compaction") return undefined;
	if (typeof value.id !== "string") return undefined;
	const source = assistant ? message : value;
	const usage = source?.usage as Record<string, unknown> | undefined;
	const provider = source?.provider;
	const model = source?.model;
	const effectiveModel = source?.responseModel ?? model;
	const failed =
		assistant && (message?.stopReason === "error" || message?.stopReason === "aborted");
	const neverStarted =
		failed &&
		typeof message?.errorMessage === "string" &&
		message.errorMessage.startsWith("Provider request not started: ");
	const reported =
		!(failed || value.kind === "cache_warm_failed" || value.kind === "compaction_failed") ||
		(typeof usage?.totalTokens === "number" && usage.totalTokens > 0);
	const parsed = RequestUsageRecordSchema.safeParse({
		requestId: `${rootSessionId}:${value.id}`,
		rootSessionId,
		...(originTurnId &&
		(value.type !== "usage" || value.kind === "compaction" || value.kind === "compaction_failed")
			? { originTurnId }
			: {}),
		kind: assistant
			? failed
				? "failed"
				: "assistant"
			: value.type === "compaction"
				? "compaction"
				: value.kind === "compaction"
					? "compaction"
					: value.kind === "compaction_failed"
						? "failed"
						: value.kind === "cache_warm"
							? "warming"
							: value.kind === "cache_warm_failed"
								? "failed"
								: "assistant",
		...(typeof provider === "string" && typeof model === "string"
			? { requestedModel: { provider, modelId: model } }
			: {}),
		...(typeof provider === "string" && typeof effectiveModel === "string"
			? { effectiveModel: { provider, modelId: effectiveModel } }
			: {}),
		tokens: neverStarted
			? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
			: reported && usage
				? tokensFrom(usage)
				: undefined,
		cost: neverStarted ? 0 : reported ? costFrom(usage) : undefined,
		at: assistant ? message?.timestamp : Date.parse(String(value.timestamp)),
	});
	return parsed.success ? parsed.data : undefined;
}

export function childRequestUsage(
	rootSessionId: string,
	data: unknown,
): RequestUsageRecord | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const value = data as Record<string, unknown>;
	const provider = value.provider;
	const model = value.model;
	const effectiveModel = value.effectiveModel;
	const parsed = RequestUsageRecordSchema.safeParse({
		requestId: value.requestId,
		rootSessionId: typeof value.rootSessionId === "string" ? value.rootSessionId : rootSessionId,
		childAgentId: value.childAgentId,
		rootRunId: value.rootRunId,
		originTurnId: value.originTurnId,
		attempt: value.attempt,
		kind: value.kind,
		at: value.at,
		tokens:
			value.kind === "failed" && value.total === 0 && !value.neverStarted
				? undefined
				: tokensFrom({ ...value, totalTokens: value.total }),
		cost:
			value.kind === "failed" && value.total === 0 && !value.neverStarted ? undefined : value.cost,
		...(typeof provider === "string" && typeof model === "string"
			? { requestedModel: { provider, modelId: model } }
			: {}),
		...(typeof provider === "string" && typeof effectiveModel === "string"
			? { effectiveModel: { provider, modelId: effectiveModel } }
			: {}),
	});
	return parsed.success ? parsed.data : undefined;
}

function tokensFrom(usage: Record<string, unknown>) {
	const parsed = RequestTokensSchema.safeParse({
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		total: usage.totalTokens,
		...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
	});
	return parsed.success ? parsed.data : undefined;
}

function costFrom(usage: Record<string, unknown> | undefined): unknown {
	const cost = usage?.cost;
	return typeof cost === "object" && cost !== null
		? (cost as { total?: unknown }).total
		: undefined;
}

export function requestUsageFromEntries(
	rootSessionId: string,
	entries: readonly unknown[],
): RequestUsageRecord[] {
	const records: RequestUsageRecord[] = [];
	const origins = new Map<string, string | undefined>();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const value = entry as {
			id?: string;
			parentId?: string;
			type?: string;
			message?: { role?: string };
		};
		const origin =
			value.type === "message" && value.message?.role === "user"
				? value.id
				: value.parentId
					? origins.get(value.parentId)
					: undefined;
		if (value.id) origins.set(value.id, origin);
		const record = requestUsageFromEntry(rootSessionId, entry, origin);
		if (record) records.push(record);
	}
	return records;
}

export function withKnownPricing(
	record: RequestUsageRecord,
	lookup: (
		provider: string,
		modelId: string,
	) =>
		| { cost?: { input: number; output: number; cacheRead: number; cacheWrite: number } }
		| undefined,
): RequestUsageRecord {
	if (record.tokens?.total === 0 && record.cost === 0) return record;
	const model = record.effectiveModel ?? record.requestedModel;
	const rates = model ? lookup(model.provider, model.modelId)?.cost : undefined;
	if (!rates || (record.tokens?.total && !Object.values(rates).some((rate) => rate > 0))) {
		const { cost: _cost, ...unknown } = record;
		return unknown;
	}
	return record;
}
