import { extname } from "node:path";
import type { ArtifactType } from "@mica/protocol";

import { resolveReadable } from "../files/roots.ts";
export const CDN = {
	hosts: [
		"https://esm.sh",
		"https://cdn.jsdelivr.net",
		"https://unpkg.com",
		"https://cdnjs.cloudflare.com",
		"https://cdn.tailwindcss.com",
		"https://fonts.googleapis.com",
		"https://fonts.gstatic.com",
	],
	react: "https://esm.sh/react@19.1.1",
	reactDom: "https://esm.sh/react-dom@19.1.1/client?external=react",
	markdown: "https://cdn.jsdelivr.net/npm/marked@16.2.1/lib/marked.esm.js",
	mermaid: "https://cdn.jsdelivr.net/npm/mermaid@11.10.1/dist/mermaid.esm.min.mjs",
	tailwind: "https://cdn.tailwindcss.com/3.4.17",
} as const;
const hosts = CDN.hosts.join(" ");
export const ARTIFACT_CSP = `default-src 'none'; script-src 'unsafe-inline' ${hosts}; style-src 'unsafe-inline' ${hosts}; img-src data: blob: ${hosts}; font-src data: https://fonts.googleapis.com https://fonts.gstatic.com; connect-src ${hosts}; form-action 'none'; frame-src 'none'; base-uri 'none'; object-src 'none'`;
const escapeHtml = (value: string) =>
	value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
const json = (value: unknown) =>
	JSON.stringify(value)
		.replaceAll("<", "\\u003c")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
/*
 * The UI's reply prose (packages/ui/src/styles/prose.css), as literal values: the
 * document is sandboxed and shared publicly, so it cannot read the app's tokens.
 */
const markdownStyle = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geologica:wght@400..700&family=JetBrains+Mono:wght@400;500&display=swap"><style>
body{margin:0;background:#fffdfa;color:#2a2421;font:400 15px/1.6 Geologica,"Segoe UI",system-ui,sans-serif;overflow-wrap:anywhere}
#content{max-width:880px;margin:0 auto;padding:32px 26px 48px}
#content>:first-child{margin-top:0}
h1,h2,h3,h4{margin:26px 0 14px;font-weight:600;line-height:1.3;text-wrap:balance}
h1{font-size:26px}h2{font-size:20px}h3{font-size:17px;line-height:1.35}
h4{margin:22px 0 8px;color:#5d5147;font-size:12px;font-weight:500;line-height:1.2}
p{margin:0 0 15px}strong{font-weight:600}
ul,ol{margin:0 0 15px;padding-left:24px}li{margin:7px 0}li li,li ul,li ol{margin-block:4px}
li::marker{color:#665a50;font-variant-numeric:tabular-nums}
a{color:inherit;text-decoration-thickness:1px;text-underline-offset:2px}
blockquote{margin:0 0 14px;border-left:2px solid #cbbeac;padding:2px 0 2px 18px;color:#5d5147;font-style:italic}
hr{margin:22px 0;border:0;border-top:1px solid #cbbeac}
code{border-radius:5px;background:#ede4d8;font:0.85em "JetBrains Mono",ui-monospace,Menlo,monospace;padding:1px 5px}
pre{margin:0 0 14px;overflow-x:auto;border-radius:10px;background:#ede4d8;padding:13px 15px;font-size:12.5px;line-height:1.75}
pre code{background:none;padding:0;font-size:inherit}
table{display:block;max-width:100%;width:max-content;margin:0 0 14px;overflow-x:auto;border:1px solid #cbbeac;border-radius:7px;border-collapse:separate;border-spacing:0;font-size:13.5px}
th,td{border-bottom:1px solid #e1d6c7;padding:8px 13px;text-align:left;vertical-align:top}
th{border-bottom:2px solid #cbbeac;color:#5d5147;font-size:12px;font-weight:500;line-height:1.2;white-space:nowrap}
td{min-width:10ch;max-width:48ch}td code{white-space:nowrap}
tr:last-child td{border-bottom:0}
img{max-width:100%}
</style>`;
const runtime = `<script>function artifactError(e){const p=document.createElement('pre');p.textContent='Artifact error: '+e;document.body.append(p)}addEventListener('error',e=>artifactError(e.message));addEventListener('unhandledrejection',e=>artifactError(e.reason));</script>`;
const IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".svg": "image/svg+xml",
};
const LOCAL_IMAGE = /file:\/\/(\/[^\s"'`()<>]+)/g;
/*
 * Every view sends a version's documents in one socket message, and the socket closes
 * at 64 MiB of backlog. 24 MiB of images is about 32 MiB once base64-encoded.
 */
export const MAX_INLINED_IMAGE_BYTES = 24 * 1024 * 1024;
/**
 * Swap `file:///absolute/path.png` references for data URLs. The agent cannot write
 * image bytes into a tool call at any useful size, so it names the file and the built
 * document carries the picture, which also keeps shared copies self-contained.
 */
export async function inlineLocalImages(
	source: string,
	budget: { remaining: number },
): Promise<string> {
	const paths = [...new Set(Array.from(source.matchAll(LOCAL_IMAGE), (match) => match[1] ?? ""))];
	const urls = new Map<string, string>();
	for (const encoded of paths) {
		const reference = `file://${encoded}`;
		let path: string;
		try {
			path = decodeURI(encoded);
		} catch {
			throw new Error(`Image ${reference} is not a valid file URL`);
		}
		const type = IMAGE_TYPES[extname(path).toLowerCase()];
		if (!type)
			throw new Error(`Image ${reference} must be one of ${Object.keys(IMAGE_TYPES).join(", ")}`);
		let file: ReturnType<typeof Bun.file>;
		try {
			file = Bun.file(await resolveReadable(path));
		} catch {
			throw new Error(`Image ${reference} was not found`);
		}
		if (file.size > budget.remaining)
			throw new Error(
				`Images in one version may total ${MAX_INLINED_IMAGE_BYTES / (1024 * 1024)} MiB; ${reference} does not fit`,
			);
		budget.remaining -= file.size;
		urls.set(
			reference,
			`data:${type};base64,${Buffer.from(await file.arrayBuffer()).toString("base64")}`,
		);
	}
	return urls.size === 0
		? source
		: source.replace(LOCAL_IMAGE, (match) => urls.get(match) ?? match);
}
export async function compileReact(
	source: string,
): Promise<{ ok: true; code: string } | { ok: false; error: string }> {
	try {
		const transpiler = new Bun.Transpiler({
			loader: "tsx",
			target: "browser",
			tsconfig: {
				compilerOptions: {
					jsx: "react",
					jsxFactory: "ArtifactReact.createElement",
					jsxFragmentFactory: "ArtifactReact.Fragment",
				},
			},
		});
		const scan = transpiler.scan(source);
		for (const item of scan.imports) {
			if (!/^(react(?:\/jsx-runtime)?|react-dom(?:\/client)?|lucide-react)$/.test(item.path))
				throw new Error(
					`Unsupported import ${item.path}. Use react, react-dom/client or lucide-react; local and relative imports are not supported.`,
				);
		}
		const code = transpiler.transformSync(source);
		if (scan.imports.some((item) => item.kind === "dynamic-import") || /\bimport\s*\(/.test(code))
			throw new Error("Dynamic imports are not supported. Use pinned static bare imports.");
		if (!scan.exports.includes("default"))
			throw new Error("React artifacts need a default component export.");
		const result = await Bun.build({
			entrypoints: ["artifact:entry"],
			target: "browser",
			format: "esm",
			external: ["react", "react/jsx-runtime", "react-dom", "react-dom/client", "lucide-react"],
			plugins: [
				{
					name: "artifact",
					setup(build) {
						build.onResolve({ filter: /^artifact:/ }, ({ path }) => ({
							path,
							namespace: "artifact",
						}));
						build.onLoad({ filter: /.*/, namespace: "artifact" }, ({ path }) => ({
							contents:
								path === "artifact:entry"
									? "import * as React from 'react'; import {createRoot} from 'react-dom/client'; import Component from 'artifact:source'; createRoot(document.getElementById('root')).render(React.createElement(Component));"
									: `import * as ArtifactReact from 'react';\n${code}`,
							loader: "js",
						}));
					},
				},
			],
		});
		if (!result.success) throw new Error(result.logs.map(String).join("\n"));
		if (result.outputs.length !== 1 || !result.outputs[0])
			throw new Error("React artifact must compile to one module.");
		return { ok: true, code: await result.outputs[0].text() };
	} catch (error) {
		return { ok: false, error: String(error) };
	}
}
export async function buildArtifactDocument(
	type: ArtifactType,
	source: string,
	title: string,
): Promise<string> {
	const head = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(ARTIFACT_CSP)}"><meta charset="utf-8"><title>${escapeHtml(title)}</title>`;
	let body: string;
	if (type === "html") {
		// A fresh head precedes all supplied tokens, including malformed heads and comments.
		return `<!doctype html><html><head>${head}${runtime}</head><body>${source}</body></html>`;
	}
	if (type === "react") {
		const compiled = await compileReact(source);
		if (!compiled.ok) throw new Error(compiled.error);
		const imports = {
			react: CDN.react,
			"react/jsx-runtime": `${CDN.react}/jsx-runtime`,
			"react-dom": "https://esm.sh/react-dom@19.1.1?external=react",
			"react-dom/client": CDN.reactDom,
			"lucide-react": "https://esm.sh/lucide-react@0.468.0?external=react",
		};
		const code = compiled.code.replace(/<\/script/gi, "<\\/script");
		body = `<div id="root"></div><script type="importmap">${json({ imports })}</script><script src="${CDN.tailwind}"></script><script type="module">${code}</script>`;
	} else if (type === "markdown")
		body = `${markdownStyle}<main id="content"></main><script type="module">import {marked} from '${CDN.markdown}';document.getElementById('content').innerHTML=marked.parse(${json(source)});</script>`;
	else if (type === "mermaid")
		body = `<main id="content"></main><script type="module">import mermaid from '${CDN.mermaid}';mermaid.initialize({startOnLoad:false,securityLevel:'strict'});const {svg}=await mermaid.render('diagram',${json(source)});document.getElementById('content').innerHTML=svg;</script>`;
	else
		body = `<main id="content" style="display:grid;place-items:center;min-height:100vh"></main><script>document.getElementById('content').innerHTML=${json(source)};</script>`;
	return `<!doctype html><html><head>${head}${runtime}</head><body>${body}</body></html>`;
}
