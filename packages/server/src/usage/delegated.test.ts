/**
 * What a helper reported spending, read off the events it really sends.
 *
 * Three faults a review found here, all of which made a displayed figure wrong and
 * none of which any test noticed.
 */
import { describe, expect, test } from "bun:test";
import { type SessionEvent, SUBAGENT_NOTICE_TYPE, SUBAGENT_TOOL_NAME } from "@mica/protocol";
import { helperSpendFrom } from "./delegated.ts";

const settledCall = (details: Record<string, unknown>, isError = false): SessionEvent => ({
	type: "tool.end",
	toolCallId: "call-1",
	toolName: SUBAGENT_TOOL_NAME,
	isError,
	details,
});

const notice = (entries: Record<string, unknown>[]): SessionEvent => ({
	type: "message.end",
	message: {
		id: "msg:1",
		index: 1,
		timestamp: 0,
		role: "custom",
		customType: SUBAGENT_NOTICE_TYPE,
		content: [],
		details: { ...entries[0], others: entries.slice(1) },
	},
});

describe("a helper that failed", () => {
	/*
	 * `settled` accepts error, aborted and stopped, and the guard above it refused the
	 * event on `isError`, so exactly those were dropped from the record while the
	 * fleet bar went on counting them. A helper that ran a long time before failing is
	 * often the expensive one.
	 */
	test("still reports what it spent", () => {
		const spends = helperSpendFrom(
			settledCall({ agentId: "a1", status: "error", cost: 0.0416 }, true),
		);
		expect(spends).toEqual([{ agentId: "a1", cost: 0.0416 }]);
	});

	test("an aborted one counts too", () => {
		const spends = helperSpendFrom(
			settledCall({ agentId: "a2", status: "aborted", cost: 0.01 }, true),
		);
		expect(spends).toEqual([{ agentId: "a2", cost: 0.01 }]);
	});

	/* Still running is still not final, whatever else the event says. */
	test("a backgrounded call reports nothing yet", () => {
		expect(helperSpendFrom(settledCall({ agentId: "a3", status: "background", cost: 0 }))).toEqual(
			[],
		);
	});
});

describe("a notice that carries no cost", () => {
	/*
	 * `totalCost` is optional in the extension's payload. Reading a missing one as
	 * zero made it indistinguishable from a helper that genuinely cost nothing, and
	 * the tracker replaces an earlier report with a later one, so the zero could
	 * erase a cost the settled call had already given.
	 */
	test("says so, rather than saying zero", () => {
		const spends = helperSpendFrom(notice([{ id: "a1", status: "completed", totalTokens: 900 }]));
		expect(spends).toEqual([{ agentId: "a1", tokens: 900 }]);
		expect(spends[0] && "cost" in spends[0]).toBe(false);
	});

	test("a real zero is still a zero", () => {
		const spends = helperSpendFrom(
			notice([{ id: "a1", status: "completed", totalCost: 0, totalTokens: 900 }]),
		);
		expect(spends).toEqual([{ agentId: "a1", cost: 0, tokens: 900 }]);
	});

	/* A grouped notice settles several at once, and every one of them counts. */
	test("every helper in a grouped notice is read", () => {
		const spends = helperSpendFrom(
			notice([
				{ id: "a1", status: "completed", totalCost: 0.01, totalTokens: 100 },
				{ id: "a2", status: "completed", totalCost: 0.02, totalTokens: 200 },
			]),
		);
		expect(spends.map((spend) => spend.agentId)).toEqual(["a1", "a2"]);
	});
});
