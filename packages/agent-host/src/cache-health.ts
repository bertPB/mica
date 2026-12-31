export type CacheHealth = {
	retention: "none" | "known" | "unknown";
	ttlMs: number | null;
	lastRefreshAt: number | null;
	prefixHash: string | null;
	cacheRead: number;
	cacheWrite: number;
	estimatedRebuildCost: number | null;
	reason: { evidence: "observed" | "inferred"; name: string } | null;
	context: {
		estimated: true;
		instructions: number;
		tools: number;
		conversation: number;
		inheritedHandoff: number | null;
	} | null;
};

type Entry = {
	type?: string;
	customType?: string;
	timestamp?: string;
	kind?: string;
	note?: string;
	usage?: { cacheRead: number; cacheWrite: number };
	message?: {
		role?: string;
		timestamp?: number;
		stopReason?: string;
		usage?: Entry["usage"];
		micaCache?: RequestSnapshot;
	};
};
type RequestSnapshot = {
	model: string;
	retention: string;
	ttlMs: number | null;
	startedAt: number;
	prefixHash: string;
	instructionsHash: string;
	toolsHash: string;
	context: CacheHealth["context"];
	estimatedRebuildCost?: number | null;
	navigated?: boolean;
};

export function cacheHealth(branch: readonly unknown[], now: number): CacheHealth {
	const health: CacheHealth = {
		retention: "unknown",
		ttlMs: null,
		lastRefreshAt: null,
		prefixHash: null,
		cacheRead: 0,
		cacheWrite: 0,
		reason: null,
		estimatedRebuildCost: null,
		context: null,
	};
	let previous: RequestSnapshot | undefined;
	let lastRead = 0;
	let pendingCause: CacheHealth["reason"] = null;
	for (const entry of branch as Entry[]) {
		const request = entry.message?.micaCache;
		if (request) {
			health.reason = pendingCause;
			if (previous) {
				const name =
					previous.model !== request.model
						? "model change"
						: previous.instructionsHash !== request.instructionsHash
							? "system prompt change"
							: previous.toolsHash !== request.toolsHash
								? "tool set change"
								: null;
				if (name) {
					health.reason = { evidence: "observed", name };
					health.lastRefreshAt = null;
				}
			}
			if (request.navigated) {
				health.reason = { evidence: "observed", name: "branch" };
				health.lastRefreshAt = null;
			}
			previous = request;
			health.retention =
				request.retention === "none" ? "none" : request.ttlMs === null ? "unknown" : "known";
			health.ttlMs = request.ttlMs;
			health.prefixHash = request.prefixHash;
			health.context = request.context;
			health.estimatedRebuildCost = request.estimatedRebuildCost ?? null;
			pendingCause = health.reason;
		}
		if (entry.type === "model_change") {
			health.reason = { evidence: "observed", name: "model change" };
			health.lastRefreshAt = null;
			health.retention = "unknown";
			health.ttlMs = null;
			if (previous) pendingCause = health.reason;
		}
		if (
			entry.type === "compaction" ||
			entry.type === "branch_summary" ||
			(entry.type === "custom" && entry.customType === "mica.elided")
		) {
			health.reason = {
				evidence: "observed",
				name:
					entry.type === "custom"
						? "pruning"
						: entry.type === "compaction"
							? "compaction"
							: "branch",
			};
			health.lastRefreshAt = null;
			pendingCause = health.reason;
		}
		const usage = entry.message?.usage ?? entry.usage;
		if (usage) {
			health.cacheRead += usage.cacheRead;
			health.cacheWrite += usage.cacheWrite;
		}
		if (
			entry.type === "message" &&
			entry.message?.role === "assistant" &&
			entry.message.stopReason !== "error" &&
			entry.message.stopReason !== "aborted"
		) {
			health.reason = pendingCause;
			if (usage && lastRead > usage.cacheRead && health.reason === null)
				health.reason = { evidence: "inferred", name: "cache-read drop without an observed cause" };
			if (usage) lastRead = usage.cacheRead;
			health.lastRefreshAt = entry.message.timestamp ?? null;
			pendingCause = null;
		} else if (
			entry.type === "usage" &&
			entry.kind === "cache_warm" &&
			entry.note !== "stale prefix"
		) {
			const timestamp = Date.parse(entry.timestamp ?? "");
			if (Number.isFinite(timestamp)) health.lastRefreshAt = timestamp;
		}
	}
	if (
		health.ttlMs !== null &&
		health.lastRefreshAt !== null &&
		now - health.lastRefreshAt > health.ttlMs
	)
		health.reason = { evidence: "inferred", name: "retention elapsed" };
	return health;
}
