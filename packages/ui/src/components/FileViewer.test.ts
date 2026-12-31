import { describe, expect, test } from "bun:test";
import { describeReferences, inlineReferences, relativeReferences } from "./FileViewer.tsx";

/*
 * The preview is a `srcdoc` frame, which has no address of its own. A relative path
 * therefore resolves against nothing and the browser drops it. These decide what the
 * panel warns about, so a wrong answer here either cries wolf on a working page or
 * stays quiet while an artifact renders unstyled.
 */
describe("finding what the preview cannot load", () => {
	test("a sibling stylesheet is named", () => {
		expect(relativeReferences('<link rel="stylesheet" href="style.css">')).toEqual(["style.css"]);
	});

	test("a script beside the file is named", () => {
		expect(relativeReferences('<script src="./app.js"></script>')).toEqual(["./app.js"]);
	});

	test("a path from the site root is named too, because there is no site", () => {
		expect(relativeReferences('<img src="/assets/logo.png">')).toEqual(["/assets/logo.png"]);
	});

	test("an absolute URL loads, so it is not named", () => {
		expect(relativeReferences('<script src="https://cdn.example.com/x.js"></script>')).toEqual([]);
	});

	test("a protocol-relative URL loads too", () => {
		expect(relativeReferences('<img src="//cdn.example.com/a.png">')).toEqual([]);
	});

	test("a data URL carries its own content", () => {
		expect(relativeReferences('<img src="data:image/gif;base64,R0lGOD">')).toEqual([]);
	});

	test("an in-page anchor goes nowhere off the page", () => {
		expect(relativeReferences('<a href="#section">Jump</a>')).toEqual([]);
	});

	test("a mailto link is not a missing file", () => {
		expect(relativeReferences('<a href="mailto:someone@example.com">Mail</a>')).toEqual([]);
	});

	test("the same reference twice is reported once", () => {
		const html = '<img src="a.png"><img src="a.png">';
		expect(relativeReferences(html)).toEqual(["a.png"]);
	});

	test("single quotes and loose spacing are still matched", () => {
		expect(relativeReferences("<link href = 'theme.css'>")).toEqual(["theme.css"]);
	});

	test("an empty value is not a reference", () => {
		// impeccable-disable-next-line broken-image -- fixture: the empty src is what is asserted
		expect(relativeReferences('<img src="">')).toEqual([]);
	});

	test("a self-contained page warns about nothing", () => {
		const html = "<html><head><style>body{color:red}</style></head><body>hi</body></html>";
		expect(relativeReferences(html)).toEqual([]);
	});
});

describe("describing what the preview cannot load", () => {
	test("a short list is named in full", () => {
		expect(describeReferences(["a.css", "b.js"])).toBe("a.css, b.js");
	});

	test("exactly three are all named, since counting one is not shorter", () => {
		expect(describeReferences(["a", "b", "c"])).toBe("a, b, c");
	});

	test("a long list names three and counts the rest, so it stays one line", () => {
		expect(describeReferences(["a", "b", "c", "d", "e"])).toBe("a, b, c and 2 more");
	});
});

describe("inlining what the preview cannot load", () => {
	const files: Record<string, string> = {
		"/repo/docs/style.css": "body{color:red}",
		"/repo/apps/web/index.css": "h1{}",
	};
	const read = async (path: string) => {
		const content = files[path];
		if (content === undefined) throw new Error("missing");
		return { kind: "text" as const, path, content, size: content.length, modifiedAt: 0 };
	};

	test("resolves beside the page, then from the root, and reports the rest", async () => {
		const html =
			'<link href="./style.css"><link href="apps/web/index.css?v=1"><script src="../gone.js"></script>';
		const result = await inlineReferences(html, "/repo/docs/page.html", "/repo", read);
		expect(result.html).toContain(
			`href="data:text/css;charset=utf-8,${encodeURIComponent("body{color:red}")}"`,
		);
		expect(result.html).toContain(
			`href="data:text/css;charset=utf-8,${encodeURIComponent("h1{}")}"`,
		);
		expect(result.missing).toEqual(["../gone.js"]);
	});

	test("a page gets no file from outside its folders, and no hidden one", async () => {
		const disk: Record<string, { path: string; content: string }> = {
			"/home/me/keys.json": { path: "/home/me/keys.json", content: "secret" },
			"/repo/docs/linked.json": { path: "/home/me/keys.json", content: "secret" },
			"/repo/.env": { path: "/repo/.env", content: "secret" },
			"/repo/.git/config": { path: "/repo/.git/config", content: "secret" },
			"/repo/docs/up.css": {
				path: "/repo/docs/up.css",
				content: "a{background:url(../../home/me/keys.json)}",
			},
		};
		const readAny = async (path: string) => {
			const file = disk[path];
			if (!file) throw new Error("missing");
			return { kind: "text" as const, ...file, size: 6, modifiedAt: 0 };
		};
		const references = ["../../home/me/keys.json", "linked.json", "/.env", "../.git/config"];
		const html = [...references, "up.css"].map((href) => `<link href="${href}">`).join("");
		const result = await inlineReferences(html, "/repo/docs/page.html", "/repo", readAny);
		expect(result.missing.sort()).toEqual(references.sort());
		expect(result.html).not.toContain("secret");
	});

	test("a page in a hidden folder still gets what is beside it", async () => {
		const readAny = async (path: string) => ({
			kind: "text" as const,
			path,
			content: "ok",
			size: 2,
			modifiedAt: 0,
		});
		const page = "/repo/.output/page.html";
		const result = await inlineReferences('<script src="app.js">', page, "/repo", readAny);
		expect(result.missing).toEqual([]);
	});
});

test("a stylesheet's @import and url() are inlined against its own directory", async () => {
	const files: Record<string, string> = {
		"/r/css/index.css": '@import url("./tokens.css") layer(t);\n@import "sub/base.css";',
		"/r/css/tokens.css": ":root{--a:1}",
		"/r/css/sub/base.css": "body{background:url(../bg.svg)}",
		"/r/css/bg.svg": "<svg/>",
	};
	const read = async (path: string) => {
		const content = files[path];
		if (content === undefined) throw new Error("missing");
		return { kind: "text" as const, path, content, size: content.length, modifiedAt: 0 };
	};
	const result = await inlineReferences('<link href="css/index.css">', "/r/page.html", "/r", read);
	const css = decodeURIComponent(result.html.split("charset=utf-8,")[1] ?? "");
	expect(css).toContain(encodeURIComponent(":root{--a:1}"));
	expect(css).toContain("layer(t)");
	expect(css).toContain(encodeURIComponent(encodeURIComponent("<svg/>")));
	expect(result.missing).toEqual([]);
});
