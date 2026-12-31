/**
 * References an agent writes into its messages, and what to do with them.
 *
 * omp has seven internal URL schemes. Only `local://` is handled here, because it is
 * the one that is a plain directory. `history://` belongs to the subagent transcript
 * panel — routing it through a file viewer would show raw JSONL instead of a
 * conversation — and the rest resolve through omp's in-process router, which needs a
 * live child.
 */

const LOCAL_PREFIX = "local://";

/**
 * The file a `local://` reference names, if it names one inside the sandbox.
 *
 * The reference comes out of a model's message, so it is checked rather than trusted.
 * The server refuses an escape as well; this only avoids asking for something that will
 * be refused, and avoids showing a link that cannot work.
 */
export function artifactPath(reference: string, artifactsRoot: string): string | null {
	if (!reference.startsWith(LOCAL_PREFIX)) return null;

	const relative = reference.slice(LOCAL_PREFIX.length).trim();
	if (relative.length === 0) return null;
	if (relative.startsWith("/")) return null;

	const segments = relative.split("/").filter((segment) => segment.length > 0);
	if (segments.length === 0) return null;
	if (segments.some((segment) => segment === "..")) return null;

	return `${artifactsRoot}/${segments.join("/")}`;
}

/**
 * Line ranges and modes the `read` tool accepts after a path.
 *
 * Ranges: `50`, `50-`, `50-200`, `50+150`, and comma lists of those. A `+` needs a
 * count after it, so `50+` is not a range. Modes: `raw`, `conflicts`, `img`.
 */
const READ_SELECTOR = /^(?:raw|conflicts|img|\d+(?:-\d*|\+\d+)?(?:,\d+(?:-\d*|\+\d+)?)*)$/;

/**
 * The file a transcript reference names, without the `read` selector after it.
 *
 * A card prints the tool argument as it was written, so a `read` of
 * `/repo/test.yml:1-180` printed the range too. Clicking asked the server for a file
 * with `:1-180` in its name, and the server said it does not exist.
 *
 * Only a trailing part that looks like a selector is cut. A file whose name holds a
 * colon still opens.
 */
export function pathWithoutReadSelector(reference: string): string {
	let path = reference;
	// `read` allows two parts, as in `path:2-4:raw`.
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const colon = path.lastIndexOf(":");
		if (colon <= 0) break;
		if (!READ_SELECTOR.test(path.slice(colon + 1))) break;
		path = path.slice(0, colon);
	}
	return path;
}

/** The lines a link names, counted from 1. */
export type LineRange = { start: number; end: number };

/** `a/b/../c` to `a/c`, since the read is by path and cannot follow `..` itself. */
export function joinPath(base: string, relative: string): string {
	const parts: string[] = [];
	for (const part of `${base}/${relative}`.split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "." && (part !== "" || parts.length === 0)) parts.push(part);
	}
	return parts.join("/");
}

/** Editors that register a URL handler mica can hand a path to. */
export type EditorChoice = "vscode" | "cursor" | "zed" | "windsurf";

/**
 * A URL that opens this file in a desktop editor, if one can be built.
 *
 * Only works when the editor is installed on the machine the *browser* is running on,
 * and fails silently when it is not — the browser simply does nothing. That is why
 * copy-path sits beside it rather than behind it.
 *
 * OpenChamber's own "Open in Editor" is not portable here: it calls
 * `runtimeApis.vscode.executeCommand`, which exists only when OpenChamber is running
 * inside VS Code as an extension.
 */
export function editorUrl(editor: EditorChoice, path: string): string | null {
	if (!path.startsWith("/")) return null;
	return `${editor}://file${path}`;
}
