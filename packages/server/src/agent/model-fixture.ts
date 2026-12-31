import type { Api, Model } from "@earendil-works/pi-ai";

/*
 * A real base Pi model object, for tests.
 *
 * This exists so a catalog test cannot pass against a shape base Pi never
 * produces. The catalog reported no effort levels for months because its fakes
 * were two-field objects, so nothing noticed when the field names it read
 * stopped existing. TypeScript now requires the whole shape here, and a test
 * that wants one different field says which.
 */
export function fixtureModel(
	overrides: Partial<Model<Api>> & Pick<Model<Api>, "provider" | "id">,
): Model<Api> {
	return {
		api: "openai-completions",
		baseUrl: "https://models.example.test/v1",
		name: overrides.id,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
		...overrides,
	};
}
