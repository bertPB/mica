import { beforeAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { loadMath, Markdown } from "./Markdown.tsx";

describe("Markdown math", () => {
	beforeAll(loadMath);
	test("renders TeX-style inline and display delimiters", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"Inline \\(x^2\\).\n\n\\[\nx^2 + y^2 = z^2\n\\]"} />,
		);

		expect(html).toContain('Inline <span class="katex">');
		expect(html).toContain('class="katex-display"');
	});

	test("keeps dollar-delimited math working", () => {
		const html = renderToStaticMarkup(
			<Markdown text={"Inline $x^2$.\n\n$$\nx^2 + y^2 = z^2\n$$"} />,
		);

		expect(html).toContain('Inline <span class="katex">');
		expect(html).toContain('class="katex-display"');
	});

	test("renders a math fence, however it is fenced or nested", () => {
		for (const text of [
			"```math\nx^2\n```",
			"````math\nx^2\n````",
			"> ```math\n> x^2\n> ```",
			"- ~~~math\n  x^2\n  ~~~",
		]) {
			expect(renderToStaticMarkup(<Markdown text={text} />)).toContain('class="katex-display"');
		}
	});

	test("renders math with the class names of the stylesheet the app loads", async () => {
		const html = renderToStaticMarkup(<Markdown text="$x^2$" />);
		const sizing = /class="([\w-]*sizing) reset-size6 size3/.exec(html)?.[1];
		const css = await Bun.file(Bun.resolveSync("katex/dist/katex.min.css", import.meta.dir)).text();

		expect(sizing).toBeDefined();
		expect(css).toContain(`.${sizing}.reset-size6.size3`);
	});

	test("does not render math inside a fenced code block", () => {
		const html = renderToStaticMarkup(<Markdown text={"```\n\\[x^2\\]\n```"} />);

		expect(html).toContain("\\[x^2\\]");
		expect(html).not.toContain("katex");
	});
});

test("only a web link gets an address in the page", () => {
	for (const href of [
		"/home/me/repo/a.yml#L68-L72",
		"</home/me/my notes.md>",
		"src/a.ts:12",
		"a.ts:12",
		"threads/1f0c",
		"#/s/abc",
		"file:///home/me/a.md",
		"javascript:alert(1)",
		"data:text/html,x",
	]) {
		const html = renderToStaticMarkup(<Markdown githubLinks text={`[Open](${href})`} />);
		expect(html).toContain('role="link"');
		expect(html).not.toContain("href");
	}
	expect(renderToStaticMarkup(<Markdown text="[Site](https://example.com/a)" />)).toContain(
		'<a href="https://example.com/a" target="_blank"',
	);
	expect(renderToStaticMarkup(<Markdown text="/home/me/a.md and `src/a.ts:12`" />)).not.toContain(
		'role="link"',
	);
});

test("a footnote and the way back keep the ids their links look for", () => {
	const html = renderToStaticMarkup(<Markdown text={"Text[^1]\n\n[^1]: Note"} />);
	expect(html).toContain('<li id="user-content-fn-1"');
	expect(html).toContain('<span id="user-content-fnref-1" role="link"');
});

test("rendered artifact paths become buttons without changing other links", () => {
	const window = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { location: { origin: "https://tauri.local" } },
	});
	try {
		for (const href of [
			"file:///tmp/artifacts/mockup/v2/1.html",
			"/tmp/artifacts/mockup/v2/1.html",
			"artifacts/mockup/v2/1.html",
			"https://tauri.local/artifacts/mockup/v2/1.html",
		]) {
			expect(renderToStaticMarkup(<Markdown text={`[Preview](${href})`} />)).toContain("<button");
		}
		for (const href of [
			"https://example.com/page.html",
			"https://example.com/artifacts/mockup/v2/1.html",
			"//example.com/artifacts/mockup/v2/1.html",
		]) {
			expect(renderToStaticMarkup(<Markdown text={`[Other](${href})`} />)).toContain(
				`href="${href}"`,
			);
		}
	} finally {
		if (window) Object.defineProperty(globalThis, "window", window);
		else Reflect.deleteProperty(globalThis, "window");
	}
});
