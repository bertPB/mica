import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestUsageRecord, UsageReport } from "@mica/protocol";
import { credentialFingerprint } from "../../../agent-host/src/credential-fingerprint.ts";
import { requestUsageFromEntry } from "../../../agent-host/src/request-usage.ts";
import {
	AdmissionCoordinator,
	type AdmissionRequest,
	type AdmissionSettings,
} from "./admission.ts";
import { REQUEST_DETAIL_LIMIT, RequestUsageStore } from "./requests.ts";

const directories: string[] = [];
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

async function setup(
	settings: AdmissionSettings = { maxConcurrentRequests: 1 },
	now?: () => number,
) {
	const directory = await mkdtemp(join(tmpdir(), "admission-"));
	directories.push(directory);
	const usage = new RequestUsageStore({ agentDir: directory });
	return { usage, coordinator: new AdmissionCoordinator(usage, settings, now) };
}

function request(requestId: string, overrides: Partial<AdmissionRequest> = {}): AdmissionRequest {
	return {
		requestId,
		hostId: "host-a",
		rootSessionId: "root",
		provider: "anthropic",
		accountId: "account",
		modelId: "model",
		maxOutputTokens: 10,
		estimatedCost: 0.1,
		...overrides,
	};
}

function record(
	requestId: string,
	overrides: Partial<RequestUsageRecord> = {},
): RequestUsageRecord {
	return {
		requestId,
		rootSessionId: "root",
		kind: "assistant",
		at: Date.now(),
		cost: 0.1,
		tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
		...overrides,
	};
}

function quota(
	now: number,
	resetsAt: number,
	status: "exhausted" | "unknown" = "exhausted",
): UsageReport[] {
	return [
		{
			provider: "anthropic",
			fetchedAt: now,
			limits: [
				{
					id: "quota",
					label: "Weekly",
					scope: { provider: "anthropic" },
					window: { id: "week", label: "Week", resetsAt },
					amount: { unit: "percent" },
					status,
				},
			],
		},
	];
}

describe("aggregate request admission", () => {
	test("a denied request consumes zero and raising the limit admits the next request", async () => {
		const { coordinator, usage } = await setup({ maxConcurrentRequests: 1, rootTokenLimit: 5 });
		await expect(coordinator.acquire(request("denied"))).rejects.toThrow();
		const denied = requestUsageFromEntry("root", {
			type: "message",
			id: "denied",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "model",
				timestamp: 1,
				stopReason: "error",
				errorMessage: "Provider request not started: root token budget exceeded",
			},
		});
		expect(denied?.tokens?.total).toBe(0);
		if (!denied) throw new Error("Missing denial usage");
		await usage.append(denied);
		coordinator.configure({ maxConcurrentRequests: 1, rootTokenLimit: 20 });
		const permit = await coordinator.acquire(request("admitted"));
		await permit.release(record("admitted"));
	});
	test("two hosts share account capacity and FIFO cancellation", async () => {
		const { coordinator } = await setup();
		const first = await coordinator.acquire(request("one"));
		const cancelled = new AbortController();
		const second = coordinator
			.acquire(request("two", { hostId: "host-b" }), { signal: cancelled.signal })
			.catch((error: Error) => error.message);
		const waiting = Promise.withResolvers<string>();
		const third = coordinator.acquire(request("three", { hostId: "host-b" }), {
			onWaiting: waiting.resolve,
		});
		cancelled.abort();
		expect(await second).toContain("cancelled");
		expect(await waiting.promise).toBe("Waiting: 1 of 1 requests in flight for anthropic");
		await first.release(record("one"));
		const permit = await third;
		await permit.release(record("three"));
	});

	test("different accounts do not share capacity", async () => {
		const { coordinator } = await setup();
		const a = await coordinator.acquire(request("a"));
		const b = await coordinator.acquire(request("b", { accountId: "other" }));
		await Promise.all([a.release(record("a")), b.release(record("b"))]);
	});

	test("credential fingerprints isolate pools and share capacity across hosts", async () => {
		const { coordinator } = await setup();
		const a = await coordinator.acquire(request("a", { credentialFingerprint: "first" }));
		const b = await coordinator.acquire(request("b", { credentialFingerprint: "second" }));
		const waiting = Promise.withResolvers<string>();
		const c = coordinator.acquire(
			request("c", { hostId: "host-b", credentialFingerprint: "first" }),
			{ onWaiting: waiting.resolve },
		);
		expect(await waiting.promise).toContain("1 of 1");
		await a.release(record("a"));
		await (await c).release(record("c"));
		await b.release(record("b"));
	});

	test.each(["fingerprint", "account"])(
		"quota %s identity pauses only its own credential pool",
		async (identity) => {
			const { coordinator } = await setup();
			const fingerprint = credentialFingerprint("anthropic", "oauth:first");
			const reports = quota(Date.now(), Date.now() + 60_000);
			const report = reports[0];
			if (!report) throw new Error("Missing quota fixture");
			report.metadata =
				identity === "fingerprint"
					? { credentialFingerprint: fingerprint }
					: { accountId: "first" };
			coordinator.updateQuota(reports);
			const controller = new AbortController();
			const waiting = Promise.withResolvers<string>();
			const paused = coordinator
				.acquire(request("a", { credentialFingerprint: fingerprint }), {
					signal: controller.signal,
					onWaiting: waiting.resolve,
				})
				.catch(() => undefined);
			expect(await waiting.promise).toContain("quota exhausted");
			await (await coordinator.acquire(request("b", { credentialFingerprint: "second" }))).release(
				record("b"),
			);
			controller.abort();
			await paused;
		},
	);

	test("unmapped quota does not pause a provider with multiple known fingerprints", async () => {
		const { coordinator } = await setup();
		await (await coordinator.acquire(request("a", { credentialFingerprint: "first" }))).release(
			record("a"),
		);
		await (await coordinator.acquire(request("b", { credentialFingerprint: "second" }))).release(
			record("b"),
		);
		coordinator.updateQuota(quota(Date.now(), Date.now() + 60_000));
		expect(coordinator.unmappedQuotaReports).toHaveLength(1);
		await (await coordinator.acquire(request("c", { credentialFingerprint: "first" }))).release(
			record("c"),
		);
	});
	test("pre-aborted waits and duplicate ids are refused", async () => {
		const { coordinator } = await setup();
		await expect(
			coordinator.acquire(request("a"), { signal: AbortSignal.abort() }),
		).rejects.toThrow("cancelled");
		const a = await coordinator.acquire(request("a"));
		await expect(coordinator.acquire(request("a"))).rejects.toThrow("Duplicate");
		await a.release(record("a"));
	});

	test("disconnect releases capacity and records uncertain usage", async () => {
		const { coordinator, usage } = await setup();
		await coordinator.acquire(request("a"));
		const b = coordinator.acquire(request("b", { hostId: "host-b", rootSessionId: "other-root" }));
		await coordinator.disconnect("host-a");
		await (await b).release(record("b", { rootSessionId: "other-root" }));
		expect((await usage.readRootAggregate("root")).unknownCostRequests).toBe(1);
	});

	test("reconnect preserves reported reservations and refuses unrecognized ids", async () => {
		const { coordinator } = await setup({ maxConcurrentRequests: 2 });
		const a = await coordinator.acquire(request("a"));
		await coordinator.acquire(request("b"));
		expect(await coordinator.reconcile("host-a", ["a", "lost"])).toEqual(["lost"]);
		const c = await coordinator.acquire(request("c"));
		await a.release(record("a"));
		await c.release(record("c"));
	});

	test("transport loss preserves active capacity until reconnect reconciles", async () => {
		const { coordinator } = await setup();
		const a = await coordinator.acquire(request("a"));
		coordinator.orphan("host-a");
		const waiting = Promise.withResolvers<string>();
		const b = coordinator.acquire(request("b", { hostId: "host-b" }), {
			onWaiting: waiting.resolve,
		});
		expect(await waiting.promise).toContain("disconnected host streams");
		expect(await coordinator.reconcile("host-a", ["a"])).toEqual([]);
		await a.release(record("a"));
		await (await b).release(record("b"));
	});

	test("reconnect without the orphan releases its capacity", async () => {
		const { coordinator } = await setup();
		await coordinator.acquire(request("a"));
		coordinator.orphan("host-a");
		await coordinator.reconcile("host-a", []);
		await (await coordinator.acquire(request("b"))).release(record("b"));
	});

	test("long elapsed time retains orphan capacity until confirmed exit", async () => {
		let now = Date.now();
		const { coordinator, usage } = await setup({ maxConcurrentRequests: 1 }, () => now);
		await coordinator.acquire(request("a"));
		coordinator.orphan("host-a");
		now += 24 * 60 * 60 * 1000;
		const waiting = Promise.withResolvers<string>();
		let admitted = false;
		const next = coordinator
			.acquire(request("b", { hostId: "host-b" }), {
				onWaiting: waiting.resolve,
			})
			.then((permit) => {
				admitted = true;
				return permit;
			});
		expect(await waiting.promise).toContain("disconnected host streams");
		expect(admitted).toBe(false);
		expect((await usage.readRootAggregate("root")).unknownUsageRequests).toBe(0);
		await coordinator.disconnect("host-a");
		await (await next).release(record("b"));
		expect((await usage.readRootAggregate("root")).unknownUsageRequests).toBe(1);
	});
	test("nested child can run after parent releases its response permit", async () => {
		const { coordinator } = await setup();
		const parent = await coordinator.acquire(request("parent"));
		await parent.release(record("parent"));
		const child = await coordinator.acquire(request("child", { hostId: "child-host" }));
		await child.release(record("child"));
	});

	test("bounded in-flight output prevents concurrent token oversubscription", async () => {
		const { coordinator } = await setup({ maxConcurrentRequests: 2, rootTokenLimit: 15 });
		const a = await coordinator.acquire(request("a"));
		const waiting = Promise.withResolvers<string>();
		const b = coordinator
			.acquire(request("b"), { onWaiting: waiting.resolve })
			.catch((error: Error) => error.message);
		expect(await waiting.promise).toContain("root budget reserved");
		await a.release(
			record("a", { tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 } }),
		);
		expect(await b).toContain("root token limit 15 reached");
		await expect(coordinator.acquire(request("c"))).rejects.toThrow("root token limit 15 reached");
	});

	test("cost reservations reconcile and exhaust", async () => {
		const { coordinator } = await setup({ maxConcurrentRequests: 2, rootCostLimit: 0.15 });
		const a = await coordinator.acquire(request("a"));
		const waiting = Promise.withResolvers<string>();
		const b = coordinator
			.acquire(request("b"), { onWaiting: waiting.resolve })
			.catch((error: Error) => error.message);
		expect(await waiting.promise).toContain("root budget reserved");
		await a.release(record("a"));
		expect(await b).toContain("root cost limit $0.15 reached");
		await expect(coordinator.acquire(request("c"))).rejects.toThrow(
			"root cost limit $0.15 reached",
		);
	});

	test("temporary reservations queue until actual usage leaves room", async () => {
		const { coordinator } = await setup({
			maxConcurrentRequests: 2,
			rootTokenLimit: 15,
			rootCostLimit: 0.15,
		});
		const a = await coordinator.acquire(request("a"));
		const waiting = Promise.withResolvers<string>();
		const b = coordinator.acquire(request("b"), { onWaiting: waiting.resolve });
		expect(await waiting.promise).toContain("root budget reserved");
		await a.release(record("a", { cost: 0.01 }));
		await (await b).release(record("b"));
	});

	test("unknown rates and unknown reported cost are not free", async () => {
		const { coordinator, usage } = await setup({ maxConcurrentRequests: 1, rootCostLimit: 1 });
		await expect(coordinator.acquire(request("a", { estimatedCost: undefined }))).rejects.toThrow(
			"cost unknown under a cost limit",
		);
		await usage.append(record("past", { cost: undefined }));
		await expect(coordinator.acquire(request("b"))).rejects.toThrow(
			"cost unknown under a cost limit",
		);
	});

	test("quota pauses until known reset", async () => {
		const { coordinator } = await setup();
		const now = Date.now();
		coordinator.updateQuota(quota(now, now + 20));
		const reasons: string[] = [];
		const permit = await coordinator.acquire(request("a"), {
			onWaiting: (reason) => reasons.push(reason),
		});
		expect(reasons[0]).toContain("quota exhausted");
		await permit.release(record("a"));
	});

	test("unknown and stale quota retain configured concurrency", async () => {
		let now = Date.now();
		const { coordinator } = await setup({ maxConcurrentRequests: 1 }, () => now);
		coordinator.updateQuota(quota(now, now + 100_000, "unknown"));
		const a = await coordinator.acquire(request("a"));
		const waiting = Promise.withResolvers<string>();
		const b = coordinator.acquire(request("b"), { onWaiting: waiting.resolve });
		expect(await waiting.promise).toBe("Waiting: 1 of 1 requests in flight for anthropic");
		await a.release(record("a"));
		await (await b).release(record("b"));
		coordinator.updateQuota(quota(now, now + 100_000));
		now += 100_001;
		await (await coordinator.acquire(request("c"))).release(record("c"));
	});

	test("an exhausted scope stays paused beyond report freshness until its known reset", async () => {
		let now = Date.now();
		const { coordinator } = await setup({ maxConcurrentRequests: 1 }, () => now);
		const reset = now + 120_000;
		coordinator.updateQuota(quota(now, reset));
		now += 60_001;
		const waiting = Promise.withResolvers<string>();
		const pending = coordinator.acquire(request("a"), { onWaiting: waiting.resolve });
		expect(await waiting.promise).toContain("Paused until");
		now = reset;
		coordinator.configure({ maxConcurrentRequests: 1 });
		await (await pending).release(record("a"));
	});

	test("trimmed detail and reopening the store cannot reset budgets", async () => {
		const { usage } = await setup();
		for (let i = 0; i < REQUEST_DETAIL_LIMIT * 2 + 1; i++) await usage.append(record(String(i)));
		await usage.deleteSession("none");
		const reopened = new RequestUsageStore({ agentDir: join(usage.path, "../../..") });
		expect((await usage.read("root")).length).toBe(REQUEST_DETAIL_LIMIT);
		const coordinator = new AdmissionCoordinator(reopened, {
			maxConcurrentRequests: 1,
			rootTokenLimit: 100,
		});
		await expect(coordinator.acquire(request("next"))).rejects.toThrow(
			"root token limit 100 reached",
		);
	});
});

test("delayed Stage 1 settlement replaces a timed-out unknown reservation after journal compaction", async () => {
	const { coordinator, usage } = await setup({ maxConcurrentRequests: 1, rootTokenLimit: 10000 });
	const permit = await coordinator.acquire(
		request("reservation", { usageRequestId: "root:canonical" }),
	);
	await permit.release(
		record("root:canonical", { kind: "failed", tokens: undefined, cost: undefined }),
		"root:canonical",
	);
	expect((await usage.readRootAggregate("root")).unknownUsageRequests).toBe(1);
	for (let index = 0; index < REQUEST_DETAIL_LIMIT * 2; index++)
		await usage.append(record(`other:${index}`, { rootSessionId: "other" }));
	// Resolves once the file has been rewritten.
	await usage.deleteSession("none");
	const reopened = new RequestUsageStore({
		agentDir: directories[directories.length - 1] as string,
	});
	expect(await reopened.append(record("root:canonical"))).toBe(true);
	const aggregate = await reopened.readRootAggregate("root");
	expect(aggregate.tokens.total).toBe(3);
	expect(aggregate.unknownUsageRequests).toBe(0);
	const recoveredCoordinator = new AdmissionCoordinator(reopened, {
		maxConcurrentRequests: 1,
		rootTokenLimit: 100,
	});
	const next = await recoveredCoordinator.acquire(request("next"));
	await next.release(record("next"));
});

test("many requests without usage do not make a normal request hold its slot", async () => {
	const { coordinator, usage } = await setup({ maxConcurrentRequests: 1 });
	for (let index = 0; index < REQUEST_DETAIL_LIMIT * 2; index++)
		await usage.append(record(`failed:${index}`, { tokens: undefined, cost: undefined }));
	const permit = await coordinator.acquire(
		request("reservation", { usageRequestId: "root:canonical" }),
	);
	await usage.append(record("root:canonical"));
	const looks = spyOn(usage, "read");
	await permit.release(
		record("root:canonical", { kind: "failed", tokens: undefined, cost: undefined }),
		"root:canonical",
	);
	expect(looks).toHaveBeenCalledTimes(1);
	await coordinator.acquire(request("next"));
});

test("host loss preserves the canonical usage identity for late delivery", async () => {
	const { coordinator, usage } = await setup({ maxConcurrentRequests: 1, rootTokenLimit: 100 });
	await coordinator.acquire(request("host:reservation", { usageRequestId: "root:response" }));
	await coordinator.disconnect("host-a");
	expect((await usage.read("root")).map((row) => row.requestId)).toEqual(["root:response"]);
	await usage.append(record("root:response"));
	expect((await usage.readRootAggregate("root")).unknownUsageRequests).toBe(0);
	const next = await coordinator.acquire(request("next"));
	await next.release(record("next"));
});
