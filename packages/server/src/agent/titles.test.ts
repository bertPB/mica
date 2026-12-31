import { describe, expect, test } from "bun:test";
import {
	githubReferenceFromText,
	isLowSignalTitleInput,
	isWorthTitling,
	normalizeGeneratedTitle,
	normalizeTitle,
	preprocessTinyMessage,
	titleFromFirstMessage,
} from "./titles.ts";

describe("normalizing a title", () => {
	test("collapses newlines, so the title cannot break the /rename command", () => {
		// The title is interpolated into `/rename <title>`; a newline would end the
		// command and leave the rest as stray input.
		expect(normalizeTitle("fix the\nparser\tbug")).toBe("fix the parser bug");
	});

	test("whitespace-only text yields nothing rather than a blank name", () => {
		expect(normalizeTitle("   \n\t ")).toBe("");
	});

	test("caps absurd lengths", () => {
		expect(normalizeTitle("x".repeat(500))).toHaveLength(200);
	});
});

describe("preparing local-model input", () => {
	test("removes terminal noise, hashes and fenced code while keeping the request", () => {
		expect(
			preprocessTinyMessage(
				"\u001b[31mFix 0123456789abcdef\u001b[0m\n```ts\nconst broken = true;\n```\nWhy does it fail?",
			),
		).toBe("Fix 0123456\n \nWhy does it fail?");
	});

	test("keeps both ends of an oversized request", () => {
		const prepared = preprocessTinyMessage(`start ${"x".repeat(2_200)} end`);
		expect(prepared.length).toBeLessThanOrEqual(2_000);
		expect(prepared.startsWith("start")).toBe(true);
		expect(prepared.endsWith("end")).toBe(true);
	});
});

describe("GitHub title references", () => {
	test("extracts issue and pull-request numbers from URLs and spelled references", () => {
		expect(githubReferenceFromText("See https://github.com/acme/app/issues/42.")).toBe("#42");
		expect(githubReferenceFromText("https://www.github.com/acme/app/pull/7/files")).toBe("#7");
		expect(githubReferenceFromText("https://gitlab.com/acme/app/issues/42")).toBeNull();
		expect(githubReferenceFromText("Can you fix issue 318 today")).toBe("#318");
		expect(githubReferenceFromText("Rebase PR #55 onto main")).toBe("#55");
	});

	test("puts the reference first in fallback and model titles", () => {
		const source = "Fix upload retries. See https://github.com/acme/app/pull/42";
		expect(
			titleFromFirstMessage("Fix upload retries see https://github.com/acme/app/pull/42"),
		).toBe("#42 Fix upload retries see");
		expect(titleFromFirstMessage(source)).toBe("#42 Fix upload retries");
		expect(normalizeGeneratedTitle("<title>Fix upload retries #42</title>", source)).toBe(
			"#42 Fix upload retries",
		);
	});

	test("a pull-request review puts Review second", () => {
		const source =
			"Please review https://github.com/acme/app/pull/412, it changes the auth decorators";
		expect(normalizeGeneratedTitle("<title>Review auth decorator changes</title>", source)).toBe(
			"#412 Review auth decorator changes",
		);
		expect(normalizeGeneratedTitle("<title>Auth decorator changes</title>", source)).toBe(
			"#412 Review auth decorator changes",
		);
		expect(titleFromFirstMessage("Review PR 7")).toBe("#7 Review");
	});

	test("an issue is never labelled a review", () => {
		const source = "Review the labels on https://github.com/acme/app/issues/10379";
		expect(normalizeGeneratedTitle("<title>Clean up stale labels</title>", source)).toBe(
			"#10379 Clean up stale labels",
		);
	});
});

describe("normalizing local-model output", () => {
	test("accepts a tagged title and restores technical-term casing", () => {
		expect(
			normalizeGeneratedTitle("<title>Fix Api retries</title>", "Fix API retries on upload"),
		).toBe("Fix API retries");
	});
	test("lowers title-cased words that are not names in the message", () => {
		expect(
			normalizeGeneratedTitle(
				"<title>Clean Up Acme GitHub Issues</title>",
				"clean up the Acme GitHub issues",
			),
		).toBe("Clean up Acme GitHub issues");
	});

	test("rejects a garbled identifier the message never contained", () => {
		expect(
			normalizeGeneratedTitle(
				"<title>PDRatasourceOperationDebug</title>",
				"Debug the PdfDatasource operation failures",
			),
		).toBeNull();
	});

	test("rejects a sentinel, an assistant-sized answer, or more than seven words", () => {
		expect(normalizeGeneratedTitle("<title/>")).toBeNull();
		expect(
			normalizeGeneratedTitle(
				"This is a very long answer that ignores the title instruction completely now",
			),
		).toBeNull();
		expect(
			normalizeGeneratedTitle(
				"<title>Cleaning up the Acme application GitHub issues list</title>",
				"Clean up the Acme application GitHub issues list",
			),
		).toBeNull();
	});
});

describe("low-signal local-model input", () => {
	test("recognizes long filler messages", () => {
		expect(isLowSignalTitleInput("hello there please continue anyway")).toBe(true);
		expect(isWorthTitling("hello there please continue anyway")).toBe(false);
	});

	test("keeps paired markup eligible for the deterministic fallback", () => {
		expect(isWorthTitling("<task>Fix the upload retry path</task>")).toBe(true);
	});
});

describe("deriving a title from the opening message", () => {
	test("short messages are used as-is", () => {
		expect(titleFromFirstMessage("Add retries to the upload path")).toBe(
			"Add retries to the upload path",
		);
	});

	test("prefers the first sentence when there is one", () => {
		expect(
			titleFromFirstMessage("Fix the flaky login test. It fails about one run in five on CI."),
		).toBe("Fix the flaky login test");
	});

	test("a long message is cut on a word boundary, never mid-word", () => {
		const title = titleFromFirstMessage(
			"Refactor the session supervisor so eviction happens on a least-recently-used basis instead of creation order",
		);
		expect(title.endsWith("…")).toBe(true);
		expect(title.length).toBeLessThanOrEqual(61);
		// The give-away for a naive slice is a chopped word before the ellipsis.
		expect(title.replace("…", "").split(" ").at(-1)).not.toBe("least-recently-us");
	});

	test("a pasted code block does not become the title", () => {
		/*
		 * Otherwise a message that opens with a snippet produces a title made of
		 * backticks and syntax, which names nothing.
		 */
		const title = titleFromFirstMessage(
			"```ts\nconst x: number = 1;\n```\nWhy does this fail to compile?",
		);
		expect(title).toBe("Why does this fail to compile?");
	});

	test("inline code keeps its text but loses the backticks", () => {
		expect(titleFromFirstMessage("The `parseCursor` helper returns undefined here")).toBe(
			"The parseCursor helper returns undefined here",
		);
	});

	test("markdown heading markers are dropped", () => {
		expect(titleFromFirstMessage("## Investigate the memory growth")).toBe(
			"Investigate the memory growth",
		);
	});

	test("text with nothing left after stripping yields an empty title", () => {
		// The caller must not rename to blank.
		expect(titleFromFirstMessage("```\nonly code\n```")).toBe("");
	});
});

describe("deciding whether to title at all", () => {
	test("greetings and acknowledgements are not worth a title", () => {
		// A sidebar full of "hi" and "yes" is worse than one full of previews.
		for (const text of ["hi", "yes", "continue", "ok thanks"]) {
			expect(isWorthTitling(text)).toBe(false);
		}
	});

	test("a slash command names the command, not the work", () => {
		expect(isWorthTitling("/context please show me the usage")).toBe(false);
	});

	test("a real request is worth titling", () => {
		expect(isWorthTitling("Add retries to the upload path")).toBe(true);
	});
});
