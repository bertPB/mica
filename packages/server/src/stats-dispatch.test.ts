import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "@mica/protocol";
import { type DispatchContext, dispatch, firstDivergence } from "./dispatch.ts";

describe("getStats on an idle session", () => {
	test("reads the file and never attaches an agent", async () => {
		let attached = 0;
		const stats = { totalMessages: 3 };
		const context = {
			supervisor: {
				get: () => null,
				attach: async () => {
					attached += 1;
					throw new Error("attach should not run");
				},
			},
			store: { find: async () => ({ id: "s1", path: "/tmp/s1.jsonl", cwd: "/tmp" }) },
			readOnlySessions: { readStats: async () => stats },
		} as unknown as DispatchContext;

		await expect(dispatch({ command: "getStats", sessionId: "s1" }, context)).resolves.toBe(stats);
		expect(attached).toBe(0);
	});
});

describe("firstDivergence", () => {
	const user = (index: number, text: string): ChatMessage => ({
		id: `msg:${index}`,
		index,
		timestamp: 0,
		role: "user",
		content: [{ type: "text", text }],
	});
	test("reports structural differences without exposing message content", () => {
		const diskContent = "private disk message body";
		const liveContent = "private live message body";
		const report = firstDivergence([user(0, diskContent)], [user(0, liveContent)]);
		expect(report).toMatchObject({ at: 0, id: "msg:0", role: "user", keys: ["content"] });
		expect(JSON.stringify(report)).not.toContain(diskContent);
		expect(JSON.stringify(report)).not.toContain(liveContent);
	});
	test("names the side that has more", () => {
		expect(firstDivergence([user(0, "a")], [user(0, "a"), user(1, "b")])).toMatchObject({
			at: 1,
			onlyOn: "live",
			id: "msg:1",
		});
	});
	test("is quiet when equal", () => {
		expect(firstDivergence([user(0, "a")], [user(0, "a")])).toEqual({ at: null });
	});
});
