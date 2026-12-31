/**
 * Our patch to pi-subagents: `get_subagent_result` reads a finished agent's answer
 * back from its record in the parent session once the manager has evicted it.
 *
 * Imported from the installed package on purpose. If the patch stops applying, this
 * file stops resolving, which is the failure that should be loud.
 */
import { expect, test } from "bun:test";
import {
	findSettledRecord,
	formatSettledRecord,
} from "@tintinweb/pi-subagents/src/record-fallback.ts";

const record = (data: Record<string, unknown>) => ({
	type: "custom",
	customType: "subagents:record",
	data,
});

test("finds the newest record for an agent, on any branch", () => {
	const entries = [
		record({ id: "a1", status: "completed", result: "first run" }),
		{ type: "message", id: "m1" },
		record({ id: "a2", status: "completed", result: "someone else" }),
		record({ id: "a1", status: "steered", result: "second run", startedAt: 0, completedAt: 9 }),
	];
	expect(findSettledRecord(entries, "a1")).toEqual({
		id: "a1",
		status: "steered",
		result: "second run",
		startedAt: 0,
		completedAt: 9,
	});
});

test("finds nothing for an unknown agent or a malformed record", () => {
	const entries = [
		record({ id: "a1" }),
		{ type: "custom", customType: "other", data: { id: "a1", status: "completed" } },
		null,
	];
	expect(findSettledRecord(entries, "a1")).toBeUndefined();
	expect(findSettledRecord(entries, "missing")).toBeUndefined();
});

/*
 * The collect-state reader in the UI, and a model, both read the first two lines, so
 * the answer from disk has the same shape as the answer from a live record.
 */
test("answers in the same shape as a live record", () => {
	const done = formatSettledRecord(
		{ id: "a1", status: "completed", description: "Map it", result: "  the answer  " },
		"Task",
		"1m 5s",
	);
	expect(done.split("\n").slice(0, 3)).toEqual([
		"Agent: a1",
		"Type: Task | Status: completed | Duration: 1m 5s | Read from the session record; the live record was cleaned up",
		"Description: Map it",
	]);
	expect(done.endsWith("the answer")).toBe(true);
	expect(formatSettledRecord({ id: "a2", status: "error", error: "boom" }, "Task")).toContain(
		"Error: boom",
	);
	expect(formatSettledRecord({ id: "a3", status: "completed" }, "Task")).toContain("No output.");
});
