import { describe, expect, test } from "bun:test";
import { ARTIFACT_CSP, buildArtifactDocument, compileReact } from "./render.ts";

describe("artifact rendering", () => {
	for (const type of ["html", "react", "markdown", "svg", "mermaid"] as const)
		test(type, async () => {
			const source =
				type === "react"
					? 'export default () => <h1>{"</script>"}</h1>'
					: "</script><script>unsafe()</script>";
			const document = await buildArtifactDocument(type, source, "Title");
			expect(document).toStartWith(
				'<!doctype html><html><head><meta http-equiv="Content-Security-Policy"',
			);
			expect(document).toContain("Artifact error:");
			if (type !== "html") expect(document).not.toContain("<script>unsafe()");
		});
	test("CSP precedes unusual document tokens", async () => {
		for (const source of [
			"<!--<head>--><script>x()</script>",
			'<HTML><HEAD data-x=">">',
			"<script>x()</script><head>",
			"<!doctype html><html><head><title>x</title></head></html>",
		])
			expect(
				(await buildArtifactDocument("html", source, "x")).indexOf("Content-Security-Policy"),
			).toBeLessThan((await buildArtifactDocument("html", source, "x")).indexOf(source));
		expect(ARTIFACT_CSP).not.toContain("unsafe-eval");
		expect(ARTIFACT_CSP).toContain("connect-src https://esm.sh");
	});
	test("React preserves default component module bindings at runtime", async () => {
		for (const source of [
			"export default function App(){return <div/>} App.displayName='App';",
			"export default class App {render(){return <div/>}} App.displayName='App';",
			"function App(){return <div/>} App.displayName='App'; export {App as default};",
			"export default () => <><h1>Hello</h1></>;",
		]) {
			const compiled = await compileReact(source);
			expect(compiled.ok).toBe(true);
			if (!compiled.ok) throw new Error(compiled.error);
			let mounted: { type: { displayName?: string } } | undefined;
			const react = { createElement: (type: unknown) => ({ type }), Fragment: "fragment" };
			const execute = new Function(
				"React",
				"ArtifactReact",
				"createRoot",
				"document",
				compiled.code.replace(/^import .*;$/gm, ""),
			);
			execute(
				react,
				react,
				() => ({
					render: (value: typeof mounted) => {
						mounted = value;
					},
				}),
				{ getElementById: () => ({}) },
			);
			expect(mounted).toBeDefined();
			if (source.includes("displayName")) expect(mounted?.type.displayName).toBe("App");
		}
	});
	test("React rejects invalid syntax and local imports", async () => {
		for (const source of [
			"export default () => <",
			'import x from "./x"; export default x',
			'import x from "/x"; export default x',
			'export default () => import("./x")',
			'export default () => import /* comment */ ("react")',
			"export default (name) => import /* comment */ (name)",
		])
			expect((await compileReact(source)).ok).toBe(false);
		expect(
			(await compileReact('import {useState} from "react"; export default () => <div/>')).ok,
		).toBe(true);
	});
});
