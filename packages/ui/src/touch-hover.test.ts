import { afterAll, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { preprocessCSS, resolveConfig } from "vite";

const esbuild = createRequire(import.meta.resolve("vite"))("esbuild") as { stop(): void };
const root = fileURLToPath(new URL("..", import.meta.url));

afterAll(() => esbuild.stop());

async function compile(css: string): Promise<string> {
	const config = await resolveConfig({ root, logLevel: "silent" }, "build");
	const { code } = await preprocessCSS(css, `${root}/src/touch-hover.css`, config);
	return code.replace(/\s*([{};,])\s*/g, "$1").trim();
}

test("hover applies only to a pointer that hovers, and shows on press on a touch screen", async () => {
	expect(await compile(".a:hover:not(:disabled), .a:focus-visible { color: red; }")).toBe(
		".a:focus-visible{color: red;}@media (hover: hover){.a:hover:not(:disabled){color: red;}}@media (hover: none){.a:active:not(:disabled){color: red;}}",
	);
});

test("a hover rule inside another media query keeps that query", async () => {
	expect(await compile("@media (max-width: 760px) { .row:hover .menu { opacity: 1; } }")).toBe(
		"@media (max-width: 760px){@media (hover: hover){.row:hover .menu{opacity: 1;}}@media (hover: none){.row:active .menu{opacity: 1;}}}",
	);
});
