import { describe, expect, test } from "bun:test";
import { hasChanged } from "./file-freshness.ts";

const at = (size: number, modifiedAt: number) => ({ path: "/w/a.md", size, modifiedAt });

describe("noticing a file changed", () => {
	test("nothing changed is nothing to do", () => {
		expect(hasChanged(at(100, 5), at(100, 5))).toBe(false);
	});

	test("a new mtime counts", () => {
		expect(hasChanged(at(100, 5), at(100, 9))).toBe(true);
	});

	/*
	 * Size is checked independently of mtime, not as a fallback.
	 *
	 * A write inside the same clock tick leaves mtime alone while the contents differ —
	 * which on a coarse filesystem clock is an ordinary rewrite, not a rare race.
	 */
	test("a new size counts even when the clock did not move", () => {
		expect(hasChanged(at(100, 5), at(140, 5))).toBe(true);
	});

	test("a file with nothing known before is not a change", () => {
		// Opening a file is not the file changing; there is nothing to compare against.
		expect(hasChanged(undefined, at(100, 5))).toBe(false);
	});

	test("a different file is not a change to this one", () => {
		expect(hasChanged({ path: "/w/other.md", size: 1, modifiedAt: 1 }, at(100, 5))).toBe(false);
	});
});
