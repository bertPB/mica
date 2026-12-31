import { describe, expect, test } from "bun:test";
import type { ModelInfo, ThinkingLevel } from "@mica/protocol";
import { effortPairings } from "../../lib/effort-mark.ts";

const LEVELS: ThinkingLevel[] = ["low", "medium", "high", "xhigh"];

function model(provider: string, id: string, extra: Partial<ModelInfo> = {}): ModelInfo {
	return { provider, id, thinkingLevels: LEVELS, contextWindow: 200_000, ...extra };
}

const rows = effortPairings([model("anthropic", "claude-sonnet-5")], {
	model: { provider: "anthropic", id: "claude-sonnet-5" },
	level: "medium",
});

/**
 * `renderToStaticMarkup` has no DOM, so the pairing rows can be checked independently
 * of the chat or new-session column that hosts the portal.
 */
describe("effortPairings feeding the palette", () => {
	test("the current model leads and is the one marked", () => {
		expect(rows[0]).toMatchObject({ level: "medium", current: true });
		expect(rows.filter((row) => row.current)).toHaveLength(1);
	});

	test("one row, carrying every stop the rail can walk", () => {
		expect(rows).toHaveLength(1);
		expect(rows[0]?.levels).toEqual(LEVELS);
	});

	test("a model that cannot be chosen carries its reason instead of a bare absence", () => {
		const guarded = effortPairings(
			[model("anthropic", "claude-haiku-5", { contextWindow: 1_000 })],
			{ model: undefined, level: undefined },
			() => "context too small",
		);
		expect(guarded.every((row) => row.reason === "context too small")).toBe(true);
	});

	test("no reason means the row is selectable", () => {
		expect(rows.every((row) => row.reason === undefined)).toBe(true);
	});
});
