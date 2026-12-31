import { describe, expect, test } from "bun:test";
import { groupNotices } from "./Toasts.tsx";

const notice = (id: string, message: string, at: number, level: "info" | "error" = "info") => ({
	id,
	message,
	level,
	at,
});

describe("which notices share a toast", () => {
	test("an identical repeat counts up instead of stacking", () => {
		const groups = groupNotices([
			notice("a", "Memory saved", 0),
			notice("b", "Memory saved", 9000),
		]);
		expect(groups).toMatchObject([{ id: "a", ids: ["a", "b"], count: 2, lines: ["Memory saved"] }]);
	});

	test("a burst of lines is one toast", () => {
		const groups = groupNotices([
			notice("a", "MCP servers:", 0),
			notice("b", "github: connected", 50),
			notice("c", "linear: connected", 100),
		]);
		expect(groups).toHaveLength(1);
		expect(groups[0]?.lines).toEqual(["MCP servers:", "github: connected", "linear: connected"]);
	});

	test("a multi-line message is grouped on its own", () => {
		expect(groupNotices([notice("a", "one\ntwo", 0)])[0]?.lines).toEqual(["one", "two"]);
	});

	test("notices apart in time or level stay apart", () => {
		expect(groupNotices([notice("a", "x", 0), notice("b", "y", 5000)])).toHaveLength(2);
		expect(groupNotices([notice("a", "x", 0), notice("b", "y", 10, "error")])).toHaveLength(2);
	});
});
