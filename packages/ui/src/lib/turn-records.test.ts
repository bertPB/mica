import { describe, expect, test } from "bun:test";
import type { TurnUsageRecord } from "@mica/protocol";
import { canRevert, turnRecordStartedBy } from "./turn-records.ts";

function record(turnId: string, startedAt: number, endedAt: number): TurnUsageRecord {
	return {
		turnId,
		sessionId: "s1",
		cwd: "/work",
		startedAt,
		endedAt,
		tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		checkpoint: { before: "tree", anchor: "entry" },
	};
}

describe("turnRecordStartedBy", () => {
	/*
	 * The reason this is not a containment test. Measured on real sessions, a prompt is
	 * written one to three milliseconds before the turn it starts, so asking which span
	 * holds the prompt finds nothing at all.
	 */
	test("finds the turn a prompt started, though the prompt precedes it", () => {
		const records = [record("t1", 1000, 5000)];

		expect(turnRecordStartedBy(records, 998)?.turnId).toBe("t1");
	});

	test("does not reach past the next prompt for a turn that never ran", () => {
		// The first prompt was interrupted and recorded nothing. The record here is the
		// second prompt's, and claiming it would revert a turn the user never named.
		const records = [record("t2", 9000, 9500)];

		expect(turnRecordStartedBy(records, 1000, 8000)).toBeUndefined();
		expect(turnRecordStartedBy(records, 8500, 12000)?.turnId).toBe("t2");
	});

	test("offers nothing while the turn a prompt started is still running", () => {
		// A record is written when a turn ends, so an in-flight turn has none yet.
		expect(turnRecordStartedBy([], 1000, undefined)).toBeUndefined();
	});

	test("picks each prompt's own turn when several ran in a row", () => {
		const records = [record("t1", 1000, 2000), record("t2", 3000, 4000)];

		expect(turnRecordStartedBy(records, 999, 2999)?.turnId).toBe("t1");
		expect(turnRecordStartedBy(records, 2999, undefined)?.turnId).toBe("t2");
	});

	/*
	 * Records arrive newest first, because the ledger reverses them on read. Taking
	 * whichever matched first would then pick the newest turn in the window, and after
	 * a revert and a re-ask there are two: the abandoned turn and the live one.
	 */
	test("picks the earliest matching turn whatever order the records arrive in", () => {
		const abandoned = record("t-abandoned", 201, 250);
		const live = record("t-live", 301, 350);
		const newestFirst = [live, abandoned];

		expect(turnRecordStartedBy(newestFirst, 200)?.turnId).toBe("t-abandoned");
		expect(turnRecordStartedBy([abandoned, live], 200)?.turnId).toBe("t-abandoned");
	});

	/*
	 * Seen in a real session. A transcript still holding messages from a branch that
	 * had been walked away from put a message with an earlier time after the one on
	 * screen, so the bound closed the window before it opened and the control vanished.
	 */
	test("ignores a bound that is not after the prompt", () => {
		const records = [record("t1", 1001, 1500)];

		expect(turnRecordStartedBy(records, 1000, 900)?.turnId).toBe("t1");
		expect(turnRecordStartedBy(records, 1000, 1000)?.turnId).toBe("t1");
	});
});

describe("canRevert", () => {
	test("refuses a turn that recorded no starting point", () => {
		const { checkpoint, ...withoutCheckpoint } = record("t1", 1000, 2000);

		expect(canRevert(record("t1", 1000, 2000))).toBe(true);
		expect(canRevert(withoutCheckpoint)).toBe(false);
		expect(canRevert(undefined)).toBe(false);
	});
});
