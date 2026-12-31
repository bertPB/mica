import { describe, expect, test } from "bun:test";
import {
	applyElision,
	cacheIsCold,
	ELIDED_ENTRY_TYPE,
	elidedIds,
	elisionCandidates,
	MIN_SAVINGS_TOKENS,
	nextElision,
	recalledPage,
} from "./pruning.ts";

const CACHE_TTL_MS = 5 * 60_000;

/** One call and its result, `tokens` tokens of output, reading `path` when given. */
function call(
	id: string,
	tokens: number,
	options: { tool?: string; path?: string; isError?: boolean } = {},
) {
	const tool = options.tool ?? (options.path ? "read" : "bash");
	return [
		{
			role: "assistant",
			content: [
				{ type: "toolCall", id, name: tool, arguments: options.path ? { path: options.path } : {} },
			],
		},
		{
			role: "toolResult",
			toolCallId: id,
			toolName: tool,
			isError: options.isError === true,
			content: [{ type: "text", text: "x".repeat(tokens * 4) }],
		},
	];
}

describe("which results may be elided", () => {
	test("the newest output stays whole, and older output beyond it is eligible", () => {
		const messages = [...call("old", 30_000), ...call("mid", 30_000), ...call("new", 30_000)];
		const candidates = elisionCandidates(messages, { protectTokens: 40_000 });
		// `new` and `mid` fill the protected window; only `old` sits past it.
		expect([...candidates.keys()]).toEqual(["old"]);
	});

	test("a file read again later is eligible even inside the window", () => {
		const messages = [
			...call("first", 500, { path: "a.ts" }),
			...call("again", 500, { path: "a.ts" }),
		];
		expect([...elisionCandidates(messages).keys()]).toEqual(["first"]);
	});

	test("errors, skill results, and results smaller than their note are never elided", () => {
		const messages = [
			...call("failed", 30_000, { isError: true }),
			...call("skill", 30_000, { tool: "skill" }),
			...call("tiny", 10),
			...call("recent", 45_000),
		];
		expect([...elisionCandidates(messages).keys()]).toEqual([]);
	});
});

describe("what gets elided this time", () => {
	test("nothing below the minimum saving, because each addition rewrites the prefix", () => {
		const small = new Map([["a", MIN_SAVINGS_TOKENS - 1]]);
		expect(nextElision(small, new Set()).ids).toEqual([]);
		const enough = new Map([["a", MIN_SAVINGS_TOKENS]]);
		expect(nextElision(enough, new Set()).ids).toEqual(["a"]);
	});

	test("what is already elided is not counted again", () => {
		const candidates = new Map([
			["a", MIN_SAVINGS_TOKENS],
			["b", 100],
		]);
		expect(nextElision(candidates, new Set(["a"])).ids).toEqual([]);
	});

	test("the set is read back from the session and only grows", () => {
		const ids = elidedIds([
			{ type: "custom", customType: ELIDED_ENTRY_TYPE, data: { ids: ["a"] } },
			{ type: "custom", customType: "other", data: { ids: ["z"] } },
			{ type: "custom", customType: ELIDED_ENTRY_TYPE, data: { ids: ["b"] } },
		]);
		expect([...ids]).toEqual(["a", "b"]);
	});
});

describe("applying it", () => {
	test("swaps only the elided results, and says how to get them back", () => {
		const messages = [...call("a", 100), ...call("b", 100)];
		const applied = applyElision(messages, new Set(["a"]));
		const text = (applied[1] as { content: { text: string }[] }).content[0]?.text ?? "";
		expect(text).toContain('search_history with id "a"');
		expect(applied[3]).toBe(messages[3]);
		// The input is a copy Pi hands over; the originals are never touched.
		expect((messages[1] as { content: { text: string }[] }).content[0]?.text).toHaveLength(400);
	});

	test("the same set gives the same request, which is what keeps the cache", () => {
		const messages = [...call("a", 100), ...call("b", 100)];
		expect(JSON.stringify(applyElision(messages, new Set(["a"])))).toBe(
			JSON.stringify(applyElision(messages, new Set(["a"]))),
		);
	});

	test("a long recalled result pages, so none of it is out of reach", () => {
		const text = `HEAD${"m".repeat(1_500)}MIDDLE${"m".repeat(1_500)}TAIL`;
		let offset = 0;
		let read = "";
		for (let page = 0; page < 10; page++) {
			const chunk = recalledPage(text, offset, 1_000);
			const body = chunk.slice(chunk.indexOf("\n") + 1);
			read += body;
			const next = chunk.match(/offset (\d+)/);
			if (!next) break;
			offset = Number(next[1]);
		}
		expect(read).toBe(text);
	});

	test("a short result comes back whole, with no paging note", () => {
		expect(recalledPage("short", 0, 1_000)).toBe("short");
	});
});

describe("whether the cache is cold", () => {
	const now = 10 * CACHE_TTL_MS;
	const reply = (timestamp: number) => ({
		type: "message",
		message: { role: "assistant", timestamp },
	});
	const user = { type: "message", message: { role: "user", timestamp: now } };

	test("unknown lifetime never expires by assumption", () => {
		expect(cacheIsCold([reply(now - CACHE_TTL_MS + 1), user], now)).toBe(false);
		expect(cacheIsCold([reply(now - CACHE_TTL_MS - 1), user], now)).toBe(false);
	});

	test("cold after a compaction until the next reply", () => {
		const compaction = { type: "compaction" };
		expect(cacheIsCold([reply(now), compaction, user], now)).toBe(true);
		expect(cacheIsCold([reply(now), compaction, reply(now)], now)).toBe(false);
	});
});
