import { describe, expect, test } from "bun:test";
import {
	COMPACTION_MESSAGE_TYPE,
	type CustomMessage,
	SUBAGENT_CHECKIN_TYPE,
	SUBAGENT_NOTICE_TYPE,
} from "@mica/protocol";
import { readNotice } from "./notices.ts";

function entry(customType: string, text: string, extra: Partial<CustomMessage> = {}) {
	return {
		role: "custom",
		id: "msg:1",
		index: 1,
		timestamp: 1,
		customType,
		display: true,
		content: [{ type: "text", text }],
		...extra,
	} as CustomMessage;
}

describe("what an extension's entry says", () => {
	test("one notice settles a group of helpers", () => {
		const details = { id: "a", status: "completed", others: [{ id: "b", status: "error" }] };
		const notice = readNotice(entry(SUBAGENT_NOTICE_TYPE, "done", { details }));

		expect(notice?.kind === "helpers" && notice.helpers.map((helper) => helper.id)).toEqual([
			"a",
			"b",
		]);
	});

	test("a check on a helper leaves out what only the model needs", () => {
		const text =
			"Watchdog check-in on agent Review parser (a1b2): no output for 5 minutes\nRead its transcript.";

		expect(readNotice(entry(SUBAGENT_CHECKIN_TYPE, text))).toEqual({
			kind: "checkin",
			name: "Review parser",
			agentId: "a1b2",
			verdict: "no output for 5 minutes",
		});
		expect(readNotice(entry(SUBAGENT_CHECKIN_TYPE, "Two helpers are quiet."))).toEqual({
			kind: "checkin",
			verdict: "Two helpers are quiet.",
		});
	});

	test("an entry with nothing to show has no place on the page", () => {
		expect(readNotice(entry("mica:service-notice", "web stopped", { display: false }))).toBe(null);
		expect(readNotice(entry("mica:service-notice", "  "))).toBe(null);
		expect(readNotice(entry("somebody:else", "hello"))).toBe(null);
		expect(readNotice(entry(COMPACTION_MESSAGE_TYPE, "", { details: { nope: true } }))).toBe(null);
	});
});
