import { describe, expect, test } from "bun:test";
import { turnWindow } from "./paging.ts";

const u = (extra: Record<string, unknown> = {}) => ({ role: "user", ...extra });
const a = () => ({ role: "assistant" });
const t = () => ({ role: "toolResult" });

describe("turnWindow", () => {
	test("no limit carries everything up to `before`", () => {
		const messages = [u(), a(), u(), a()];
		expect(turnWindow(messages, undefined, undefined)).toEqual({
			start: 0,
			end: 4,
			hasOlder: false,
		});
		expect(turnWindow(messages, 3, undefined)).toEqual({ start: 0, end: 3, hasOlder: false });
	});

	test("more turns than asked for opens at the oldest turn that fits", () => {
		const messages = [u(), a(), t(), u(), a(), u(), a(), a()];
		expect(turnWindow(messages, undefined, 2)).toEqual({ start: 3, end: 8, hasOlder: true });
		expect(turnWindow(messages, undefined, 1)).toEqual({ start: 5, end: 8, hasOlder: true });
	});

	test("exactly as many turns as asked for carries the whole conversation", () => {
		const messages = [a(), u(), a(), u(), a()];
		expect(turnWindow(messages, undefined, 2)).toEqual({ start: 0, end: 5, hasOlder: false });
	});

	test("steering and synthetic user messages do not start a turn", () => {
		const messages = [u(), a(), u({ steering: true }), a(), u({ synthetic: true }), a()];
		expect(turnWindow(messages, undefined, 1)).toEqual({ start: 0, end: 6, hasOlder: false });
	});

	test("with no turn at all the window is the last `limit` messages", () => {
		const messages = [a(), a(), a(), a()];
		expect(turnWindow(messages, undefined, 3)).toEqual({ start: 1, end: 4, hasOlder: true });
	});

	test("`before` ends the window and the count runs back from there", () => {
		const messages = [u(), a(), u(), a(), u(), a()];
		expect(turnWindow(messages, 4, 1)).toEqual({ start: 2, end: 4, hasOlder: true });
		expect(turnWindow(messages, 0, 1)).toEqual({ start: 0, end: 0, hasOlder: false });
		expect(turnWindow(messages, 99, 5)).toEqual({ start: 0, end: 6, hasOlder: false });
	});
});
