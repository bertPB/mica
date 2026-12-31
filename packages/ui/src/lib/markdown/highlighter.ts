/**
 * Lazy Shiki highlighter.
 *
 * Built on `shiki/core` with one dynamic import per language rather than the
 * top-level `shiki` entry. That entry pulls in Shiki's whole grammar registry:
 * building against it produced lazy chunks for languages nothing here supports,
 * including a 780 KB `emacs-lisp` chunk and a 626 KB `cpp` one.
 *
 * With core plus explicit imports, only a language actually rendered is ever
 * fetched. Nothing loads at all until the first code block appears.
 *
 * Highlighting is polish: on any failure callers fall back to plain monospace text
 * rather than the view breaking.
 */
import { MICA_SHIKI_THEME, MICA_SHIKI_THEME_DEFINITION } from "./shiki-theme.ts";

/**
 * Supported languages and their loaders.
 *
 * An explicit map, not a glob: each entry is a separate lazy chunk, so this list is
 * the real bundle contract.
 */
const LOADERS: Record<string, () => Promise<unknown>> = {
	bash: () => import("shiki/langs/bash.mjs"),
	css: () => import("shiki/langs/css.mjs"),
	diff: () => import("shiki/langs/diff.mjs"),
	go: () => import("shiki/langs/go.mjs"),
	html: () => import("shiki/langs/html.mjs"),
	java: () => import("shiki/langs/java.mjs"),
	javascript: () => import("shiki/langs/javascript.mjs"),
	json: () => import("shiki/langs/json.mjs"),
	jsx: () => import("shiki/langs/jsx.mjs"),
	markdown: () => import("shiki/langs/markdown.mjs"),
	python: () => import("shiki/langs/python.mjs"),
	rust: () => import("shiki/langs/rust.mjs"),
	sql: () => import("shiki/langs/sql.mjs"),
	toml: () => import("shiki/langs/toml.mjs"),
	tsx: () => import("shiki/langs/tsx.mjs"),
	typescript: () => import("shiki/langs/typescript.mjs"),
	yaml: () => import("shiki/langs/yaml.mjs"),
};

const ALIASES: Record<string, string> = {
	js: "javascript",
	ts: "typescript",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	console: "bash",
	py: "python",
	rs: "rust",
	yml: "yaml",
	md: "markdown",
};

type Highlighter = {
	codeToHtml: (code: string, options: { lang: string; theme: string }) => string;
	loadLanguage: (lang: unknown) => Promise<void>;
	getLoadedLanguages: () => string[];
};

let core: Promise<Highlighter | null> | null = null;
/** The core once it has arrived, so a caller can colour without waiting. */
let ready: Highlighter | null = null;
const loaded = new Set<string>();

/** Resolve a fence tag to a supported language, or null if unsupported. */
export function resolveLanguage(tag: string | undefined): string | null {
	if (!tag) return null;
	const normalized = ALIASES[tag.toLowerCase()] ?? tag.toLowerCase();
	return normalized in LOADERS ? normalized : null;
}

function getCore(): Promise<Highlighter | null> {
	if (!core) {
		core = (async () => {
			try {
				const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
					import("shiki/core"),
					import("shiki/engine/javascript"),
				]);
				const highlighter = (await createHighlighterCore({
					themes: [MICA_SHIKI_THEME_DEFINITION as unknown as never],
					langs: [],
					/*
					 * The JavaScript regex engine rather than Oniguruma: the latter ships
					 * a ~620 KB WASM chunk. The JS engine cannot compile a few of the
					 * hairiest grammars, but every failure path here already falls back
					 * to plain monospace text, so the downside is losing colour on an
					 * unusual snippet — not a broken view.
					 */
					engine: createJavaScriptRegexEngine({ forgiving: true }),
				})) as unknown as Highlighter;
				ready = highlighter;
				return highlighter;
			} catch (error) {
				console.warn("syntax highlighting unavailable", error);
				return null;
			}
		})();
	}
	return core;
}

/**
 * Get a highlighter with `language` loaded, or null if unavailable.
 *
 * Grammars are loaded on demand and remembered, so a second block in the same
 * language costs nothing.
 */
export async function getHighlighterFor(language: string): Promise<Highlighter | null> {
	const highlighter = await getCore();
	if (!highlighter) return null;

	if (!loaded.has(language)) {
		const load = LOADERS[language];
		if (!load) return null;
		try {
			await highlighter.loadLanguage((await load()) as never);
			loaded.add(language);
			/*
			 * Spend the first call here, on something nobody sees.
			 *
			 * The first call after a grammar loads tokenises differently from every call
			 * after it: `const x = 1;` comes back with `1;` as one number, then as `1`
			 * and `;` from the second call on. Left alone, the first block drawn in a
			 * language recoloured itself as soon as anything rendered it again. Which
			 * snippet is used does not matter, only that a call has been made.
			 */
			highlighter.codeToHtml("x", { lang: language, theme: MICA_SHIKI_THEME });
		} catch (error) {
			console.warn(`could not load the ${language} grammar`, error);
			return null;
		}
	}

	return highlighter;
}

/**
 * The highlighter, if this language can be coloured right now.
 *
 * Synchronous on purpose, so a caller can colour while it renders. Colouring from an
 * effect instead leaves the paint for the current text carrying the previous text's
 * markup, because even a loaded grammar is handed back through a promise. A streaming
 * reply rewrites its text every frame, so that one-step lag showed the block trailing
 * the prose around it and rebuilding its whole coloured subtree each frame.
 *
 * Returns null until {@link getHighlighterFor} has brought the grammar in.
 */
export function loadedHighlighterFor(language: string): Highlighter | null {
	return ready && loaded.has(language) ? ready : null;
}

export { MICA_SHIKI_THEME };
