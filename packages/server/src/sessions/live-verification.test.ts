import { describe, expect, test } from "bun:test";
import { stillVerified, verifiedFrom } from "./live-verification.ts";

const file = { size: 1_000, mtimeMs: 50 };
const page = { totalMessages: 8, messages: [{}, {}] };

describe("trusting a live page without the disk", () => {
	test("holds while the file, the branch and the count are what they were", () => {
		const verified = verifiedFrom(file, page, "leaf-1");
		expect(stillVerified(verified, file, page, "leaf-1")).toBe(true);
	});

	test("a write to the file, a different branch or a different count ends it", () => {
		const verified = verifiedFrom(file, page, "leaf-1");
		expect(stillVerified(verified, { size: 1_001, mtimeMs: 50 }, page, "leaf-1")).toBe(false);
		expect(stillVerified(verified, { size: 1_000, mtimeMs: 51 }, page, "leaf-1")).toBe(false);
		expect(stillVerified(verified, file, page, "leaf-2")).toBe(false);
		expect(stillVerified(verified, file, { ...page, totalMessages: 9 }, "leaf-1")).toBe(false);
	});

	test("nothing is trusted before a compare has passed, or when the host answers nothing", () => {
		expect(stillVerified(undefined, file, page, "leaf-1")).toBe(false);
		const verified = verifiedFrom(file, page, "leaf-1");
		expect(stillVerified(verified, undefined, page, "leaf-1")).toBe(false);
		expect(stillVerified(verified, file, { totalMessages: 8, messages: [] }, "leaf-1")).toBe(false);
	});
});
