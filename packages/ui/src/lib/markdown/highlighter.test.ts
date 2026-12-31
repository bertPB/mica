import { describe, expect, test } from "bun:test";
import {
	getHighlighterFor,
	loadedHighlighterFor,
	MICA_SHIKI_THEME,
	resolveLanguage,
} from "./highlighter.ts";

const options = { lang: "typescript", theme: MICA_SHIKI_THEME };

describe("loadedHighlighterFor", () => {
	test("says no for a language nothing has asked for yet", () => {
		expect(loadedHighlighterFor("rust")).toBeNull();
		expect(loadedHighlighterFor("typescript")).toBeNull();
	});

	test("hands back a highlighter that colours with no waiting", async () => {
		// The whole point of the accessor. A component can colour while it renders, so
		// the markup and the code it came from are always the same age. Waiting on a
		// promise is what left every frame of a streaming reply painting the markup
		// built for the frame before it.
		await getHighlighterFor("typescript");

		const highlighter = loadedHighlighterFor("typescript");
		expect(highlighter).not.toBeNull();

		const html = highlighter?.codeToHtml("const x = 1;", options);
		expect(html).toContain("<span");
		/*
		 * Same code, same markup, from the very first call a caller makes.
		 *
		 * Shiki tokenises differently on the first call after a grammar loads: this
		 * snippet comes back with `1;` as one number, then as `1` and `;` from the
		 * second call on. `getHighlighterFor` spends that first call itself, so a block
		 * cannot recolour itself the next time anything renders it.
		 */
		expect(highlighter?.codeToHtml("const x = 1;", options)).toBe(html);
	});
	test("still says no for a grammar that was never brought in", () => {
		expect(loadedHighlighterFor("rust")).toBeNull();
	});
});

describe("resolveLanguage", () => {
	test("resolves aliases and refuses anything unsupported", () => {
		expect(resolveLanguage("ts")).toBe("typescript");
		expect(resolveLanguage("TypeScript")).toBe("typescript");
		expect(resolveLanguage(undefined)).toBeNull();
		// A fence tag part way through being typed. The block draws plain for that frame
		// rather than guessing at a language.
		expect(resolveLanguage("t")).toBeNull();
	});
});
