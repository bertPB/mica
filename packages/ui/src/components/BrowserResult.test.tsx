import { describe, expect, test } from "bun:test";
import type { BrowserDetails } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { BrowserResult } from "./BrowserResult.tsx";

const DETAILS: BrowserDetails = {
	url: "https://example.test/dashboard",
	title: "Dashboard",
	steps: [
		{
			label: "browser_run",
			url: "https://example.test/dashboard",
			title: "Dashboard",
			durationMs: 1_000,
			thumbnail: "jpeg-one",
		},
		{
			label: "browser_screenshot",
			url: "https://example.test/dashboard",
			title: "Dashboard",
			durationMs: 500,
			thumbnail: "jpeg-two",
			error: "capture failed",
		},
		{
			label: "browser_snapshot",
			url: "https://example.test/dashboard",
			title: "Dashboard",
			durationMs: 250,
		},
	],
};

function render(details: BrowserDetails = DETAILS): string {
	return renderToStaticMarkup(<BrowserResult details={details} />);
}

describe("BrowserResult", () => {
	test("renders the page title, URL, step count, and total duration", () => {
		const html = render();

		expect(html).toContain("Dashboard");
		expect(html).toContain("https://example.test/dashboard");
		expect(html).toContain("3 steps");
		expect(html).toContain("1.8s");
	});

	test("renders one image for each captured thumbnail", () => {
		const html = render();

		expect(html.match(/<img /g)).toHaveLength(2);
		expect(html).toContain("data:image/jpeg;base64,jpeg-one");
		expect(html).toContain("data:image/jpeg;base64,jpeg-two");
	});

	test("marks a failed step", () => {
		const html = render();

		expect(html).toContain("browser-result__step--failed");
		expect(html).toContain("1 failed step");
	});
});
