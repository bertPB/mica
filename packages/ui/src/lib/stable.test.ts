import { describe, expect, test } from "bun:test";
import { plainEqual, stabilizeList } from "./stable.ts";

describe("plainEqual", () => {
	test("compares plain data by structure", () => {
		expect(plainEqual({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] })).toBe(true);
		expect(plainEqual({ a: 1 }, { a: 1, b: undefined })).toBe(false);
		expect(plainEqual([1, 2], [2, 1])).toBe(false);
		expect(plainEqual(new Set(["a", "b"]), new Set(["b", "a"]))).toBe(true);
		expect(plainEqual(new Map([["k", { v: 1 }]]), new Map([["k", { v: 1 }]]))).toBe(true);
		expect(plainEqual(new Map([["k", 1]]), new Map([["k", 2]]))).toBe(false);
		expect(plainEqual(Number.NaN, Number.NaN)).toBe(true);
		expect(plainEqual(null, {})).toBe(false);
	});
});

describe("stabilizeList", () => {
	type Row = { id: string; text: string };
	const key = (row: Row) => row.id;

	test("keeps the old object for an unchanged element and the new for a changed one", () => {
		const a = { id: "a", text: "one" };
		const b = { id: "b", text: "two" };
		const previous = [a, b];
		const next = [
			{ id: "a", text: "one" },
			{ id: "b", text: "two more" },
		];
		const out = stabilizeList(previous, next, key);
		expect(out).not.toBe(previous);
		expect(out[0]).toBe(a);
		expect(out[1]).toBe(next[1]);
	});

	test("returns the previous list itself when nothing changed", () => {
		const previous = [{ id: "a", text: "one" }];
		expect(stabilizeList(previous, [{ id: "a", text: "one" }], key)).toBe(previous);
	});

	test("an element that moved keeps its object but the list is new", () => {
		const a = { id: "a", text: "one" };
		const b = { id: "b", text: "two" };
		const out = stabilizeList(
			[a, b],
			[
				{ id: "b", text: "two" },
				{ id: "a", text: "one" },
			],
			key,
		);
		expect(out).toEqual([b, a]);
		expect(out[0]).toBe(b);
	});
});
