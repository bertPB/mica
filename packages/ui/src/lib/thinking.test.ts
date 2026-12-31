import { describe, expect, test } from "bun:test";
import type { ModelChange, ModelRef, ThinkingLevel } from "@mica/protocol";
import {
	effortHistoryByModel,
	latestModelForChanges,
	modelKey,
	resolveModelEffort,
	thinkingLevelForModel,
} from "./models.ts";

describe("history effort", () => {
	const model: ModelRef = { provider: "anthropic", id: "claude-opus-5" };

	test("uses the effort from the latest matching model change", () => {
		const changes: ModelChange[] = [
			{
				id: "old",
				timestamp: 1,
				to: model,
				thinkingLevel: "medium",
				actor: "you",
			},
			{
				id: "new",
				timestamp: 2,
				to: model,
				thinkingLevel: "high",
				actor: "you",
			},
		];

		expect(thinkingLevelForModel(model, changes)).toBe("high");
	});

	test("finds the newest route when changes arrive out of order", () => {
		const other: ModelRef = { provider: "openai", id: "gpt-5.6" };
		const changes: ModelChange[] = [
			{ id: "new", timestamp: 2, to: other, actor: "you" },
			{ id: "old", timestamp: 1, to: model, actor: "you" },
		];

		expect(latestModelForChanges(changes)).toEqual(other);
	});

	test("does not use effort recorded for another model", () => {
		const changes: ModelChange[] = [
			{
				id: "other",
				timestamp: 1,
				to: { provider: "openai", id: "gpt-5.6" },
				thinkingLevel: "high",
				actor: "you",
			},
		];

		expect(thinkingLevelForModel(model, changes)).toBeUndefined();
	});

	test("does not reuse an older effort after the model clears it", () => {
		const changes: ModelChange[] = [
			{
				id: "old",
				timestamp: 1,
				to: model,
				thinkingLevel: "high",
				actor: "you",
			},
			{ id: "new", timestamp: 2, to: model, actor: "you" },
		];

		expect(thinkingLevelForModel(model, changes)).toBeUndefined();
	});

	test("keys history by model and applies later changes after sorting", () => {
		const other: ModelRef = { provider: "openai", id: "gpt-5.6" };
		const changes: ModelChange[] = [
			{
				id: "latest",
				timestamp: 30,
				to: model,
				thinkingLevel: "high",
				actor: "you",
			},
			{
				id: "other",
				timestamp: 10,
				to: other,
				thinkingLevel: "low",
				actor: "you",
			},
			{
				id: "middle",
				timestamp: 20,
				to: model,
				thinkingLevel: "medium",
				actor: "you",
			},
		];

		const history = effortHistoryByModel(changes);

		expect(modelKey(model)).toBe("anthropic/claude-opus-5");
		expect([...history.keys()]).toEqual([modelKey(other), modelKey(model)]);
		expect(history.get(modelKey(model))).toBe("high");
		expect(history.get(modelKey(other))).toBe("low");
	});

	test("keeps a model history key when a later change clears effort", () => {
		const changes: ModelChange[] = [
			{
				id: "old",
				timestamp: 1,
				to: model,
				thinkingLevel: "high",
				actor: "you",
			},
			{ id: "clear", timestamp: 2, to: model, actor: "you" },
		];

		const history = effortHistoryByModel(changes);

		expect(history.has(modelKey(model))).toBe(true);
		expect(history.get(modelKey(model))).toBeUndefined();
	});

	test("prefers a valid draft over the committed history", () => {
		const levels: ThinkingLevel[] = ["low", "medium", "high"];
		const history = new Map<string, ThinkingLevel | undefined>([[modelKey(model), "medium"]]);

		expect(resolveModelEffort(model, levels, "low", "high", history)).toBe("high");
	});

	test("uses the first advertised level for invalid history", () => {
		const levels: ThinkingLevel[] = ["low", "medium", "high"];
		const history = new Map<string, ThinkingLevel | undefined>([[modelKey(model), "xhigh"]]);

		expect(resolveModelEffort(model, levels, "high", undefined, history)).toBe("low");
	});

	test("does not consult current effort after history clears it", () => {
		const levels: ThinkingLevel[] = ["low", "medium", "high"];
		const history = new Map<string, ThinkingLevel | undefined>([[modelKey(model), undefined]]);

		expect(resolveModelEffort(model, levels, "high", undefined, history)).toBe("low");
	});

	test("returns no control value for an empty advertised scale", () => {
		const history = new Map<string, ThinkingLevel | undefined>();

		expect(resolveModelEffort(model, [], "high", "low", history)).toBeUndefined();
	});
});
