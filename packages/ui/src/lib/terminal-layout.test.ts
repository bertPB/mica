import { describe, expect, test } from "bun:test";
import { settledTerminalGeometry } from "./terminal-layout.ts";

describe("terminal sizing", () => {
	test("does not publish the two-column opening measurement", () => {
		expect(
			settledTerminalGeometry({ cols: 2, rows: 24 }, { width: 2, height: 500 }, "entering"),
		).toBeNull();
		expect(settledTerminalGeometry({ cols: 72, rows: 24 }, { width: 560, height: 500 })).toEqual({
			cols: 72,
			rows: 24,
		});
	});
});
