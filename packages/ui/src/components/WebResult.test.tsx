import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { WebDetails } from "../lib/web-output.ts";
import { WebResult } from "./WebResult.tsx";

function source(index: number) {
	return {
		title: `Page ${index}`,
		url: `https://example${index}.test/`,
		host: `example${index}.test`,
	};
}

function search(overrides: Partial<Extract<WebDetails, { kind: "search" }>> = {}): WebDetails {
	return {
		kind: "search",
		queries: [{ query: "what is bun", provider: "exa", sources: [source(1), source(2)] }],
		providers: ["exa"],
		sourceCount: 2,
		answer: "Bun is a fast runtime.",
		...overrides,
	};
}

function render(details: WebDetails): string {
	return renderToStaticMarkup(<WebResult details={details} />);
}

describe("WebResult", () => {
	/*
	 * The whole point. Before this the sources were text inside one preformatted
	 * block, so nothing on the page could be followed.
	 */
	test("makes every source a real link", () => {
		const html = render(search());

		expect(html).toContain('href="https://example1.test/"');
		expect(html).toContain('href="https://example2.test/"');
		expect(html.match(/<a /g)).toHaveLength(2);
	});

	test("opens a source away from the app, and does not introduce it", () => {
		const html = render(search());

		expect(html).toContain('target="_blank"');
		expect(html).toContain('rel="noreferrer"');
	});

	test("shows the answer above the sources", () => {
		const html = render(search());

		expect(html).toContain("Bun is a fast runtime.");
		expect(html.indexOf("Bun is a fast runtime.")).toBeLessThan(html.indexOf("example1.test"));
	});

	test("renders nothing extra when a search wrote no answer", () => {
		const html = render(search({ answer: null }));

		expect(html).not.toContain("web-result__answer");
		expect(html).toContain('href="https://example1.test/"');
	});

	/*
	 * A twenty-source search would otherwise push the reply it belongs to off screen.
	 */
	test("holds back everything past the eighth source", () => {
		const sources = Array.from({ length: 11 }, (_, index) => source(index + 1));
		const html = render(
			search({
				queries: [{ query: "q", provider: "exa", sources }],
				sourceCount: sources.length,
			}),
		);

		expect(html.match(/<a /g)).toHaveLength(8);
		expect(html).toContain("3 more sources");
	});

	test("says nothing about more when everything is shown", () => {
		expect(render(search())).not.toContain("more source");
	});

	/*
	 * One query is already named on the row above. Repeating it wastes the line that
	 * should carry the provider for a batch.
	 */
	test("names the query only when several ran", () => {
		expect(render(search())).not.toContain("web-result__query-head");

		const html = render(
			search({
				queries: [
					{ query: "first", provider: "exa", sources: [source(1)] },
					{ query: "second", provider: "brave", sources: [source(2)] },
				],
				providers: ["exa", "brave"],
			}),
		);

		expect(html).toContain("first");
		expect(html).toContain("second");
		expect(html).toContain("brave");
	});

	test("says so when a query found nothing", () => {
		const html = render(
			search({ queries: [{ query: "q", provider: "exa", sources: [] }], sourceCount: 0 }),
		);

		expect(html).toContain("No sources");
	});

	test("shows a fetched page as one link", () => {
		const html = render({
			kind: "fetch",
			sources: [{ title: "Pi Coding Agent", url: "https://pi.dev/docs", host: "pi.dev" }],
			title: "Pi Coding Agent",
			totalChars: 4_958,
		});

		expect(html).toContain('href="https://pi.dev/docs"');
		expect(html).toContain("Pi Coding Agent");
		expect(html).toContain("pi.dev");
	});
});
