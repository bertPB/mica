import { describe, expect, test } from "bun:test";
import { asWebDetails, summarizeWeb } from "./web-output.ts";

const SEARCH_DETAILS = {
	queries: ["what is bun"],
	queryCount: 1,
	successfulQueries: 1,
	totalResults: 2,
	searchId: "abc123",
	queryDetails: [
		{
			query: "what is bun",
			provider: "exa",
			sources: [
				{ title: "Bun — a fast runtime", url: "https://bun.com/" },
				{ title: "N/A", url: "https://www.bun.com/docs/runtime" },
			],
		},
	],
};

const SEARCH_OUTPUT = [
	"Bun is a fast JavaScript runtime.",
	"",
	"---",
	"",
	"**Sources:**",
	"1. Bun — a fast runtime",
	"   https://bun.com/",
	"",
	"2. N/A",
	"   https://www.bun.com/docs/runtime",
	"",
	'---\nResults stored as responseId "abc123". Use get_search_content(...) to retrieve them.',
].join("\n");

describe("asWebDetails for a search", () => {
	test("keeps the provider that answered", () => {
		const web = asWebDetails("web_search", SEARCH_DETAILS, SEARCH_OUTPUT);

		expect(web?.kind).toBe("search");
		expect(web?.kind === "search" ? web.providers : []).toEqual(["exa"]);
	});

	test("counts the pages it cited", () => {
		const web = asWebDetails("web_search", SEARCH_DETAILS, SEARCH_OUTPUT);

		expect(web?.kind === "search" ? web.sourceCount : 0).toBe(2);
	});

	/*
	 * The provider writes "N/A" where it has no title. Printed as-is it reads as a
	 * heading someone meant, so the address is shown instead.
	 */
	test("shows the address when a page has no usable title", () => {
		const web = asWebDetails("web_search", SEARCH_DETAILS, SEARCH_OUTPUT);
		const sources = web?.kind === "search" ? (web.queries[0]?.sources ?? []) : [];

		expect(sources[1]?.title).toBe("https://www.bun.com/docs/runtime");
		expect(sources[1]?.host).toBe("bun.com");
	});

	/*
	 * The answer and the source list arrive as one blob. Rendering both the blob and
	 * the links would put every address on screen twice.
	 */
	test("keeps the answer and drops the list it came with", () => {
		const web = asWebDetails("web_search", SEARCH_DETAILS, SEARCH_OUTPUT);
		const answer = web?.kind === "search" ? web.answer : null;

		expect(answer).toBe("Bun is a fast JavaScript runtime.");
	});

	test("drops the stored-result footer the model quotes back", () => {
		const web = asWebDetails("web_search", SEARCH_DETAILS, SEARCH_OUTPUT);
		const answer = web?.kind === "search" ? (web.answer ?? "") : "";

		expect(answer).not.toContain("responseId");
	});

	test("keeps each answer when several queries ran", () => {
		const details = {
			...SEARCH_DETAILS,
			queryDetails: [
				{ query: "first", provider: "exa", sources: [{ title: "A", url: "https://a.test/" }] },
				{ query: "second", provider: "brave", sources: [{ title: "B", url: "https://b.test/" }] },
			],
		};
		const output = [
			'## Query: "first"',
			"",
			"Answer one.",
			"",
			"---",
			"",
			"**Sources:**",
			"1. A",
			"   https://a.test/",
			"",
			'## Query: "second"',
			"",
			"Answer two.",
			"",
			"---",
			"",
			"**Sources:**",
			"1. B",
			"   https://b.test/",
		].join("\n");

		const web = asWebDetails("web_search", details, output);
		const answer = web?.kind === "search" ? (web.answer ?? "") : "";

		expect(answer).toContain("Answer one.");
		expect(answer).toContain("Answer two.");
		expect(answer).not.toContain("https://a.test/");
		expect(web?.kind === "search" ? web.providers : []).toEqual(["exa", "brave"]);
	});

	/*
	 * `queryDetails` is ours, added by patch. An install where the patch did not land
	 * has to fall back to the text rather than render an empty frame.
	 */

	/*
	 * These addresses are a search provider's strings landing in an `href`. A `data:`
	 * or `javascript:` link runs in this origin when followed, so only the two schemes
	 * that navigate away are allowed through.
	 */
	test("refuses a source that is not plain web traffic", () => {
		const web = asWebDetails(
			"web_search",
			{
				...SEARCH_DETAILS,
				queryDetails: [
					{
						query: "q",
						provider: "exa",
						sources: [
							{ title: "Real", url: "https://good.test/" },
							{ title: "Payload", url: "data:text/html,<script>alert(1)</script>" },
							{ title: "Script", url: "javascript:alert(1)" },
							{ title: "Relative", url: "not-a-url" },
						],
					},
				],
			},
			SEARCH_OUTPUT,
		);

		expect(web?.kind === "search" ? web.queries[0]?.sources.map((s) => s.url) : []).toEqual([
			"https://good.test/",
		]);
	});

	/*
	 * The list is stripped because the tool appended it. An answer that happens to
	 * discuss a separator and a heading is prose, and prose is kept.
	 */
	test("keeps an answer that only looks like a source block", () => {
		/*
		 * The formatter always writes a blank line either side of its separator. Prose
		 * that runs a rule straight on from a sentence is the author's, not the tool's,
		 * and deleting from there would swallow the rest of the answer.
		 */
		const prose = [
			"Some prose about citing work.",
			"---",
			"**Sources:**",
			"are how a paper credits its references.",
		].join("\n");

		const web = asWebDetails("web_search", SEARCH_DETAILS, prose);

		expect(web?.kind === "search" ? web.answer : null).toBe(prose);
	});

	test("gives up when the patched field is missing", () => {
		const { queryDetails: _omitted, ...unpatched } = SEARCH_DETAILS;

		expect(asWebDetails("web_search", unpatched, SEARCH_OUTPUT)).toBeNull();
	});

	test("gives up on a tool it does not know", () => {
		expect(asWebDetails("bash", SEARCH_DETAILS, SEARCH_OUTPUT)).toBeNull();
	});
});

describe("asWebDetails for a fetch", () => {
	test("names the page it read", () => {
		const web = asWebDetails("fetch_content", {
			urls: ["https://pi.dev/docs/latest/quickstart"],
			urlCount: 1,
			successful: 1,
			totalChars: 4_958,
			title: "Pi Coding Agent",
		});

		expect(web?.kind).toBe("fetch");
		expect(web?.kind === "fetch" ? web.sources : []).toEqual([
			{
				title: "Pi Coding Agent",
				url: "https://pi.dev/docs/latest/quickstart",
				host: "pi.dev",
			},
		]);
	});

	/*
	 * A fetch that read nothing keeps its text. Showing only the address it was given
	 * would hide the refusal and make a failed row look like it worked.
	 */
	test("gives up on a fetch that read nothing, so its error still shows", () => {
		expect(
			asWebDetails("fetch_content", {
				urls: ["https://blocked.test/page"],
				urlCount: 1,
				successful: 0,
				error: "403",
			}),
		).toBeNull();
	});

	test("does not give one title to several pages", () => {
		const web = asWebDetails("fetch_content", {
			urls: ["https://a.test/one", "https://b.test/two"],
			urlCount: 2,
			successful: 2,
			title: "One of them",
		});
		const sources = web?.kind === "fetch" ? web.sources : [];

		expect(sources.map((source) => source.title)).toEqual([
			"https://a.test/one",
			"https://b.test/two",
		]);
	});
});

describe("summarizeWeb", () => {
	test("counts the sources of a search", () => {
		const web = asWebDetails("web_search", SEARCH_DETAILS, SEARCH_OUTPUT);

		expect(web ? summarizeWeb(web) : "").toBe("2 sources");
	});

	test("counts one source as one", () => {
		const web = asWebDetails(
			"web_search",
			{
				...SEARCH_DETAILS,
				queryDetails: [
					{ query: "q", provider: "brave", sources: [{ title: "A", url: "https://a.test/" }] },
				],
			},
			SEARCH_OUTPUT,
		);

		expect(web ? summarizeWeb(web) : "").toBe("1 source");
	});

	test("says the host for a fetch of one page", () => {
		const web = asWebDetails("fetch_content", {
			urls: ["https://pi.dev/docs"],
			urlCount: 1,
			successful: 1,
		});

		expect(web ? summarizeWeb(web) : "").toBe("pi.dev");
	});
});
