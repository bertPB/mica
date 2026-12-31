import { describe, expect, test } from "bun:test";
import { credentialFingerprint } from "../../../agent-host/src/credential-fingerprint.ts";
import { type ProviderAuthRuntime, ProviderQuota } from "./quota.ts";

/*
 * The reader is tested against a fake runtime rather than a real credential store.
 * What matters here is which providers get asked, what happens when one of them
 * fails, and that a second read does not go back out to the network.
 */
type Call = { url: string; headers: Record<string, string> };

function harness(
	options: {
		oauth?: string[];
		bearers?: Record<string, string | undefined>;
		respond?: (url: string) => Response;
		accountId?: string;
		onReports?: ConstructorParameters<typeof ProviderQuota>[0]["onReports"];
	} = {},
) {
	const oauth = new Set(options.oauth ?? ["anthropic", "openai-codex"]);
	const calls: Call[] = [];
	const warnings: string[] = [];
	let now = 1_000_000;

	const runtime: ProviderAuthRuntime = {
		getAuth: async (providerId) => {
			const bearer =
				options.bearers === undefined ? `token-${providerId}` : options.bearers[providerId];
			return bearer === undefined ? undefined : { auth: { apiKey: bearer } };
		},
	};

	const quota = new ProviderQuota({
		agentDir: "/nowhere",
		runtime,
		now: () => now,
		onReports: options.onReports,
		readCredential: (providerId) =>
			oauth.has(providerId)
				? {
						type: "oauth",
						...(options.accountId === undefined ? {} : { accountId: options.accountId }),
					}
				: { type: "api" },
		onWarn: (message, detail) => warnings.push(`${message}:${String(detail.provider ?? "")}`),
		fetch: (async (url: string | URL | Request, init?: RequestInit) => {
			const text = String(url);
			calls.push({ url: text, headers: (init?.headers ?? {}) as Record<string, string> });
			return (
				options.respond?.(text) ??
				Response.json({
					limits: [{ kind: "session", percent: 50, severity: "normal", resets_at: null }],
					rate_limit: {
						allowed: true,
						limit_reached: false,
						primary_window: { used_percent: 50, limit_window_seconds: 3_600 },
					},
				})
			);
		}) as unknown as typeof globalThis.fetch,
	});

	return { quota, calls, warnings, advance: (ms: number) => (now += ms) };
}

describe("ProviderQuota", () => {
	test("publishes fresh reports without extra requests on cached reads", async () => {
		const delivered: unknown[] = [];
		const { quota, calls, advance } = harness({ onReports: (reports) => delivered.push(reports) });
		const reports = await quota.read();
		expect(delivered).toEqual([reports]);
		await quota.read();
		expect(calls).toHaveLength(2);
		expect(delivered).toHaveLength(1);
		advance(60_001);
		await quota.read();
		expect(delivered).toHaveLength(2);
	});

	test("asks every provider signed in with OAuth", async () => {
		const { quota, calls } = harness();
		const reports = await quota.read();
		expect(reports.map((report) => report.provider).sort()).toEqual(["anthropic", "openai-codex"]);
		expect(calls).toHaveLength(2);
	});

	/*
	 * These endpoints report what a subscription has left. An API key has no plan
	 * behind it, so asking would spend a request to be told nothing.
	 */
	test("leaves alone a provider signed in with an API key", async () => {
		const { quota, calls } = harness({ oauth: ["anthropic"] });
		const reports = await quota.read();
		expect(reports.map((report) => report.provider)).toEqual(["anthropic"]);
		expect(calls).toHaveLength(1);
	});

	test("sends the bearer base Pi handed back", async () => {
		const { quota, calls } = harness({ oauth: ["anthropic"] });
		await quota.read();
		expect(calls[0]?.headers.authorization).toBe("Bearer token-anthropic");
	});

	test("names the account on the Codex request when the store knows it", async () => {
		const { quota, calls } = harness({ oauth: ["openai-codex"], accountId: "acct-1" });
		const reports = await quota.read();
		expect(reports[0]?.metadata?.credentialFingerprint).toBe(
			credentialFingerprint("openai-codex", "oauth:acct-1"),
		);
		expect(calls[0]?.headers["ChatGPT-Account-Id"]).toBe("acct-1");
	});

	test("omits the account header rather than sending an empty one", async () => {
		const { quota, calls } = harness({ oauth: ["openai-codex"] });
		await quota.read();
		expect("ChatGPT-Account-Id" in (calls[0]?.headers ?? {})).toBe(false);
	});

	test("keeps the providers that answered when one fails", async () => {
		const { quota, warnings } = harness({
			respond: (url) =>
				url.includes("anthropic")
					? new Response("nope", { status: 500 })
					: Response.json({
							rate_limit: {
								allowed: true,
								limit_reached: false,
								primary_window: { used_percent: 7, limit_window_seconds: 3_600 },
							},
						}),
		});
		const reports = await quota.read();
		expect(reports.map((report) => report.provider)).toEqual(["openai-codex"]);
		expect(warnings).toContain("provider quota request failed:anthropic");
	});

	/*
	 * A held short answer would drop the failed provider from the panel for the whole
	 * cache window, with nothing on screen saying a request had failed.
	 */
	test("does not hold an answer a provider failed to give", async () => {
		let failing = true;
		const { quota, calls } = harness({
			respond: (url) =>
				failing && url.includes("anthropic")
					? new Response("nope", { status: 500 })
					: Response.json({
							limits: [{ kind: "session", percent: 3, severity: "normal", resets_at: null }],
							rate_limit: {
								allowed: true,
								limit_reached: false,
								primary_window: { used_percent: 7, limit_window_seconds: 3_600 },
							},
						}),
		});
		expect((await quota.read()).map((report) => report.provider)).toEqual(["openai-codex"]);
		expect(calls).toHaveLength(2);

		failing = false;
		// Straight back out to the providers, with no wait for the cache to lapse.
		expect((await quota.read()).map((report) => report.provider).sort()).toEqual([
			"anthropic",
			"openai-codex",
		]);
		expect(calls).toHaveLength(4);
	});

	test("treats a payload that maps to nothing as a failure", async () => {
		const { quota, calls } = harness({
			oauth: ["anthropic"],
			respond: () => Response.json({ limits: [] }),
		});
		expect(await quota.read()).toEqual([]);
		await quota.read();
		expect(calls).toHaveLength(2);
	});

	/*
	 * `getAuth` refreshes an expired token over the network, and base Pi sets no
	 * deadline of its own when it is given no signal. Without one here, a refresh
	 * that never answers would leave every later read waiting behind it.
	 */
	test("gives up on a bearer that never arrives", async () => {
		const stuck = new ProviderQuota({
			agentDir: "/nowhere",
			timeoutMs: 20,
			runtime: {
				getAuth: (_providerId, overrides) =>
					new Promise((_resolve, reject) => {
						overrides?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
					}),
			},
			readCredential: () => ({ type: "oauth" }),
			fetch: (async () => Response.json({})) as unknown as typeof globalThis.fetch,
		});
		expect(await stuck.read()).toEqual([]);
	});

	test("survives a provider that throws", async () => {
		const { quota, warnings } = harness({
			oauth: ["anthropic"],
			respond: () => {
				throw new Error("socket closed");
			},
		});
		expect(await quota.read()).toEqual([]);
		expect(warnings).toContain("provider quota request errored:anthropic");
	});

	test("skips a provider with no usable bearer", async () => {
		const { quota, calls } = harness({ bearers: { anthropic: "t", "openai-codex": undefined } });
		const reports = await quota.read();
		expect(reports.map((report) => report.provider)).toEqual(["anthropic"]);
		expect(calls).toHaveLength(1);
	});

	test("holds the answer, so reopening the panel costs nothing", async () => {
		const { quota, calls } = harness();
		await quota.read();
		await quota.read();
		expect(calls).toHaveLength(2);
	});

	test("goes back out once the held answer is old", async () => {
		const { quota, calls, advance } = harness();
		await quota.read();
		advance(61_000);
		await quota.read();
		expect(calls).toHaveLength(4);
	});

	test("goes back out when the answer is dropped", async () => {
		const { quota, calls } = harness();
		await quota.read();
		quota.invalidate();
		await quota.read();
		expect(calls).toHaveLength(4);
	});

	/* Two panels opening together must not start two sets of provider calls. */
	test("shares one read between callers arriving together", async () => {
		const { quota, calls } = harness();
		await Promise.all([quota.read(), quota.read(), quota.read()]);
		expect(calls).toHaveLength(2);
	});
});
