import { describe, expect, test } from "bun:test";
import type { BrowserDetails } from "@mica/protocol";
import { asBrowserDetails } from "./browser-output.ts";

const DETAILS: BrowserDetails = {
	tabId: "00000000-0000-4000-8000-000000000001",
	url: "https://example.test/dashboard",
	title: "Dashboard",
	steps: [
		{
			label: "browser_run",
			url: "https://example.test/dashboard",
			title: "Dashboard",
			durationMs: 850,
			thumbnail: "jpeg-one",
		},
		{
			label: "browser_snapshot",
			url: "https://example.test/dashboard",
			title: "Dashboard",
			durationMs: 120,
		},
	],
};

describe("asBrowserDetails", () => {
	test("returns null for an unrelated tool", () => {
		expect(asBrowserDetails("bash", DETAILS, "output")).toBeNull();
	});

	test("parses a complete browser details payload", () => {
		expect(asBrowserDetails("browser_run", DETAILS, "")).toEqual(DETAILS);
	});

	test("builds a browser shape from output when details are absent", () => {
		const output = JSON.stringify({
			url: "https://example.test/from-output",
			title: "Recovered page",
		});
		const parsed = asBrowserDetails("browser_snapshot", undefined, output);

		expect(parsed?.url).toBe("https://example.test/from-output");
		expect(parsed?.title).toBe("Recovered page");
		expect(parsed?.steps).toHaveLength(1);
		expect(parsed?.steps[0]?.label).toBe("browser_snapshot");
	});

	test("rejects a malformed payload", () => {
		expect(
			asBrowserDetails(
				"browser_screenshot",
				{
					url: "https://example.test",
					title: "Example",
					steps: [{ label: "screenshot", url: "https://example.test", durationMs: "slow" }],
				},
				"https://example.test",
			),
		).toBeNull();
	});
});
