import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnUsageRecord } from "@mica/protocol";
import { type DispatchContext, dispatch } from "../dispatch.ts";
import { TurnUsageLedger } from "./ledger.ts";

/**
 * A context with only what `getTurnUsage` touches.
 *
 * The command reads the ledger and nothing else, so a fuller fake would only hide
 * which parts are really used.
 */
function contextFor(turnUsage?: TurnUsageLedger): DispatchContext {
	return { ...(turnUsage ? { turnUsage } : {}) } as unknown as DispatchContext;
}

function record(turnId: string, sessionId: string): TurnUsageRecord {
	return {
		turnId,
		sessionId,
		cwd: "/repo",
		startedAt: 1_000,
		endedAt: 2_000,
	};
}

describe("the getTurnUsage command", () => {
	test("answers with the ledger, newest first, filtered and capped", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-turn-dispatch-"));
		try {
			const ledger = new TurnUsageLedger({ agentDir: root });
			await ledger.append(record("one", "sess-a"));
			await ledger.append(record("two", "sess-b"));
			await ledger.append(record("three", "sess-a"));
			const ctx = contextFor(ledger);

			const all = (await dispatch({ command: "getTurnUsage" }, ctx)) as TurnUsageRecord[];
			expect(all.map((entry) => entry.turnId)).toEqual(["three", "two", "one"]);

			const mine = (await dispatch(
				{ command: "getTurnUsage", sessionId: "sess-a" },
				ctx,
			)) as TurnUsageRecord[];
			expect(mine.map((entry) => entry.turnId)).toEqual(["three", "one"]);

			const capped = (await dispatch(
				{ command: "getTurnUsage", limit: 1 },
				ctx,
			)) as TurnUsageRecord[];
			expect(capped.map((entry) => entry.turnId)).toEqual(["three"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("answers with nothing when the server keeps no ledger", async () => {
		expect(await dispatch({ command: "getTurnUsage" }, contextFor())).toEqual([]);
	});
});
