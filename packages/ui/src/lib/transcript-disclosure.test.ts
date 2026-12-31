import { expect, test } from "bun:test";
import { TranscriptDisclosure } from "./transcript-disclosure.ts";

test("disclosure is view-scoped and preserves explicit closed choices", () => {
	const view = new TranscriptDisclosure();
	const other = new TranscriptDisclosure();
	let notifications = 0;
	const unsubscribe = view.subscribe(() => notifications++);
	view.set("reasoning:msg:1:0", false);
	view.set("card:call", true);
	view.set("card:call", true);
	expect(view.get("reasoning:msg:1:0")).toBe(false);
	expect(view.get("card:call")).toBe(true);
	expect(other.get("card:call")).toBeUndefined();
	expect(notifications).toBe(2);
	view.set("card:call", undefined);
	expect(view.get("card:call")).toBeUndefined();
	unsubscribe();
	view.set("card:call", false);
	expect(notifications).toBe(3);
});
