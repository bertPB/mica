/**
 * Diff parsing, in the two shapes a diff can arrive in.
 *
 * omp's `edit` tool does **not** return a unified diff, which is what this module
 * assumed for its whole life. It returns its own hashline form — one line number
 * per line, no `@@` hunk headers, elisions written as blank lines:
 *
 * ```
 *  1113|      iap_config = {
 * -1114|        enable = true
 * +1114|        enable               = true
 *  1115|      }
 * ```
 *
 * Every one of 396 real `edit` results sampled across twelve sessions is in this
 * form and none is unified, so `parseUnifiedDiff` had never once parsed a real omp
 * diff — it read `1114|` as part of the code and numbered the gutter from zero. The
 * tests did not catch it because every fixture in them was a unified diff someone
 * wrote by hand.
 *
 * Both parsers are kept. `parseDiff` picks between them, so a future omp that emits
 * unified diffs, or a diff from anywhere else, still renders.
 *
 * Written fresh rather than ported. OpenChamber's `PierreDiffViewer` is ~1120 lines
 * and depends on `@pierre/diffs`, its theme-system context, a shared diff worker
 * pool, its scroll overlay, and device detection. That is the right thing to adopt
 * later for side-by-side and word-level diffing; it is far too much to drag in for
 * a first readable view.
 */
import { z } from "zod";

/** `gap` is a run of unchanged lines the diff left out, not a line of its own. */
export type DiffLineKind = "add" | "remove" | "context" | "hunk" | "meta" | "gap";

export type DiffLine = {
	kind: DiffLineKind;
	text: string;
	/** Line number in the old file, when the line exists there. */
	oldLine?: number;
	/** Line number in the new file, when the line exists there. */
	newLine?: number;
};

export type DiffFile = {
	path: string;
	/** Set when the file was renamed or moved. */
	oldPath?: string;
	lines: DiffLine[];
	added: number;
	removed: number;
};

export const ChangedLinesSchema = z.object({ added: z.number(), removed: z.number() });
export type ChangedLines = z.infer<typeof ChangedLinesSchema>;

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Strip a leading `a/` or `b/` prefix that unified diffs conventionally add. */
function stripPrefix(path: string): string {
	if (path.startsWith('"')) {
		try {
			path = JSON.parse(path) as string;
		} catch {
			return path;
		}
	}
	return path.replace(/^[ab]\//, "");
}

/**
 * Parse a unified diff into per-file line lists.
 *
 * Tolerant by design: a diff it cannot understand yields no files rather than
 * throwing, so an unexpected shape degrades to "no diff shown" instead of breaking
 * the message it belongs to.
 */
export function parseUnifiedDiff(diff: string, fallbackPath?: string): DiffFile[] {
	if (!diff || typeof diff !== "string") return [];

	const files: DiffFile[] = [];
	let current: DiffFile | null = null;
	let oldLine = 0;
	let newLine = 0;

	/**
	 * Whether we are inside a hunk body.
	 *
	 * This disambiguates a genuine `--- a/file` header from a *removed line* whose
	 * content happens to start with `-- ` (e.g. a markdown heading underline), which
	 * also renders as `--- ...`. Unified diff resolves this positionally: headers
	 * only appear before the first `@@`, so inside a hunk a leading `-` is always
	 * content.
	 */
	let inHunk = false;

	const push = (line: DiffLine) => {
		if (!current) {
			// omp's edit tool emits bare hunks with no `diff --git` or `+++` header,
			// so synthesize a file and name it from the caller's known path rather
			// than showing "(unknown)".
			current = { path: fallbackPath ?? "(unknown)", lines: [], added: 0, removed: 0 };
			files.push(current);
		}
		current.lines.push(line);
	};

	for (const raw of diff.split("\n")) {
		if (raw.startsWith("diff --git")) {
			const match = /^diff --git ("(?:\\.|[^"])*"|[^\s]+) ("(?:\\.|[^"])*"|[^\s]+)/.exec(raw);
			const path = match ? stripPrefix(match[2] ?? "") : "(unknown)";
			current = { path, lines: [], added: 0, removed: 0 };
			files.push(current);
			inHunk = false;
			continue;
		}

		const hunk = HUNK.exec(raw);
		if (hunk) {
			oldLine = Number.parseInt(hunk[1] ?? "1", 10);
			newLine = Number.parseInt(hunk[2] ?? "1", 10);
			inHunk = true;
			push({ kind: "hunk", text: raw });
			continue;
		}

		// Header and metadata lines only exist outside a hunk body. Inside one, a
		// leading `-` or `+` is always content, however it looks.
		if (!inHunk) {
			if (raw.startsWith("--- ")) {
				const path = stripPrefix(raw.slice(4).trim());
				if (current && path !== "/dev/null" && path !== current.path) current.oldPath = path;
				continue;
			}

			if (raw.startsWith("+++ ")) {
				const path = stripPrefix(raw.slice(4).trim());
				if (!current) {
					current = { path, lines: [], added: 0, removed: 0 };
					files.push(current);
				} else if (path !== "/dev/null" && current.path === "(unknown)") {
					current.path = path;
				}
				continue;
			}

			if (
				raw.startsWith("index ") ||
				raw.startsWith("new file mode") ||
				raw.startsWith("deleted file mode") ||
				raw.startsWith("similarity index") ||
				raw.startsWith("rename from") ||
				raw.startsWith("rename to")
			) {
				continue;
			}
		}

		if (raw.startsWith("+")) {
			push({ kind: "add", text: raw.slice(1), newLine });
			newLine += 1;
			if (current) current.added += 1;
			continue;
		}

		if (raw.startsWith("-")) {
			push({ kind: "remove", text: raw.slice(1), oldLine });
			oldLine += 1;
			if (current) current.removed += 1;
			continue;
		}

		if (raw.startsWith("\\")) {
			// "\ No newline at end of file"
			continue;
		}

		if (raw.length === 0 && !current) continue;

		push({ kind: "context", text: raw.startsWith(" ") ? raw.slice(1) : raw, oldLine, newLine });
		oldLine += 1;
		newLine += 1;
	}

	return files;
}

/**
 * One line of a hashline diff: a marker, the line number, a pipe, then the text.
 *
 * The text is taken from after the *first* pipe, so a line of code containing more
 * pipes — a table row, a shell pipeline, a union type — survives intact.
 */
const HASHLINE = /^([-+ ])(\d+)\|(.*)$/;

/**
 * Whether this is omp's hashline diff rather than a unified one.
 *
 * Deliberately strict: **every** non-blank line must fit, and at least one must
 * exist. A diff that only mostly fits is a unified diff whose content happens to
 * look like this — a changelog of `+12|…` table rows would do it — and guessing
 * wrong there mislabels real code as line numbers and silently drops it.
 *
 * Strictness makes the failure safe. Anything unrecognised falls through to
 * `parseUnifiedDiff`, which is where it went before this existed.
 */
export function looksHashline(diff: string): boolean {
	if (typeof diff !== "string" || diff.length === 0) return false;

	let matched = 0;
	for (const raw of diff.split("\n")) {
		if (raw.trim().length === 0) continue;
		if (!HASHLINE.test(raw)) return false;
		matched += 1;
	}
	return matched > 0;
}

/**
 * Parse omp's hashline diff into the same shape a unified diff parses into.
 *
 * The numbering is the part worth being careful about, because a hashline diff
 * gives only **one** number per line and which file it belongs to depends on the
 * marker:
 *
 * - `+N` is a line number in the **new** file.
 * - `-N` and ` N` are line numbers in the **old** file.
 *
 * So a context line's new-file number is not stated anywhere and has to be derived:
 * it is the old number shifted by every addition and removal seen so far. That
 * shift stays correct across an elision, since the lines a gap hides are unchanged
 * on both sides and move the two files equally.
 *
 * Verified against real edits: an insert of three lines at 421 renumbers the
 * following context from old 421 to new 424, and a one-for-three replacement at
 * 1114 renumbers old 1115 to new 1117. Both come out right.
 *
 * A blank line is an elision, never a blank line of code — an added empty line is
 * written `+423|` with the marker and number still present.
 */
export function parseHashlineDiff(diff: string, path?: string): DiffFile[] {
	if (typeof diff !== "string" || diff.length === 0) return [];

	const file: DiffFile = { path: path ?? "(unknown)", lines: [], added: 0, removed: 0 };

	/** New-file lines added minus old-file lines removed, so far. */
	let shift = 0;

	for (const raw of diff.split("\n")) {
		if (raw.trim().length === 0) {
			// Don't open with a gap, and never show two in a row — both are noise.
			const previous = file.lines.at(-1);
			if (previous && previous.kind !== "gap") file.lines.push({ kind: "gap", text: "" });
			continue;
		}

		const match = HASHLINE.exec(raw);
		if (!match) continue;

		const number = Number.parseInt(match[2] ?? "0", 10);
		const text = match[3] ?? "";

		if (match[1] === "+") {
			file.lines.push({ kind: "add", text, newLine: number });
			file.added += 1;
			shift += 1;
			continue;
		}

		if (match[1] === "-") {
			file.lines.push({ kind: "remove", text, oldLine: number });
			file.removed += 1;
			shift -= 1;
			continue;
		}

		file.lines.push({ kind: "context", text, oldLine: number, newLine: number + shift });
	}

	// A diff of nothing but blank lines leaves nothing worth a file entry.
	if (file.lines.length === 0) return [];

	// A trailing gap points at nothing below it.
	if (file.lines.at(-1)?.kind === "gap") file.lines.pop();

	return [file];
}

/**
 * Parse a diff in whichever form it arrived in.
 *
 * This is what callers should use. The hashline check runs first because it is the
 * strict one — a unified diff cannot pass it, since `@@` and `+++` lines do not fit
 * the shape.
 */
export function parseDiff(diff: string, fallbackPath?: string): DiffFile[] {
	if (looksHashline(diff)) return parseHashlineDiff(diff, fallbackPath);
	return parseUnifiedDiff(diff, fallbackPath);
}

/** How many lines a set of files gained and lost. */
export function changedLines(files: readonly DiffFile[]): ChangedLines | undefined {
	let added = 0;
	let removed = 0;
	for (const file of files) {
		added += file.added;
		removed += file.removed;
	}
	return added + removed > 0 ? { added, removed } : undefined;
}

/** Shape of the `details` payload omp's edit and write tools return. */
export type EditDetails = {
	diff?: string;
	path?: string;
	sourcePath?: string;
	oldText?: string;
	newText?: string;
	snapshotsPruned?: boolean;
	perFileResults?: unknown[];
};

/**
 * Narrow an unknown tool `details` payload to the edit shape.
 *
 * Returns null when there is no usable diff, so callers fall back to plain output
 * rather than rendering an empty diff pane.
 */
export function asEditDetails(details: unknown): EditDetails | null {
	if (!details || typeof details !== "object") return null;
	const record = details as EditDetails;
	if (typeof record.diff !== "string" || record.diff.trim().length === 0) return null;
	return record;
}

/**
 * Extract the file paths a hashline patch targets.
 *
 * The edit tool takes its target paths from section headers inside the patch.
 *
 * Without this the UI falls back to dumping the raw patch as JSON, which is how
 * the first version rendered every single edit.
 */
export function hashlinePaths(input: string): string[] {
	if (typeof input !== "string" || input.length === 0) return [];
	const paths: string[] = [];
	const pattern = /^[ \t]*\[([^[\]\r\n]+?)(?:#[0-9A-Za-z]+)?\][ \t]*\r?$/gm;
	for (const match of input.matchAll(pattern)) {
		const path = match[1];
		if (path && !paths.includes(path)) paths.push(path);
	}
	return paths;
}
