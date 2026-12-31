// biome-ignore-all lint/suspicious/noArrayIndexKey: Line numbers mirror source order and have no component state.
import type { FileContent } from "@mica/protocol";
import { useEffect, useRef, useState } from "react";
import { joinPath, type LineRange } from "../lib/file-links.ts";
import { useStore } from "../store.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { LinkFolder, Markdown } from "./Markdown.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { SegmentedControl } from "./ui/SegmentedControl.tsx";

const LANGUAGES: Record<string, string> = {
	ts: "typescript",
	tsx: "tsx",
	js: "javascript",
	jsx: "jsx",
	json: "json",
	css: "css",
	html: "html",
	md: "markdown",
	py: "python",
	rs: "rust",
	go: "go",
	java: "java",
	sh: "bash",
	bash: "bash",
	yml: "yaml",
	yaml: "yaml",
	toml: "toml",
	sql: "sql",
	diff: "diff",
};

const DESCRIPTIONS: Record<string, string> = {
	tfplan: "A terraform plan, which is a zip archive",
	zip: "A zip archive",
	tar: "A tar archive",
	gz: "A gzip archive",
	pdf: "A PDF",
	sqlite: "A SQLite database",
	db: "A database file",
	wasm: "A WebAssembly module",
	so: "A shared library",
	dylib: "A shared library",
	o: "A compiled object file",
	lock: "A binary lockfile",
};

const extensionOf = (path: string): string => path.split(".").pop()?.toLowerCase() ?? "";

/** Rendered as a page rather than shown as source. */
const HTML_EXTENSIONS: Record<string, true> = { html: true, htm: true };

/** How many missing references to name before counting the rest. */
const NAMED_REFERENCES = 3;

/**
 * References the preview cannot load.
 *
 * The preview is a `srcdoc` frame, which has no address of its own. A relative path
 * therefore has nothing to resolve against and the browser drops it. An absolute URL,
 * a `data:` URL and an in-page anchor all still work.
 *
 * Reported rather than hidden. An artifact that pulls its stylesheet from a sibling
 * file renders unstyled, and a reader who is not told why will read that as the file
 * being broken.
 */
export function relativeReferences(html: string): string[] {
	const found = new Set<string>();
	for (const match of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']*)["']/giu)) {
		const value = match[1]?.trim();
		if (!value) continue;
		// A scheme, a protocol-relative URL, or an anchor. All three resolve without
		// a base address.
		if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) continue;
		if (value.startsWith("//")) continue;
		if (value.startsWith("#")) continue;
		found.add(value);
	}
	return [...found];
}

const INLINE_TYPES: Record<string, string> = {
	css: "text/css",
	js: "text/javascript",
	mjs: "text/javascript",
	svg: "image/svg+xml",
	json: "application/json",
};

type ReadFile = (path: string) => Promise<FileContent>;

/**
 * Candidate files for one reference: beside the page first, then from the root,
 * because artifacts often point at repo paths the way a dev server would serve them.
 */
export function referenceCandidates(
	reference: string,
	pagePath: string,
	root: string | null,
): string[] {
	const clean = reference.split(/[?#]/u)[0] ?? "";
	if (!clean) return [];
	const dir = pagePath.slice(0, pagePath.lastIndexOf("/"));
	const out = clean.startsWith("/") ? [] : [joinPath(dir, clean)];
	if (root) out.push(joinPath(root, clean.replace(/^\/+/u, "")));
	return [...new Set(out)];
}

const isRelative = (value: string): boolean =>
	value.length > 0 &&
	!/^[a-z][a-z0-9+.-]*:/iu.test(value) &&
	!value.startsWith("//") &&
	!value.startsWith("#");

/**
 * Whether a page may have this file. Its scripts can send away whatever is inlined, so it
 * only gets what is in its own folder or in `root`, and nothing hidden there.
 */
function belongsToPage(path: string, pagePath: string, root: string | null): boolean {
	return [pagePath.slice(0, pagePath.lastIndexOf("/")), root].some(
		(folder) =>
			folder && path.startsWith(`${folder}/`) && !path.slice(folder.length).includes("/."),
	);
}

/** Deep enough for index -> layer files -> partials, shallow enough to stop a cycle. */
const MAX_CSS_DEPTH = 4;

/**
 * One file as a `data:` URL. A stylesheet has its own `@import` and `url()` references
 * inlined first, resolved against its own directory, because a `data:` stylesheet has
 * no address either and would drop them the same way the page did.
 */
async function fileAsDataUrl(
	path: string,
	read: ReadFile,
	depth: number,
): Promise<string | undefined> {
	const file = await read(path).catch(() => undefined);
	if (file?.kind === "image") return `data:${file.mimeType};base64,${file.base64}`;
	if (file?.kind !== "text" || file.truncatedAtLines !== undefined) return undefined;
	const extension = extensionOf(path);
	let content = file.content;
	if (extension === "css" && depth < MAX_CSS_DEPTH) {
		const dir = path.slice(0, path.lastIndexOf("/"));
		const pattern = /(@import\s+)(["'])([^"']+)\2|url\(\s*(["']?)([^"')]+)\4\s*\)/giu;
		const references = new Set<string>();
		for (const match of content.matchAll(pattern)) {
			const value = (match[3] ?? match[5] ?? "").trim();
			if (isRelative(value)) references.add(value);
		}
		const urls = new Map<string, string>();
		await Promise.all(
			[...references].map(async (reference) => {
				const clean = reference.split(/[?#]/u)[0] ?? "";
				const url = await fileAsDataUrl(joinPath(dir, clean), read, depth + 1);
				if (url) urls.set(reference, url);
			}),
		);
		content = content.replace(pattern, (whole, importKw, _q, importValue, _q2, urlValue) => {
			const value = ((importValue ?? urlValue) as string).trim();
			const url = urls.get(value);
			if (!url) return whole;
			return importKw ? `${importKw}url("${url}")` : `url("${url}")`;
		});
	}
	const type = INLINE_TYPES[extension] ?? "text/plain";
	return `data:${type};charset=utf-8,${encodeURIComponent(content)}`;
}

/**
 * Rewrite relative references to `data:` URLs read through the file channel.
 *
 * This keeps the opaque-origin sandbox: the frame never gets an address, it just
 * stops needing one.
 */
export async function inlineReferences(
	html: string,
	pagePath: string,
	root: string | null,
	read: ReadFile,
): Promise<{ html: string; missing: string[] }> {
	const readOwn: ReadFile = async (path) => {
		if (!belongsToPage(path, pagePath, root)) throw new Error("outside the page's folders");
		const file = await read(path);
		// The path that comes back has its links followed.
		if (!belongsToPage(file.path, pagePath, root)) throw new Error("outside the page's folders");
		return file;
	};
	const replacements = new Map<string, string>();
	const missing: string[] = [];
	await Promise.all(
		relativeReferences(html).map(async (reference) => {
			for (const candidate of referenceCandidates(reference, pagePath, root)) {
				const url = await fileAsDataUrl(candidate, readOwn, 0);
				if (url) {
					replacements.set(reference, url);
					return;
				}
			}
			missing.push(reference);
		}),
	);
	const rewritten = html.replace(
		/\b(src|href)(\s*=\s*)(["'])([^"']*)\3/giu,
		(whole, attr: string, eq: string, quote: string, value: string) => {
			const replacement = replacements.get(value.trim());
			return replacement === undefined ? whole : `${attr}${eq}${quote}${replacement}${quote}`;
		},
	);
	return { html: rewritten, missing };
}

/** "a.css, b.js and 2 more", so a long list stays one line. */
export function describeReferences(references: string[]): string {
	const named = references.slice(0, NAMED_REFERENCES).join(", ");
	const rest = references.length - NAMED_REFERENCES;
	return rest > 0 ? `${named} and ${rest} more` : named;
}

const readableSize = (bytes: number): string => {
	if (bytes < 1_024) return `${bytes} B`;
	if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
	return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`;
};

function NumberedCode({
	code,
	lang,
	written,
	jump,
}: {
	code: string;
	lang?: string;
	written: boolean;
	jump?: LineRange;
}) {
	const lines = code.split("\n");
	const numbers = useRef<HTMLOListElement>(null);
	useEffect(() => {
		const line = jump && numbers.current?.children[jump.start - 1];
		// Not `scrollIntoView`, which also scrolls the shell sideways to a pane still sliding in.
		const scroller = line?.closest(".file-panel__viewer");
		if (!line || !scroller) return;
		scroller.scrollTop +=
			line.getBoundingClientRect().top -
			scroller.getBoundingClientRect().top -
			scroller.clientHeight / 3;
	}, [jump]);
	return (
		<div className="file-viewer__code">
			<ol
				ref={numbers}
				className={
					written
						? "file-viewer__line-numbers file-viewer__line-numbers--written"
						: "file-viewer__line-numbers"
				}
				aria-hidden="true"
			>
				{lines.map((_, index) => (
					<li
						key={index}
						className={
							jump && index + 1 >= jump.start && index < jump.end
								? "file-viewer__line-number--linked"
								: undefined
						}
					>
						{index + 1}
					</li>
				))}
			</ol>
			<div className="file-viewer__code-body">
				<CodeBlock
					code={code}
					lang={lang}
					showLanguage={false}
					className="file-viewer__code-block"
				/>
			</div>
		</div>
	);
}

/**
 * An HTML file drawn as the page it is.
 *
 * `srcdoc` with a sandbox that withholds `allow-same-origin`, which gives the frame an
 * opaque origin. That is the whole reason this is safe to render: the agent wrote this
 * file, the panel is served from the same origin as the control channel, and a script
 * in a same-origin frame could read this page, read its stored settings, and open a
 * socket back to the server to drive the agent. With an opaque origin it can do none of
 * those. `origin-guard.ts` refuses `Origin: null` for that last one specifically.
 *
 * `allow-scripts` and `allow-same-origin` must never both be listed. Together they let
 * the frame remove its own sandbox attribute.
 */
function HtmlPreview({ html, path, root }: { html: string; path: string; root: string | null }) {
	const [inlined, setInlined] = useState<{
		source: string;
		html: string;
		missing: string[];
	} | null>(null);
	useEffect(() => {
		let current = true;
		const { client, selectedSessionId } = useStore.getState();
		const read: ReadFile = async (file) => {
			if (!client || !selectedSessionId) throw new Error("no session");
			return await client.send<FileContent>({
				command: "readFile",
				sessionId: selectedSessionId,
				path: file,
			});
		};
		void inlineReferences(html, path, root, read).then((result) => {
			if (current) setInlined({ source: html, ...result });
		});
		return () => {
			current = false;
		};
	}, [html, path, root]);
	const ready = inlined?.source === html ? inlined : null;
	const missing = ready?.missing ?? [];
	return (
		<div className="file-viewer__preview">
			{missing.length > 0 ? (
				<p className="file-viewer__preview-note">
					{`Could not load these from beside the file or from the repository: ${describeReferences(missing)}.`}
				</p>
			) : null}
			{/* Chromium leaves a frame blank when its document is replaced right after an empty one. */}
			{ready ? (
				<iframe
					title={`Preview of ${path}`}
					className="file-viewer__preview-frame"
					srcDoc={ready.html}
					sandbox="allow-scripts allow-popups allow-forms allow-modals"
					referrerPolicy="no-referrer"
				/>
			) : null}
		</div>
	);
}

/**
 * Read-only file contents, preserving loading/error/binary states.
 *
 * The source toggle lives here rather than in the HTML branch so it survives moving
 * between files. Someone who asked for source once is reading source, and having the
 * next artifact spring back to a rendered page would undo that on every click.
 */
export function FileViewer({
	content,
	error,
	loading,
	status,
	root = null,
	jump,
}: {
	content: FileContent | undefined;
	error: string | undefined;
	loading: boolean;
	status?: "written" | "deleted";
	/** Where a page's references are looked for when they are not beside it. */
	root?: string | null;
	/** The lines to show. A new object goes there again. */
	jump?: LineRange;
}) {
	const [sourceChosen, setSourceChosen] = useState<boolean | null>(null);
	useEffect(() => {
		if (jump) setSourceChosen((chosen) => chosen || null);
	}, [jump]);

	if (error)
		return (
			<p className="file-viewer__message file-viewer__message--error">
				Could not read this file: {error}
			</p>
		);
	if (!content) return loading ? <LoadingLine /> : null;

	if (content.kind === "binary") {
		const described = DESCRIPTIONS[extensionOf(content.path)];
		return (
			<div className="file-viewer__message">
				<p>{described ? `${described}. Not text.` : "Not a text file."}</p>
				<p className="file-viewer__message-detail">{readableSize(content.size)}</p>
			</div>
		);
	}

	if (content.kind === "image") {
		return (
			<div className="file-viewer__image-wrap">
				<img
					src={`data:${content.mimeType};base64,${content.base64}`}
					alt={content.path}
					className="file-viewer__image"
				/>
			</div>
		);
	}

	const extension = extensionOf(content.path);
	const truncated =
		content.truncatedAtLines !== undefined ? (
			<p className="file-viewer__truncated">
				Showing the first {content.truncatedAtLines.toLocaleString()} lines of{" "}
				{readableSize(content.size)}.
			</p>
		) : null;

	if (extension === "md" || extension === "markdown") {
		return (
			<div className="file-viewer__markdown">
				{truncated}
				<LinkFolder value={content.path.slice(0, content.path.lastIndexOf("/"))}>
					<Markdown text={content.content} className="file-viewer__markdown-body" />
				</LinkFolder>
			</div>
		);
	}

	if (HTML_EXTENSIONS[extension]) {
		/*
		 * A cut document defaults to source.
		 *
		 * The read stops at a line count, so a long page arrives with its tags left
		 * open. Rendering that draws a mangled page and hides the reason, while the
		 * source at least shows where it stopped. An explicit choice still wins.
		 */
		const source = sourceChosen ?? (jump !== undefined || content.truncatedAtLines !== undefined);
		return (
			<div className="file-viewer__html">
				<SegmentedControl
					className="file-viewer__preview-bar"
					options={[
						{ value: "preview", label: "Preview" },
						{ value: "source", label: "Source" },
					]}
					value={source ? "source" : "preview"}
					onChange={(value) => setSourceChosen(value === "source")}
				/>
				{truncated}
				{source ? (
					<div className="file-viewer__text">
						<NumberedCode
							code={content.content}
							lang={LANGUAGES[extension]}
							written={status === "written"}
							jump={jump}
						/>
					</div>
				) : (
					<HtmlPreview html={content.content} path={content.path} root={root} />
				)}
			</div>
		);
	}

	return (
		<div className="file-viewer__text">
			{truncated}
			<NumberedCode
				code={content.content}
				lang={LANGUAGES[extension]}
				written={status === "written"}
				jump={jump}
			/>
		</div>
	);
}
