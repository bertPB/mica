import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RequestUsageRecord, SessionState, SessionStats } from "@mica/protocol";
import { TurnUsageLedger } from "./ledger.ts";
import { RequestUsageStore } from "./requests.ts";
import { TurnUsageTracker } from "./tracker.ts";

function record(requestId: string, fields: Partial<RequestUsageRecord> = {}): RequestUsageRecord {
	return {
		requestId,
		rootSessionId: "root",
		originTurnId: "user-1",
		kind: "assistant",
		at: 1,
		tokens: { input: 10, output: 5, reasoning: 2, cacheRead: 20, cacheWrite: 3, total: 38 },
		cost: 0.01,
		...fields,
	};
}

async function withStore(run: (store: RequestUsageStore, agentDir: string) => Promise<void>) {
	const agentDir = await mkdtemp(join(tmpdir(), "mica-requests-"));
	try {
		await run(new RequestUsageStore({ agentDir }), agentDir);
	} finally {
		await rm(agentDir, { force: true, recursive: true });
	}
}

const agent = {
	getState: async () => ({ sessionId: "root" }) as SessionState,
	getStats: async () =>
		({
			tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: 0,
			premiumRequests: 0,
		}) as SessionStats,
};

describe("durable request usage", () => {
	test("deduplicates delivery, reconnect and resume across restart", async () => {
		await withStore(async (store, agentDir) => {
			expect(await store.append(record("child:entry-1"))).toBe(true);
			expect(await store.append(record("child:entry-1"))).toBe(false);
			const reopened = new RequestUsageStore({ agentDir });
			expect(await reopened.append(record("child:entry-1"))).toBe(false);
			await reopened.append(record("child:entry-2", { attempt: 1 }));
			const total = await reopened.readRootAggregate("root");
			expect(total.requests).toBe(2);
			expect(total.tokens.total).toBe(76);
			expect(total.tokens.reasoning).toBe(4);
			expect(total.knownCost).toBe(0.02);
		});
	});

	test("includes failed, warming and compaction usage and keeps unknown separate", async () => {
		await withStore(async (store) => {
			await store.append(record("failed", { kind: "failed" }));
			await store.append(record("warm", { kind: "warming" }));
			await store.append(record("compact", { kind: "compaction", cost: undefined }));
			await store.append(record("unknown", { kind: "failed", tokens: undefined, cost: undefined }));
			expect(await store.readRootAggregate("root")).toMatchObject({
				requests: 4,
				tokens: { total: 114 },
				knownCost: 0.02,
				unknownUsageRequests: 1,
				unknownCostRequests: 2,
			});
		});
	});

	test("serializes overlapping appends and repairs a torn tail after restart", async () => {
		await withStore(async (store, agentDir) => {
			await Promise.all([
				store.append(record("a")),
				store.append(record("a")),
				store.append(record("b")),
			]);
			await writeFile(store.path, '{"requestId":', { flag: "a" });
			const reopened = new RequestUsageStore({ agentDir });
			await reopened.append(record("c"));
			expect((await new RequestUsageStore({ agentDir }).readRootAggregate("root")).requests).toBe(
				3,
			);
		});
	});

	test("late background work survives turn end and display history trimming", async () => {
		await withStore(async (store, agentDir) => {
			const ledger = new TurnUsageLedger({ agentDir, maxRecords: 1 });
			const tracker = new TurnUsageTracker({ ledger, requests: store });
			tracker.noteTurnStart("root", "/repo");
			tracker.noteHelperSpend("root", { type: "usage.request", record: record("main") });
			tracker.noteTurnEnd("root", "/repo", agent, { before: "tree-before", anchor: "user-1" });
			await tracker.drain();
			tracker.noteHelperSpend("root", {
				type: "usage.request",
				record: record("late", { childAgentId: "helper" }),
			});
			tracker.noteHelperSpend("root", {
				type: "usage.request",
				record: record("late", { childAgentId: "helper" }),
			});
			await tracker.drain();
			for (const turnId of ["two", "three"])
				await ledger.append({ turnId, sessionId: "root", cwd: "/repo", startedAt: 1, endedAt: 2 });
			expect(await ledger.read()).toHaveLength(1);
			expect((await store.readRootAggregate("root")).tokens.total).toBe(76);
			expect(
				(await store.read("root")).find((entry) => entry.requestId === "late")?.originTurnId,
			).toBe("user-1");
		});
	});

	test("foreground and collected nested helpers use exclusive requests, not notices or ancestor totals", async () => {
		await withStore(async (store, agentDir) => {
			const ledger = new TurnUsageLedger({ agentDir });
			const tracker = new TurnUsageTracker({ ledger, requests: store });
			tracker.noteTurnStart("root", "/repo");
			for (const request of [
				record("main"),
				record("helper", { childAgentId: "parent" }),
				record("nested", { childAgentId: "nested" }),
			]) {
				tracker.noteHelperSpend("root", { type: "usage.request", record: request });
			}
			tracker.noteHelperSpend("root", {
				type: "tool.end",
				toolCallId: "call",
				toolName: "Agent",
				isError: false,
				details: { agentId: "parent", status: "completed", cost: 500, tokens: "wording" },
			});
			tracker.noteTurnEnd("root", "/repo", agent, {
				before: "before",
				after: "after",
				anchor: "user-1",
			});
			await tracker.drain();
			const [turn] = await ledger.read();
			expect(turn?.tokens?.total).toBe(38);
			expect(turn?.delegated).toEqual({ helpers: 2, tokens: 76, cost: 0.02 });
			expect(turn?.checkpoint).toEqual({ before: "before", after: "after", anchor: "user-1" });
			expect((await store.readRootAggregate("root")).tokens.total).toBe(114);
		});
	});

	test("recovers host transcript records without charging historical requests to a new turn", async () => {
		await withStore(async (store, agentDir) => {
			const ledger = new TurnUsageLedger({ agentDir });
			const tracker = new TurnUsageTracker({ ledger, requests: store });
			tracker.noteTurnStart("root", "/repo");
			tracker.noteHelperSpend("root", {
				type: "state",
				state: { sessionId: "root", usageRequests: [record("old")] } as SessionState,
			});
			tracker.noteHelperSpend("root", {
				type: "usage.request",
				record: record("old-late", { originTurnId: "user-1", childAgentId: "background" }),
			});
			tracker.noteHelperSpend("root", {
				type: "usage.request",
				record: record("new", { originTurnId: "user-2" }),
			});
			tracker.noteTurnEnd("root", "/repo", agent);
			await tracker.drain();
			expect((await ledger.read())[0]?.tokens?.total).toBe(38);
			expect((await ledger.read())[0]?.delegated).toBeUndefined();
			expect((await store.readRootAggregate("root")).requests).toBe(3);
		});
	});

	test("compaction keeps totals and durable replay ids while bounding request details", async () => {
		await withStore(async (store, agentDir) => {
			for (let i = 0; i < 520; i++) await store.append(record(`request-${i}`));
			expect(await store.read("root")).toHaveLength(256);
			// Waits for the rewrite the appends set off, before a second store uses the file.
			await store.deleteSession("none");
			const reopened = new RequestUsageStore({ agentDir });
			expect(await reopened.append(record("request-0"))).toBe(false);
			expect((await reopened.readRootAggregate("root")).requests).toBe(520);
			expect((await reopened.readRootAggregate("root")).tokens.total).toBe(520 * 38);
			const ledger = new TurnUsageLedger({ agentDir });
			const tracker = new TurnUsageTracker({ ledger, requests: reopened });
			tracker.noteTurnStart("root", "/repo");
			expect(
				await tracker.noteHelperSpend("root", {
					type: "usage.request",
					record: record("request-0"),
				}),
			).toBe(false);
			tracker.noteTurnEnd("root", "/repo", agent);
			await tracker.drain();
			expect((await ledger.read())[0]?.tokens).toBeUndefined();
		});
	});

	test("steering origins and their helpers belong to one run, old helpers do not", async () => {
		await withStore(async (store, agentDir) => {
			const ledger = new TurnUsageLedger({ agentDir });
			const tracker = new TurnUsageTracker({ ledger, requests: store });
			tracker.noteTurnStart("root", "/repo");
			for (const request of [
				record("first"),
				record("steered", { originTurnId: "user-2" }),
				record("helper", { childAgentId: "helper", originTurnId: "user-2" }),
				record("late", { childAgentId: "old", originTurnId: "earlier-run" }),
			])
				tracker.noteHelperSpend("root", { type: "usage.request", record: request });
			tracker.noteTurnEnd("root", "/repo", agent);
			await tracker.drain();
			expect((await ledger.read())[0]).toMatchObject({
				tokens: { total: 76 },
				delegated: { tokens: 38, helpers: 1 },
			});
			expect((await store.readRootAggregate("root")).requests).toBe(4);
		});
	});

	test("ingestion loads the dedup index once instead of rescanning per request", async () => {
		await withStore(async (store) => {
			const reads = spyOn(fs, "createReadStream");
			try {
				await Promise.all([store.read("root"), store.readRootAggregate("root")]);
				for (let i = 0; i < 20; i++) await store.append(record(`indexed-${i}`));
				expect(reads).toHaveBeenCalledTimes(1);
			} finally {
				reads.mockRestore();
			}
		});
	});

	test("requests without usage do not make every later request rewrite the file", async () => {
		await withStore(async (store, agentDir) => {
			await store.append(record("first"));
			const unknown = Array.from({ length: 600 }, (_, i) =>
				JSON.stringify(record(`unknown-${i}`, { tokens: undefined, cost: undefined })),
			);
			await writeFile(store.path, `${unknown.join("\n")}\n`, { flag: "a" });
			const reopened = new RequestUsageStore({ agentDir });
			const before = (await stat(store.path)).ino;
			for (let i = 0; i < 500; i++) await reopened.append(record(`known-${i}`));
			expect(existsSync(`${store.path}.tmp`)).toBe(false);
			expect((await stat(store.path)).ino).toBe(before);
			for (let i = 500; i < 600; i++) await reopened.append(record(`known-${i}`));
			while ((await stat(store.path)).ino === before) await Bun.sleep(5);
			expect(await new RequestUsageStore({ agentDir }).readRootAggregate("root")).toMatchObject({
				requests: 1201,
				unknownUsageRequests: 600,
				tokens: { total: 601 * 38 },
			});
		});
	});

	test("usage that arrives late is counted once, through retirement and a restart", async () => {
		await withStore(async (store, agentDir) => {
			for (let i = 0; i < 400; i++)
				await store.append(record(`late-${i}`, { tokens: undefined, cost: undefined }));
			for (let i = 0; i < 300; i++) {
				await store.append(record(`late-${i}`));
				await store.append(record(`late-${i}`));
				await store.append(record(`known-${i}`));
			}
			const total = await store.readRootAggregate("root");
			expect(total).toMatchObject({
				requests: 700,
				unknownUsageRequests: 100,
				tokens: { total: 600 * 38 },
			});
			const kept = await store.read("root");
			expect(kept.filter((row) => row.tokens)).toHaveLength(256);
			expect(kept.filter((row) => !row.tokens)).toHaveLength(100);
			await store.deleteSession("none");
			const reopened = new RequestUsageStore({ agentDir });
			const again = await reopened.readRootAggregate("root");
			expect(again).toEqual({ ...total, knownCost: expect.closeTo(total.knownCost, 9) });
			expect(await reopened.append(record("late-0"))).toBe(false);
			expect(await reopened.append(record("late-399"))).toBe(true);
		});
	});

	test("reads and appends go on during a rewrite, and what arrives meanwhile is kept", async () => {
		await withStore(async (store, agentDir) => {
			await store.append(record("pending", { tokens: undefined, cost: undefined }));
			await store.append(record("gone", { rootSessionId: "gone" }));
			const ids = Array.from({ length: 60_000 }, (_, i) =>
				JSON.stringify({ type: "dedup", requestId: `old-${i}`, rootSessionId: "root" }),
			);
			await writeFile(store.path, `${ids.join("\n")}\n`, { flag: "a" });
			const reopened = new RequestUsageStore({ agentDir });
			await reopened.read("root");
			let rewritten = false;
			const deletion = reopened.deleteSession("gone").then(() => {
				rewritten = true;
			});
			while (!existsSync(`${store.path}.tmp`)) await Bun.sleep(0);
			await reopened.append(record("during"));
			await reopened.append(record("pending"));
			const total = await reopened.readRootAggregate("root");
			expect(total).toMatchObject({ requests: 2, unknownUsageRequests: 0, tokens: { total: 76 } });
			expect(rewritten).toBe(false);
			// A stop at this point leaves only the old file, which has everything.
			expect(await new RequestUsageStore({ agentDir }).readRootAggregate("root")).toEqual(total);
			await deletion;
			const after = new RequestUsageStore({ agentDir });
			expect(await after.readRootAggregate("root")).toEqual(total);
			expect(await after.append(record("during"))).toBe(false);
			expect(await after.append(record("old-59999"))).toBe(false);
			expect(await after.append(record("late", { rootSessionId: "gone" }))).toBe(false);
		});
	});

	test("a burst during a rewrite queues no further rewrites", async () => {
		await withStore(async (store, agentDir) => {
			const open = fsPromises.open;
			const gate = Promise.withResolvers<void>();
			const opens = spyOn(fsPromises, "open").mockImplementation(async (...args) => {
				await gate.promise;
				return open(...args);
			});
			try {
				const deletion = store.deleteSession("none");
				await Promise.all(
					Array.from({ length: 700 }, (_, i) => store.append(record(`burst-${i}`))),
				);
				gate.resolve();
				await deletion;
				await store.append(record("after"));
				await store.deleteSession("none");
				// The two deletions, and one for what the burst left behind.
				expect(opens).toHaveBeenCalledTimes(3);
			} finally {
				opens.mockRestore();
			}
			expect((await new RequestUsageStore({ agentDir }).readRootAggregate("root")).requests).toBe(
				701,
			);
		});
	});

	test("a failed rewrite leaves the old file and later records intact", async () => {
		await withStore(async (store, agentDir) => {
			await store.append(record("one"));
			await mkdir(`${store.path}.tmp`);
			await expect(store.deleteSession("other")).rejects.toThrow();
			await store.append(record("two"));
			expect((await new RequestUsageStore({ agentDir }).readRootAggregate("root")).requests).toBe(
				2,
			);
		});
	});

	test("deletion prunes owned ids and detail but keeps durable aggregates", async () => {
		await withStore(async (store, agentDir) => {
			for (let i = 0; i < 520; i++) await store.append(record(`owned-${i}`));
			await store.append(record("other", { rootSessionId: "other" }));
			await store.deleteSession("none");
			const totals = await store.readRootAggregate("root");
			await writeFile(
				store.path,
				`${JSON.stringify({ type: "dedup", requestId: "legacy-child:entry" })}\n${JSON.stringify({ type: "dedup", requestId: "other-child:entry" })}\n`,
				{ flag: "a" },
			);
			const tracker = new TurnUsageTracker({
				ledger: new TurnUsageLedger({ agentDir }),
				requests: new RequestUsageStore({ agentDir }),
			});
			await tracker.noteSessionDeleted("root", ["legacy-child:entry"]);
			const rows = (await readFile(store.path, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(rows.filter((row) => row.requestId?.startsWith("owned-"))).toEqual([]);
			expect(rows.some((row) => row.requestId === "legacy-child:entry")).toBe(false);
			expect(rows.some((row) => row.requestId === "other-child:entry")).toBe(true);
			const reopened = new RequestUsageStore({ agentDir });
			expect(await reopened.read("root")).toEqual([]);
			expect(await reopened.readRootAggregate("root")).toEqual(totals);
			expect(await reopened.append(record("owned-0"))).toBe(false);
			expect(await reopened.append(record("other", { rootSessionId: "other" }))).toBe(false);
		});
	});
});
