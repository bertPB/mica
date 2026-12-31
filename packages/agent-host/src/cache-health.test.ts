import { describe, expect, spyOn, test } from "bun:test";
import { type Api, getPromptCacheTtlMs, type Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { cacheHealth } from "./cache-health.ts";
import { cacheIsCold } from "./pruning.ts";

const now = 4_000_000;
const request = (ttlMs: number | null, retention = "enabled", model = "anthropic/claude") => ({
	type: "message",
	message: {
		micaCache: {
			model,
			ttlMs,
			retention,
			startedAt: now - 600_000,
			prefixHash: "hash",
			instructionsHash: "instructions",
			toolsHash: "tools",
			context: {
				estimated: true,
				instructions: 1,
				tools: 2,
				conversation: 3,
				inheritedHandoff: null,
			},
		},
	},
});
const reply = { type: "message", message: { role: "assistant", timestamp: now - 600_000 } };

describe("cache health", () => {
	test("uses upstream short, long, disabled and missing model metadata", () => {
		const model = { promptCache: { short: 300, long: 3600 } } as Model<Api>;
		expect(getPromptCacheTtlMs(model, { cacheRetention: "short" })).toBe(300_000);
		expect(getPromptCacheTtlMs(model, { cacheRetention: "long" })).toBe(3_600_000);
		expect(getPromptCacheTtlMs(model, { env: { PI_CACHE_RETENTION: "long" } })).toBe(3_600_000);
		expect(getPromptCacheTtlMs(model, { cacheRetention: "none" })).toBeUndefined();
		expect(getPromptCacheTtlMs({ ...model, promptCache: undefined }, {})).toBeUndefined();
	});
	test("prunes only after a known lifetime or with caching disabled", () => {
		expect(cacheIsCold([request(300_000), reply], now)).toBe(true);
		expect(cacheIsCold([request(3_600_000), reply], now)).toBe(false);
		expect(cacheIsCold([request(null), reply], now)).toBe(false);
		expect(cacheIsCold([request(null, "none"), reply], now)).toBe(true);
	});
	test("successful warming refreshes without an assistant timestamp, failures do not", () => {
		const branch = [
			request(300_000),
			reply,
			{ type: "usage", kind: "cache_warm", timestamp: new Date(now - 1).toISOString() },
		];
		expect(cacheIsCold(branch, now)).toBe(false);
		expect(
			cacheIsCold([...branch.slice(0, 2), { ...branch[2], kind: "cache_warm_failed" }], now),
		).toBe(true);
		expect(cacheHealth(JSON.parse(JSON.stringify(branch)), now)).toEqual(cacheHealth(branch, now));
	});
	test("observed model, compaction, pruning and branch changes invalidate refresh", () => {
		for (const change of [
			request(300_000, "enabled", "other/model"),
			{
				...request(300_000),
				message: {
					micaCache: {
						...request(300_000).message.micaCache,
						instructionsHash: "changed",
					},
				},
			},
			{
				...request(300_000),
				message: {
					micaCache: { ...request(300_000).message.micaCache, toolsHash: "changed" },
				},
			},
			{ type: "compaction" },
			{ type: "branch_summary" },
			{ type: "custom", customType: "mica.elided" },
		]) {
			const health = cacheHealth([request(300_000), reply, change], now);
			expect(health.reason?.evidence).toBe("observed");
			expect(health.lastRefreshAt).toBeNull();
		}
	});
	test("cache-read drops are inferred, not observed", () => {
		const first = {
			...reply,
			message: { ...reply.message, usage: { cacheRead: 100, cacheWrite: 0 } },
		};
		const second = {
			...reply,
			message: { ...reply.message, timestamp: now, usage: { cacheRead: 0, cacheWrite: 100 } },
		};
		const health = cacheHealth([request(3_600_000), first, second], now);
		expect(health.reason?.evidence).toBe("inferred");
		expect(health.cacheRead).toBe(100);
		expect(health.cacheWrite).toBe(100);
	});
	test("inspection is pure and stores no prompt text", () => {
		const branch = [request(300_000), reply];
		const before = JSON.stringify(branch);
		const result = cacheHealth(branch, now);
		expect(JSON.stringify(branch)).toBe(before);
		expect(result.prefixHash).toBe("hash");
		expect(result.reason).toEqual({ evidence: "inferred", name: "retention elapsed" });
	});
	test("inspection never calls the provider stream", () => {
		const stream = spyOn(ModelRuntime.prototype, "streamSimple");
		try {
			cacheHealth([request(300_000), reply], now);
			expect(stream).not.toHaveBeenCalled();
		} finally {
			stream.mockRestore();
		}
	});
	test("initial model metadata does not mask drops on subsequent requests", () => {
		const init = {
			type: "model_change",
			provider: "anthropic",
			modelId: "claude",
			id: "init",
			parentId: null,
		};
		const first = {
			...reply,
			message: {
				...reply.message,
				micaCache: request(3_600_000).message.micaCache,
				usage: { cacheRead: 100, cacheWrite: 0 },
			},
		};
		const second = {
			...first,
			message: { ...first.message, timestamp: now, usage: { cacheRead: 0, cacheWrite: 100 } },
		};
		expect(cacheHealth([init, first, second], now).reason).toEqual({
			evidence: "inferred",
			name: "cache-read drop without an observed cause",
		});
	});
	test("old navigation markers are ignored after reopen", () => {
		const branch = [
			request(3_600_000),
			reply,
			{
				type: "custom",
				customType: "mica.cache-navigation",
				data: { oldLeafId: "old", newLeafId: "new" },
			},
		];
		for (const entries of [branch, JSON.parse(JSON.stringify(branch))]) {
			expect(cacheHealth(entries, now)).toEqual(cacheHealth(branch.slice(0, 2), now));
		}
	});
	test("stale warming keeps billing but cannot refresh the active prefix", () => {
		const warm = {
			type: "usage",
			kind: "cache_warm",
			note: "stale prefix",
			timestamp: new Date(now).toISOString(),
			usage: { cacheRead: 10, cacheWrite: 0 },
		};
		const health = cacheHealth([request(300_000), reply, warm], now);
		expect(health.lastRefreshAt).toBe(reply.message.timestamp);
		expect(health.cacheRead).toBe(10);
	});
});
