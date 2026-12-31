import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "@mica/protocol";
import { applyHistory, emptyTimeline, timelineMessages } from "./timeline.ts";

const user = (index: number): ChatMessage => ({
	role: "user",
	id: `msg:${index}`,
	index,
	timestamp: index,
	content: [{ type: "text", text: `m${index}` }],
});

describe("load-older merging", () => {
	test("older messages prepend in index order, not arrival order", () => {
		// The newest window arrives first, then older windows are fetched backwards.
		const newest = applyHistory(emptyTimeline(), [user(8), user(9)]);
		const merged = applyHistory(newest, [user(6), user(7)]);

		expect(timelineMessages(merged).map((m) => m.index)).toEqual([6, 7, 8, 9]);
	});

	test("refetching an overlapping window does not duplicate messages", () => {
		const first = applyHistory(emptyTimeline(), [user(5), user(6)]);
		const overlapping = applyHistory(first, [user(6), user(7)]);

		expect(timelineMessages(overlapping).map((m) => m.index)).toEqual([5, 6, 7]);
	});

	test("the lowest held index is what a backwards page anchors on", () => {
		// This is how the store derives `before`, so it must survive merging.
		const timeline = applyHistory(applyHistory(emptyTimeline(), [user(8)]), [user(3), user(4)]);
		const lowest = timelineMessages(timeline)[0]?.index;
		expect(lowest).toBe(3);
	});

	test("a fresh rebuild drops messages a branch rewound away", () => {
		// Merging would leave the abandoned messages on screen, which is why a
		// reconnect and a desync reload both rebuild from empty.
		const stale = applyHistory(emptyTimeline(), [user(0), user(1), user(2)]);
		expect(timelineMessages(stale)).toHaveLength(3);

		const rebuilt = applyHistory(emptyTimeline(), [user(0)]);
		expect(timelineMessages(rebuilt).map((m) => m.index)).toEqual([0]);
	});
});
