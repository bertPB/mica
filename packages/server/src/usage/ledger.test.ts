import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TurnUsageRecord } from "@mica/protocol";
import { TurnUsageLedger } from "./ledger.ts";

function record(over: Partial<TurnUsageRecord> = {}): TurnUsageRecord {
	return {
		turnId: "turn-1",
		sessionId: "session-1",
		cwd: "/repo",
		startedAt: 1_000,
		endedAt: 2_000,
		...over,
	};
}

async function withLedger(
	run: (ledger: TurnUsageLedger, root: string) => Promise<void>,
	maxRecords?: number,
): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "mica-turn-usage-"));
	try {
		await run(new TurnUsageLedger({ agentDir: root, ...(maxRecords ? { maxRecords } : {}) }), root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

describe("TurnUsageLedger", () => {
	test("reads a ledger that was never written as empty", async () => {
		await withLedger(async (ledger) => {
			expect(await ledger.read()).toEqual([]);
		});
	});

	test("returns records newest first", async () => {
		await withLedger(async (ledger) => {
			await ledger.append(record({ turnId: "one" }));
			await ledger.append(record({ turnId: "two" }));
			await ledger.append(record({ turnId: "three" }));
			expect((await ledger.read()).map((entry) => entry.turnId)).toEqual(["three", "two", "one"]);
		});
	});

	test("restricts to one session and caps the count", async () => {
		await withLedger(async (ledger) => {
			await ledger.append(record({ turnId: "a", sessionId: "one" }));
			await ledger.append(record({ turnId: "b", sessionId: "two" }));
			await ledger.append(record({ turnId: "c", sessionId: "one" }));
			expect((await ledger.read({ sessionId: "one" })).map((entry) => entry.turnId)).toEqual([
				"c",
				"a",
			]);
			expect((await ledger.read({ limit: 1 })).map((entry) => entry.turnId)).toEqual(["c"]);
		});
	});

	test("drops a torn line instead of losing the whole ledger", async () => {
		// A crash part way through an append leaves the last line half written. Every
		// good record before it must still come back.
		await withLedger(async (ledger) => {
			await ledger.append(record({ turnId: "good" }));
			await writeFile(ledger.path, `${JSON.stringify(record({ turnId: "torn" })).slice(0, 30)}`, {
				flag: "a",
			});
			expect((await ledger.read()).map((entry) => entry.turnId)).toEqual(["good"]);
		});
	});

	test("keeps the next record written after a torn line", async () => {
		// A restart is the real case: nothing is remembered about the file, and the torn
		// tail has no newline on the end. Appending straight onto it would glue the two
		// together and lose the finished turn as well as the fragment.
		await withLedger(async (ledger, root) => {
			await ledger.append(record({ turnId: "good" }));
			await writeFile(ledger.path, JSON.stringify(record({ turnId: "torn" })).slice(0, 30), {
				flag: "a",
			});

			const reopened = new TurnUsageLedger({ agentDir: root });
			await reopened.append(record({ turnId: "after" }));
			expect((await reopened.read()).map((entry) => entry.turnId)).toEqual(["after", "good"]);
		});
	});

	test("drops a line that reads back as the wrong shape", async () => {
		await withLedger(async (ledger) => {
			await mkdir(dirname(ledger.path), { recursive: true });
			await writeFile(ledger.path, `${JSON.stringify({ turnId: "no session id" })}\n`);
			await ledger.append(record({ turnId: "good" }));
			expect((await ledger.read()).map((entry) => entry.turnId)).toEqual(["good"]);
		});
	});

	test("reads records written before provider quota was removed", async () => {
		await withLedger(async (ledger) => {
			await mkdir(dirname(ledger.path), { recursive: true });
			const legacy = {
				...record(),
				scope: { provider: "anthropic" },
				quota: [],
				overlappedSessionIds: [],
				isolated: true,
			};
			await writeFile(ledger.path, `${JSON.stringify(legacy)}\n`);

			const [parsed] = await ledger.read();
			expect(parsed).toEqual(record());
		});
	});

	test("trims to the newest records once the file holds twice the cap", async () => {
		await withLedger(async (ledger) => {
			for (const turnId of ["one", "two", "three", "four"]) {
				await ledger.append(record({ turnId }));
			}
			expect((await ledger.read()).map((entry) => entry.turnId)).toEqual(["four", "three"]);
			// The rewrite is what bounds the file, so check the bytes and not just the read.
			const lines = (await readFile(ledger.path, "utf8")).split("\n").filter(Boolean);
			expect(lines).toHaveLength(2);
		}, 2);
	});

	test("keeps every record when appends overlap", async () => {
		// Turns in different sessions end at the same moment, and a read-modify-write
		// race would silently drop one of them.
		await withLedger(async (ledger) => {
			await Promise.all([
				ledger.append(record({ turnId: "a" })),
				ledger.append(record({ turnId: "b" })),
				ledger.append(record({ turnId: "c" })),
			]);
			expect((await ledger.read()).map((entry) => entry.turnId).sort()).toEqual(["a", "b", "c"]);
		});
	});
});
