import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyWebAccessPolicy, webAccessConfigPath, writeWebAccessConfig } from "./web-access.ts";

async function scratch(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "web-access-"));
}

async function readConfig(dir: string): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(webAccessConfigPath(dir), "utf8")) as Record<string, unknown>;
}

describe("applyWebAccessPolicy", () => {
	/*
	 * The point of the module. Each of these was a deliberate decision, so each is
	 * named here rather than covered by one assertion over the whole object: a test
	 * that says "matches the policy" would pass just as happily after someone
	 * changed the policy by accident.
	 */
	test("registers three tools and withholds the fourth", () => {
		const config = applyWebAccessPolicy({});

		expect(config.tools).toEqual({
			webSearch: { enabled: true },
			fetchContent: { enabled: true },
			getSearchContent: { enabled: true },
			sourceCheck: { enabled: false },
		});
	});

	test("leaves no command that would wait for a person at the host", () => {
		const config = applyWebAccessPolicy({});

		expect(config.commands).toEqual({
			websearch: { enabled: false },
			curator: { enabled: false },
			search: { enabled: false },
			"google-account": { enabled: false },
		});
		expect(config).toMatchObject({ workflow: "none", autoOpenBrowser: false });
	});

	/*
	 * Two switches guard one thing, because the package only reads one of them.
	 * `allowBrowserCookies` covers its Gemini path. Authenticated fetch asks a
	 * different question: whether a named profile exists. Both answers have to be no.
	 */
	test("closes both ways into the browser's cookie store", () => {
		const config = applyWebAccessPolicy({
			allowBrowserCookies: true,
			authFetch: { work: { hosts: ["docs.example.com"], chromeProfile: "Profile 2" } },
		});

		expect(config.allowBrowserCookies).toBe(false);
		expect(config.authFetch).toBeNull();
	});

	test("turns off video, images and its own PDF conversion", () => {
		expect(applyWebAccessPolicy({})).toMatchObject({
			youtube: { enabled: false },
			video: { enabled: false },
			image: { enabled: false },
			pdf: { enabled: false },
		});
	});

	test("keeps the browser cookie store and hosted fetchers out", () => {
		expect(applyWebAccessPolicy({})).toMatchObject({
			allowBrowserCookies: false,
			fetchRouting: { allowRemoteHostedProviders: false },
		});
	});

	test("keeps GitHub repositories, pull requests and issues", () => {
		expect(applyWebAccessPolicy({})).toMatchObject({
			githubClone: { enabled: true },
			githubPrIssue: { enabled: true },
		});
	});

	/*
	 * The file is a credential store as well as a settings file. Writing policy into
	 * it must not cost someone the keys they put there by hand.
	 */
	test("keeps settings that are not ours", () => {
		const config = applyWebAccessPolicy({
			exaApiKey: "$EXA_API_KEY",
			proxy: "http://proxy.example:4444",
			searxngBaseUrl: "https://search.example.com",
		});

		expect(config).toMatchObject({
			exaApiKey: "$EXA_API_KEY",
			proxy: "http://proxy.example:4444",
			searxngBaseUrl: "https://search.example.com",
		});
	});

	test("keeps a neighbour inside a section it also writes to", () => {
		const config = applyWebAccessPolicy({
			fetchRouting: { providers: ["http", "jina"], allowRemoteHostedProviders: true },
		});

		expect(config.fetchRouting).toEqual({
			providers: ["http", "jina"],
			allowRemoteHostedProviders: false,
		});
	});

	/*
	 * Enforced, not remembered. Someone turning a capability back on by hand should
	 * find it off again next time the host starts, because the decision lives in
	 * source and the file is only where it lands.
	 */
	test("takes a switched-on capability back off", () => {
		const config = applyWebAccessPolicy({
			youtube: { enabled: true, preferredModel: "gemini-3.6-flash" },
			allowBrowserCookies: true,
			tools: { sourceCheck: { enabled: true } },
		});

		expect(config).toMatchObject({ allowBrowserCookies: false });
		expect(config.youtube).toEqual({ enabled: false, preferredModel: "gemini-3.6-flash" });
		expect(config.tools).toMatchObject({ sourceCheck: { enabled: false } });
	});

	test("reads a section of the wrong shape as absent", () => {
		expect(applyWebAccessPolicy({ tools: ["webSearch"] })).toMatchObject({
			tools: { webSearch: { enabled: true } },
		});
	});
});

describe("writeWebAccessConfig", () => {
	test("writes the policy where the package looks for it", async () => {
		const dir = await scratch();

		expect(await writeWebAccessConfig(dir)).toBe(true);

		expect(await readConfig(dir)).toMatchObject({ workflow: "none" });
	});

	test("says nothing changed on the second start", async () => {
		const dir = await scratch();
		await writeWebAccessConfig(dir);

		expect(await writeWebAccessConfig(dir)).toBe(false);
	});

	/*
	 * The write goes through a neighbouring file and a rename. Nothing of that should
	 * still be sitting in the agent directory afterwards.
	 */
	test("leaves no half-written file behind", async () => {
		const dir = await scratch();
		await writeWebAccessConfig(dir);

		expect((await readdir(dir)).sort()).toEqual(["web-search.json"]);
	});

	test("merges into a file that is already there", async () => {
		const dir = await scratch();
		await writeFile(
			webAccessConfigPath(dir),
			JSON.stringify({ braveApiKey: "$BRAVE_API_KEY", video: { enabled: true } }),
			"utf8",
		);

		expect(await writeWebAccessConfig(dir)).toBe(true);

		expect(await readConfig(dir)).toMatchObject({
			braveApiKey: "$BRAVE_API_KEY",
			video: { enabled: false },
		});
	});

	/*
	 * Refuse rather than overwrite. The text we cannot parse is where the keys are,
	 * so replacing it would be the one mistake that cannot be undone from here.
	 */
	test("refuses a file it cannot read, instead of replacing it", async () => {
		const dir = await scratch();
		const path = webAccessConfigPath(dir);
		await writeFile(path, '{"braveApiKey": not-quoted}', "utf8");

		expect(writeWebAccessConfig(dir)).rejects.toThrow(/web-search\.json/);

		expect(await readFile(path, "utf8")).toBe('{"braveApiKey": not-quoted}');
	});
});
