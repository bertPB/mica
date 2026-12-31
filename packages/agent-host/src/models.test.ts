import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { offeredModels, thinkingLevelsFor, toModelInfo } from "./models.ts";

/*
 * The server's catalog and this host both used to map a model, and only this
 * copy was moved to base Pi. The other kept reading omp's `thinking.efforts`,
 * so every model came back with no effort levels and the composer offered none.
 * There is one copy now, and these tests hold it to base Pi's real metadata.
 */

function model(overrides: Partial<Model<Api>> & Pick<Model<Api>, "provider" | "id">): Model<Api> {
	return {
		api: "openai-completions",
		baseUrl: "https://models.example.test/v1",
		name: overrides.id,
		reasoning: false,
		input: ["text"],
		cost: { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 128_000,
		...overrides,
	};
}

describe("thinkingLevelsFor", () => {
	test("offers nothing for a model that does not reason", () => {
		expect(thinkingLevelsFor(model({ provider: "openai", id: "gpt-5.4-mini" }))).toEqual([]);
	});

	test("offers every level for a reasoning model that refuses none", () => {
		expect(
			thinkingLevelsFor(model({ provider: "openai-codex", id: "gpt-5.6-sol", reasoning: true })),
		).toEqual(["low", "medium", "high", "xhigh", "max"]);
	});

	/*
	 * The map is a partial table of provider-specific names. A key present with a
	 * value is a rename, not a refusal, and a key absent means the level works
	 * under its own name. Only an explicit null refuses.
	 */
	test("keeps a renamed level and drops only a refused one", () => {
		const levels = thinkingLevelsFor(
			model({
				provider: "openai-codex",
				id: "gpt-5.3-codex-spark",
				reasoning: true,
				thinkingLevelMap: { xhigh: "xhigh", low: "minimal", max: null },
			}),
		);
		expect(levels).toContain("xhigh");
		expect(levels).toContain("low");
		expect(levels).toContain("medium");
		expect(levels).not.toContain("max");
	});

	test("never offers off or minimal, whatever the model advertises", () => {
		const levels = thinkingLevelsFor(
			model({ provider: "openai", id: "gpt-5.5", reasoning: true, thinkingLevelMap: {} }),
		);
		expect(levels).not.toContain("off");
		expect(levels).not.toContain("minimal");
	});
});

describe("toModelInfo", () => {
	test("carries the metadata the picker displays", () => {
		expect(
			toModelInfo(
				model({
					provider: "openai-codex",
					id: "gpt-5.3-codex-spark",
					name: "GPT-5.3 Codex Spark",
					reasoning: true,
					thinkingLevelMap: { low: null },
				}),
			),
		).toEqual({
			provider: "openai-codex",
			id: "gpt-5.3-codex-spark",
			name: "GPT-5.3 Codex Spark",
			contextWindow: 128_000,
			maxOutput: 128_000,
			priceIn: 1.75,
			priceOut: 14,
			thinkingLevels: ["medium", "high", "xhigh", "max"],
		});
	});
});

describe("offeredModels", () => {
	const tokenFor = (account: string) =>
		`h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } })).toString("base64url")}.s`;
	const models = [
		model({ provider: "openai-codex", id: "gpt-5.5", baseUrl: "https://codex.test/api" }),
		model({
			provider: "openai-codex",
			id: "gpt-5.3-codex-spark",
			baseUrl: "https://codex.test/api",
		}),
		model({ provider: "anthropic", id: "claude" }),
	];
	const runtime = (account: string) => ({
		getAvailable: async () => models,
		getAuth: async () => ({ auth: { apiKey: tokenFor(account) } }),
	});

	test("drops Codex models the account is not entitled to, and asks once", async () => {
		const previous = globalThis.fetch;
		const asked: string[] = [];
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			asked.push(`${url} ${new Headers(init.headers).get("chatgpt-account-id")}`);
			return Response.json({ models: [{ slug: "gpt-5.5" }] });
		}) as unknown as typeof fetch;
		try {
			const ids = async () =>
				(await offeredModels(runtime("acct-1") as never)).map((entry) => entry.id);
			expect(await ids()).toEqual(["gpt-5.5", "claude"]);
			expect(await ids()).toEqual(["gpt-5.5", "claude"]);
			expect(asked).toEqual(["https://codex.test/api/codex/models?client_version=999.0.0 acct-1"]);
		} finally {
			globalThis.fetch = previous;
		}
	});

	test("keeps everything when the entitlement cannot be read", async () => {
		const previous = globalThis.fetch;
		globalThis.fetch = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
		try {
			const offered = await offeredModels(runtime("acct-2") as never);
			expect(offered.map((entry) => entry.id)).toEqual(models.map((entry) => entry.id));
		} finally {
			globalThis.fetch = previous;
		}
	});
});

describe("Pi model catalog", () => {
	test("exposes native GPT-6.1 and GPT-6.2 Sol metadata for OpenAI and Codex", async () => {
		const runtime = await ModelRuntime.create({
			authPath: join(tmpdir(), "mica-model-catalog-test-auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});

		for (const provider of ["openai", "openai-codex"]) {
			for (const version of ["6.1", "6.2"]) {
				const model = runtime.getModel(provider, `gpt-${version}-sol`);
				expect(model).toBeDefined();
				if (!model) throw new Error(`Missing ${provider} GPT-${version} Sol catalog entry`);

				expect(toModelInfo(model)).toMatchObject({
					provider,
					id: `gpt-${version}-sol`,
					name: `GPT-${version} Sol`,
					contextWindow: provider === "openai-codex" ? 500_000 : 272_000,
					maxOutput: 128_000,
					priceIn: 2,
					priceOut: 10,
					thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
				});
			}
		}
	});
});
