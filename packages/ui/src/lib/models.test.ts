import { describe, expect, test } from "bun:test";
import type { ModelInfo } from "@mica/protocol";
import { isModelVisible, modelDisplayName } from "./models.ts";

const catalog: ModelInfo[] = [
	{ provider: "anthropic", id: "claude-opus-5", name: "Claude Opus 5", thinkingLevels: [] },
];

describe("the name a transcript prints", () => {
	test("the catalog's name wins", () => {
		expect(modelDisplayName(catalog, "claude-opus-5", "anthropic")).toBe("Claude Opus 5");
	});

	test("an unloaded catalog reads the id back as words", () => {
		expect(modelDisplayName(undefined, "gpt-5.3-codex-spark")).toBe("GPT 5.3 Codex Spark");
		expect(modelDisplayName(undefined, "claude-opus-5-6")).toBe("Claude Opus 5.6");
		expect(modelDisplayName(undefined, "claude-3-5-sonnet-20241022")).toBe(
			"Claude 3.5 Sonnet 20241022",
		);
	});

	test("a size or a date in an id is not a version", () => {
		expect(modelDisplayName(undefined, "llama-3-1-8b")).toBe("Llama 3.1 8b");
		expect(modelDisplayName(undefined, "llama-3-8b")).toBe("Llama 3 8b");
		expect(modelDisplayName(undefined, "gpt-4-32k")).toBe("GPT 4 32k");
		expect(modelDisplayName(undefined, "o3-2025-04-16")).toBe("O3 2025 04 16");
		expect(modelDisplayName(undefined, "deepseek-r1-05-28")).toBe("Deepseek R1 05 28");
		expect(modelDisplayName(undefined, "gemini-2-5-pro-05-06")).toBe("Gemini 2.5 Pro 05 06");
	});

	test("the same id from another provider is not that model", () => {
		expect(modelDisplayName(catalog, "claude-opus-5", "bedrock")).toBe("Claude Opus 5");
	});
});

test("a picker leaves out hidden models, except the one in use", () => {
	const [opus] = catalog as [ModelInfo];
	const hidden = new Set(["anthropic/claude-opus-5"]);
	expect(isModelVisible(opus, new Set(), undefined)).toBe(true);
	expect(isModelVisible(opus, hidden, undefined)).toBe(false);
	expect(isModelVisible(opus, hidden, { provider: "bedrock", id: opus.id })).toBe(false);
	expect(isModelVisible(opus, hidden, opus)).toBe(true);
});
