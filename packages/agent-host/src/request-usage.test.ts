import { describe, expect, test } from "bun:test";
import { entryUsage, observeRequestUsage } from "@tintinweb/pi-subagents/src/usage.ts";
import { AdmissionClient, admissionGate, setAdmissionClient } from "./admission.ts";
import {
	childRequestUsage,
	requestUsageFromEntries,
	requestUsageFromEntry,
	withKnownPricing,
} from "./request-usage.ts";

const usage = {
	input: 3,
	output: 5,
	reasoning: 2,
	cacheRead: 7,
	cacheWrite: 11,
	totalTokens: 26,
	cost: { total: 0.2 },
};
const assistant = {
	type: "message",
	id: "assistant",
	parentId: "user",
	message: {
		role: "assistant",
		provider: "provider",
		model: "requested",
		responseModel: "effective",
		timestamp: 2,
		usage,
		stopReason: "stop",
	},
};

describe("host request records", () => {
	test("denial before provider execution is known zero for root and child accounting", async () => {
		const client = new AdmissionClient((frame) => {
			if (frame.type === "admission.acquire")
				client.receive({
					type: "admission.denied",
					requestId: frame.requestId,
					reason: "root token budget exceeded",
				});
		});
		setAdmissionClient(client);
		try {
			const failure = await admissionGate("root")({
				provider: "provider",
				modelId: "requested",
				kind: "turn",
				sessionId: "root",
				maxOutputTokens: 10,
			}).catch((error: Error) => error);
			if (!(failure instanceof Error)) throw new Error("Expected admission denial");
			const entry = {
				...assistant,
				message: {
					...assistant.message,
					stopReason: "error",
					errorMessage: failure.message,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { total: 0 },
					},
				},
			};
			const root = requestUsageFromEntry("root", entry);
			expect(root?.tokens?.total).toBe(0);
			expect(root?.cost).toBe(0);
			if (!root) throw new Error("Missing usage record");
			expect(withKnownPricing(root, () => undefined).cost).toBe(0);
			const child = childRequestUsage("root", entryUsage("child", entry));
			expect(child?.tokens?.total).toBe(0);
			expect(child?.cost).toBe(0);
		} finally {
			client.disconnect();
		}
	});
	test("uses durable entries and the original user turn even on abandoned branches", () => {
		const records = requestUsageFromEntries("root", [
			{ type: "message", id: "user", parentId: null, message: { role: "user" } },
			assistant,
			{ type: "message", id: "other-user", parentId: null, message: { role: "user" } },
			{ ...assistant, id: "other-assistant", parentId: "other-user" },
		]);
		expect(records.map((entry) => [entry.requestId, entry.originTurnId])).toEqual([
			["root:assistant", "user"],
			["root:other-assistant", "other-user"],
		]);
		expect(records[0]).toMatchObject({
			requestedModel: { modelId: "requested" },
			effectiveModel: { modelId: "effective" },
			tokens: { total: 26, reasoning: 2 },
		});
	});

	test("reportUsage tool-result copies and completion notices cannot enter totals", () => {
		expect(
			requestUsageFromEntry("root", { ...assistant, message: { role: "toolResult", usage } }),
		).toBeUndefined();
		expect(
			requestUsageFromEntry("root", {
				type: "custom_message",
				id: "notice",
				details: { totalTokens: 26 },
			}),
		).toBeUndefined();
	});

	test("restores child requests including nested, resumed and collected results from host-owned records", () => {
		const data = {
			requestId: "child:entry",
			childAgentId: "helper",
			rootRunId: "workflow",
			originTurnId: "old-user",
			kind: "assistant",
			at: 1,
			provider: "provider",
			model: "requested",
			effectiveModel: "effective",
			input: 3,
			output: 5,
			reasoning: 2,
			cacheRead: 7,
			cacheWrite: 11,
			total: 26,
			cost: 0.2,
		};
		const records = requestUsageFromEntries("root", [
			{ type: "custom", customType: "subagents:usage", data },
		]);
		expect(records[0]).toMatchObject({
			requestId: "child:entry",
			rootSessionId: "root",
			rootRunId: "workflow",
			childAgentId: "helper",
			originTurnId: "old-user",
			tokens: { total: 26 },
		});
	});

	test("includes compaction, warming and failures when reported and marks empty failures unknown", () => {
		const records = requestUsageFromEntries("root", [
			{ type: "compaction", id: "compact", timestamp: "2026-01-01", usage },
			{ type: "usage", kind: "cache_warm", id: "warm", timestamp: "2026-01-01", usage },
			{ ...assistant, id: "failed", message: { ...assistant.message, stopReason: "error" } },
			{
				...assistant,
				id: "unknown",
				message: {
					...assistant.message,
					stopReason: "error",
					usage: { ...usage, totalTokens: 0, cost: { total: 0 } },
				},
			},
		]);
		expect(records.map((entry) => entry.kind)).toEqual([
			"compaction",
			"warming",
			"failed",
			"failed",
		]);
		expect(records[2]?.tokens?.total).toBe(26);
		expect(records[3]?.tokens).toBeUndefined();
		expect(records[3]?.cost).toBeUndefined();
	});
});

test("installed subagent callback carries exclusive numeric usage and durable request identities", () => {
	const first = entryUsage("child", assistant);
	const resumed = entryUsage("child", { ...assistant, id: "resumed" });
	expect(first).toMatchObject({
		requestId: "child:assistant",
		total: 26,
		cacheRead: 7,
		reasoning: 2,
		cost: 0.2,
	});
	expect(resumed?.requestId).toBe("child:resumed");
	expect(
		entryUsage("child", { type: "message", id: "tool", message: { role: "toolResult", usage } }),
	).toBeUndefined();
});

test("child warming stays observed after prompt completion and resume replaces the callback", () => {
	let listener: (event: unknown) => void = () => {};
	let subscriptions = 0;
	const session = {
		sessionId: "child",
		subscribe(callback: typeof listener) {
			listener = callback;
			subscriptions++;
		},
	};
	const first: unknown[] = [];
	const resumed: unknown[] = [];
	observeRequestUsage(session, (record) => first.push(record));
	listener({
		type: "entry_appended",
		entry: { type: "usage", kind: "cache_warm", id: "idle", timestamp: "2026-01-01", usage },
	});
	observeRequestUsage(session, (record) => resumed.push(record));
	listener({
		type: "entry_appended",
		entry: {
			type: "usage",
			kind: "cache_warm_failed",
			id: "failed-idle",
			timestamp: "2026-01-01",
			usage,
		},
	});
	expect(subscriptions).toBe(1);
	expect(first).toMatchObject([{ requestId: "child:idle", kind: "warming", total: 26 }]);
	expect(resumed).toMatchObject([{ requestId: "child:failed-idle", kind: "failed", total: 26 }]);
});

test("absent and zero pricing are unknown, priced zero costs remain known", () => {
	const record = requestUsageFromEntry("root", assistant);
	if (!record) throw new Error("missing request record");
	const zero = { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	expect(withKnownPricing(record, () => undefined).cost).toBeUndefined();
	expect(withKnownPricing(record, () => zero).cost).toBeUndefined();
	expect(
		withKnownPricing({ ...record, cost: 0 }, (provider, model) => {
			expect([provider, model]).toEqual(["provider", "effective"]);
			return { cost: { ...zero.cost, input: 1 } };
		}).cost,
	).toBe(0);
});

test("late child warming keeps the originating root instead of the current root", () => {
	const warming = entryUsage("child", {
		type: "usage",
		kind: "cache_warm",
		id: "idle",
		timestamp: "2026-01-01",
		usage,
	});
	expect(
		childRequestUsage("current", {
			...warming,
			rootSessionId: "origin",
			childAgentId: "helper",
			originTurnId: "old-user",
		}),
	).toMatchObject({
		rootSessionId: "origin",
		originTurnId: "old-user",
		requestId: "child:idle",
		kind: "warming",
		tokens: { total: 26 },
	});
});

test("summarization request entries retain model pricing and replace merged compaction usage", () => {
	const entry = {
		type: "usage",
		kind: "compaction",
		id: "summary-1",
		parentId: "user",
		timestamp: "2026-01-01",
		provider: "provider",
		model: "effective",
		usage,
	};
	const records = requestUsageFromEntries("root", [
		entry,
		{ ...entry, id: "summary-2", kind: "compaction_failed" },
		{
			type: "compaction",
			id: "merged",
			timestamp: "2026-01-01",
			usage,
			details: { usageRequestIds: ["summary-1", "summary-2"] },
		},
	]);
	expect(records.map((record) => record.kind)).toEqual(["compaction", "failed"]);
	expect(
		records.map(
			(record) =>
				withKnownPricing(record, () => ({
					cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
				})).cost,
		),
	).toEqual([0.2, 0.2]);
	expect(entryUsage("child", entry)?.kind).toBe("compaction");
	expect(
		entryUsage("child", {
			type: "compaction",
			id: "merged",
			usage,
			details: { usageRequestIds: ["summary-1"] },
		}),
	).toBeUndefined();
});

test("installed manager resumes without erasing root and originating turn metadata", async () => {
	const path = import.meta.resolve("@tintinweb/pi-subagents/src/agent-manager.ts");
	const { AgentManager } = await import(path);
	const manager = new AgentManager();
	const held = {
		id: "helper",
		session: { messages: [], sessionManager: { getCwd: () => "/tmp" } },
		status: "completed",
		rootSessionId: "root",
		rootRunId: "workflow",
		originTurnId: "origin",
		attempt: 0,
	};
	const internals = manager as unknown as {
		agents: Map<string, unknown>;
		cleanupInterval: ReturnType<typeof setInterval>;
	};
	internals.agents.set("helper", held);
	try {
		await manager.resume("helper", "nested resume");
		expect(held).toMatchObject({
			rootSessionId: "root",
			rootRunId: "workflow",
			originTurnId: "origin",
			attempt: 1,
		});
		await manager.resume("helper", "workflow resume");
		expect(held.originTurnId).toBe("origin");
		Object.assign(held, { parentAgentId: "parent" });
		internals.agents.set("parent", {
			originTurnId: "steered",
			rootSessionId: "root",
			rootRunId: "workflow",
		});
		await manager.resume("helper", "nested resume after parent steering");
		expect(held.originTurnId).toBe("steered");
	} finally {
		clearInterval(internals.cleanupInterval);
	}
});

test("installed summarization boundary reports each response before error or length validation", async () => {
	const path = new URL(
		"./core/compaction/compaction.js",
		import.meta.resolve("@earendil-works/pi-coding-agent"),
	);
	const { completeSummarization } = await import(path.href);
	const responses: unknown[] = [];
	for (const stopReason of ["stop", "error", "length", "aborted"]) {
		const response = { ...assistant.message, stopReason };
		await completeSummarization(
			{ provider: "provider", id: "effective" },
			{},
			{},
			async () => ({ result: async () => response }),
			{ enabled: false },
			{ onResponse: (value: unknown) => responses.push(value) },
		).catch(() => undefined);
	}
	expect(responses).toHaveLength(4);
});

test("Pi stats reconcile merged summaries with response-boundary usage entries", async () => {
	const path = new URL(
		"./core/agent-session.js",
		import.meta.resolve("@earendil-works/pi-coding-agent"),
	);
	const { AgentSession } = await import(path.href);
	const entries = [
		{ type: "usage", usage },
		{ type: "usage", usage },
		{ type: "compaction", usage, details: { usageRequestIds: ["one", "two"] } },
	];
	const stats = AgentSession.prototype.getSessionStats.call({
		sessionManager: { getEntries: () => entries },
		getContextUsage: () => undefined,
	});
	expect(stats.cost).toBe(0.4);
	expect(stats.tokens.total).toBe(52);
});

test("queued background resumes reserve their attempt before returning and keep it when started", async () => {
	const path = import.meta.resolve("@tintinweb/pi-subagents/src/agent-manager.ts");
	const { AgentManager } = await import(path);
	const started: number[] = [];
	const manager = new AgentManager(undefined, 1, (record: { attempt: number }) =>
		started.push(record.attempt),
	);
	const internals = manager as unknown as {
		agents: Map<string, unknown>;
		runningBackground: number;
		cleanupInterval: ReturnType<typeof setInterval>;
	};
	internals.agents.set("helper", {
		id: "helper",
		session: { messages: [], sessionManager: { getCwd: () => "/tmp" } },
		status: "completed",
		isBackground: true,
		attempt: 2,
	});
	internals.runningBackground = 1;
	try {
		const queued = await manager.resume("helper", "resume", undefined, { isBackground: true });
		expect(queued).toMatchObject({ status: "queued", attempt: 3 });
		internals.runningBackground = 0;
		manager.setMaxConcurrent(1);
		await queued.promise;
		expect(started).toEqual([3]);
		expect(queued.attempt).toBe(3);
	} finally {
		clearInterval(internals.cleanupInterval);
	}
});
