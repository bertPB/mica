import { describe, expect, test } from "bun:test";
import type { ModelInfo, ThinkingLevel } from "@mica/protocol";
import {
	EFFORT_MARK_SQUARES,
	effortMarkFill,
	effortPairings,
	filterPairings,
	stepEffort,
} from "./effort-mark.ts";

function model(
	provider: string,
	id: string,
	thinkingLevels: ThinkingLevel[],
	extra: Partial<ModelInfo> = {},
): ModelInfo {
	return { provider, id, thinkingLevels, ...extra };
}

/** The scale the product offers. */
const DRAWN: ThinkingLevel[] = ["low", "medium", "high", "xhigh"];

describe("effortMarkFill", () => {
	test("each stop of a four-stop scale takes one more square", () => {
		expect(effortMarkFill("low", DRAWN)).toBe(1);
		expect(effortMarkFill("medium", DRAWN)).toBe(2);
		expect(effortMarkFill("high", DRAWN)).toBe(3);
		expect(effortMarkFill("xhigh", DRAWN)).toBe(4);
	});

	test("never exceeds the four squares, however long the scale", () => {
		const long: ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];
		for (const level of long) {
			const fill = effortMarkFill(level, long);
			expect(fill).toBeGreaterThanOrEqual(0);
			expect(fill).toBeLessThanOrEqual(EFFORT_MARK_SQUARES);
		}
		// A longer scale compresses rather than overflowing, and stays monotonic.
		const fills = long.map((level) => effortMarkFill(level, long));
		expect(fills).toEqual([1, 2, 3, 4, 4]);
	});

	test("the top stop always fills every square", () => {
		for (const levels of [DRAWN, ["low", "high"], ["low", "max"]] as ThinkingLevel[][]) {
			expect(effortMarkFill(levels[levels.length - 1], levels)).toBe(EFFORT_MARK_SQUARES);
		}
	});

	test("a level the model does not advertise draws empty rather than guessing", () => {
		expect(effortMarkFill("max", DRAWN)).toBe(0);
		expect(effortMarkFill(undefined, DRAWN)).toBe(0);
	});

	test("a model with no advertised scale draws empty", () => {
		expect(effortMarkFill("high", [])).toBe(0);
	});
});

describe("stepEffort", () => {
	test("walks up and wraps at the top", () => {
		expect(stepEffort("low", DRAWN, 1)).toBe("medium");
		expect(stepEffort("medium", DRAWN, 1)).toBe("high");
		expect(stepEffort("high", DRAWN, 1)).toBe("xhigh");
		expect(stepEffort("xhigh", DRAWN, 1)).toBe("low");
	});

	test("walks down and wraps at the bottom", () => {
		expect(stepEffort("high", DRAWN, -1)).toBe("medium");
		expect(stepEffort("low", DRAWN, -1)).toBe("xhigh");
	});

	test("skips stops the model does not advertise", () => {
		const sparse: ThinkingLevel[] = ["low", "high"];
		expect(stepEffort("low", sparse, 1)).toBe("high");
		expect(stepEffort("high", sparse, 1)).toBe("low");
	});

	test("an unknown current level enters at the near end", () => {
		expect(stepEffort("max", DRAWN, 1)).toBe("low");
		expect(stepEffort("max", DRAWN, -1)).toBe("xhigh");
		expect(stepEffort(undefined, DRAWN, 1)).toBe("low");
	});

	test("a model that cannot think has nowhere to step", () => {
		expect(stepEffort("high", [], 1)).toBeUndefined();
	});
});

describe("effortPairings", () => {
	const models = [
		model("anthropic", "claude-sonnet-5", DRAWN, { contextWindow: 200_000 }),
		model("openai", "gpt-5.2", ["low", "high"], { contextWindow: 400_000 }),
	];

	test("one row per model, carrying the stops it advertises", () => {
		const rows = effortPairings(models, { model: undefined, level: undefined });
		expect(rows).toHaveLength(2);
		expect(rows.map((row) => row.id)).toEqual(["anthropic/claude-sonnet-5", "openai/gpt-5.2"]);
		expect(rows[1]?.levels).toEqual(["low", "high"]);
	});

	test("the row is named, and falls back to provider/id without a catalog name", () => {
		const named = model("anthropic", "claude-opus-5", DRAWN, { name: "Opus 5" });
		const rows = effortPairings([named, ...models], { model: undefined, level: undefined });
		expect(rows.map((row) => row.name)).toEqual([
			"Opus 5",
			"anthropic/claude-sonnet-5",
			"openai/gpt-5.2",
		]);
	});

	test("a row opens on the effort the session already recorded for that model", () => {
		const rows = effortPairings(
			models,
			{ model: undefined, level: "low" },
			undefined,
			new Map([["anthropic/claude-sonnet-5", "high" as ThinkingLevel]]),
		);
		expect(rows[0]?.level).toBe("high");
		// No history for the other, so it opens on the session's own effort.
		expect(rows[1]?.level).toBe("low");
	});

	test("the current model comes first and is flagged", () => {
		const rows = effortPairings(models, {
			model: { provider: "openai", id: "gpt-5.2" },
			level: "high",
		});
		expect(rows[0]?.key).toBe("openai/gpt-5.2");
		expect(rows[0]?.current).toBe(true);
		expect(rows.filter((row) => row.current)).toHaveLength(1);
	});

	test("the rest keep configured order, so the list does not move under the reader", () => {
		const rows = effortPairings(models, {
			model: { provider: "openai", id: "gpt-5.2" },
			level: "high",
		});
		expect(rows.slice(1).map((row) => row.key)).toEqual(["anthropic/claude-sonnet-5"]);
	});

	test("carries the context window, the only figure in the surface", () => {
		const rows = effortPairings(models, { model: undefined, level: undefined });
		expect(rows[0]?.contextWindow).toBe(200_000);
	});

	test("a model that cannot think still gets a row, with no stops to walk", () => {
		const rows = effortPairings([model("local", "tiny", [])], {
			model: undefined,
			level: undefined,
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ key: "local/tiny", level: undefined, levels: [] });
	});
});

describe("filterPairings", () => {
	const rows = effortPairings(
		[
			model("anthropic", "claude-opus-5", DRAWN),
			model("anthropic", "claude-sonnet-5", DRAWN),
			model("openai", "gpt-5.2", ["low", "high"]),
		],
		{ model: undefined, level: undefined },
	);

	test("an empty query keeps everything", () => {
		expect(filterPairings(rows, "   ")).toHaveLength(rows.length);
	});

	test("two tokens both have to land, in any order", () => {
		expect(filterPairings(rows, "anth opus").map((row) => row.key)).toEqual([
			"anthropic/claude-opus-5",
		]);
		expect(filterPairings(rows, "opus anth")).toEqual(filterPairings(rows, "anth opus"));
	});

	test("a token must begin a word, so it cannot match across a boundary", () => {
		// `op` begins "opus" and "openai" — but never "anthropic".
		const op = filterPairings(rows, "op");
		expect(op.length).toBe(2);
		expect(op.every((row) => /\b(opus|openai)/.test(row.id))).toBe(true);
	});

	test("typing more narrows", () => {
		expect(filterPairings(rows, "op").length).toBeGreaterThan(
			filterPairings(rows, "op sonnet").length,
		);
	});

	test("the stop word is not searched — effort is stepped on the row", () => {
		expect(filterPairings(rows, "med")).toHaveLength(0);
		expect(filterPairings(rows, "high")).toHaveLength(0);
	});

	test("matches the catalog name as well as the id", () => {
		const named = effortPairings([model("anthropic", "claude-opus-5", DRAWN, { name: "Opus 5" })], {
			model: undefined,
			level: undefined,
		});
		expect(filterPairings(named, "opus")).toHaveLength(1);
	});

	test("matches the provider", () => {
		expect(filterPairings(rows, "openai").every((row) => row.id.startsWith("openai/"))).toBe(true);
	});

	test("no match returns nothing rather than falling back to everything", () => {
		expect(filterPairings(rows, "gemi")).toHaveLength(0);
	});
});
