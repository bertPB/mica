/**
 * Our own `grep`, replacing base Pi's.
 *
 * Base Pi tells the model that bash is where `grep` and `find` live, so a search
 * runs as a shell command against the whole tree. In a repository with installed
 * dependencies that means `node_modules` drowns the answer: the matches you wanted
 * are somewhere below a few hundred you did not.
 *
 * This one skips what git skips. Rules come from every `.gitignore` on the way
 * down, so a build directory that is ignored for the repository is ignored here,
 * and `gitignore: false` turns that off when you are looking for exactly those
 * files. Results are grouped by file with line numbers, so a match can be read
 * straight afterwards without another search to find where it was.
 *
 * Line based on purpose. A pattern is matched against one line at a time, which is
 * what nearly every search wants and keeps the whole file off the heap.
 */

import { readFile, stat } from "node:fs/promises";
import { relative } from "node:path";
import type { HostToolSpec } from "@mica/agent-host";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import { fileLines } from "./patch.ts";
import type { ReadRecorder } from "./read.ts";
import { MAX_DIRECTORIES, rootsFrom, walkTree } from "./tree.ts";

export const GREP_TOOL_NAME = "grep";

/** Files reported in one answer. The footer says how to ask for the next page. */
const MAX_FILES = 20;
/** Matches shown per file, so one generated file cannot fill the answer. */
const MAX_MATCHES_PER_FILE = 20;
/** Files this size are not searched. A match inside a bundle helps nobody. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** A matched line is trimmed to this, because a minified line is not worth reading. */
const MAX_LINE_LENGTH = 400;

export type GrepMatch = { line: number; text: string };
export type GrepFile = { path: string; matches: GrepMatch[]; truncated: boolean };

export type GrepOutcome = {
	files: GrepFile[];
	/** Files that matched but were not shown, because the page was full. */
	remaining: number;
	/** True when the walk stopped early rather than finishing the tree. */
	capped: boolean;
};

/** A regular expression built from what the model asked for, or the reason it is not one. */
export function compilePattern(
	pattern: string,
	caseSensitive: boolean,
): { regex: RegExp } | { error: string } {
	try {
		return { regex: new RegExp(pattern, caseSensitive ? "u" : "iu") };
	} catch (error) {
		const hints: string[] = [];
		if (pattern.startsWith("(?i)"))
			hints.push("Drop leading (?i); matching is already case-insensitive unless case is true.");
		if (/\\x\{[0-9a-f]+\}/i.test(pattern)) hints.push("Use \\u{HHHH} instead of \\x{HHHH}.");
		for (const [, script] of pattern.matchAll(/\\[pP]\{([A-Za-z_]+)\}/g)) {
			try {
				new RegExp(`\\p{Script=${script}}`, "u");
				hints.push(
					`Use Script=${script} inside the property escape, for example \\p{Script=${script}}.`,
				);
			} catch {
				// Not a recognized script name.
			}
		}
		if (/\\[^\w\s^$\\.*+?()[\]{}|/]/.test(pattern))
			hints.push(
				"Drop the backslash before punctuation that does not need escaping in Unicode mode (for example, - outside a character class).",
			);
		return {
			error: [`${pattern} is not a valid regular expression: ${String(error)}`, ...hints].join(
				"\n",
			),
		};
	}
}

function looksBinary(bytes: Buffer): boolean {
	const sample = bytes.subarray(0, 4_096);
	for (const byte of sample) if (byte === 0) return true;
	return false;
}

async function searchFile(path: string, regex: RegExp): Promise<GrepFile | undefined> {
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch {
		return undefined;
	}
	if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;

	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch {
		return undefined;
	}
	if (looksBinary(bytes)) return undefined;

	const matches: GrepMatch[] = [];
	let truncated = false;
	const content = bytes.toString("utf8");
	const lines = fileLines(content);
	for (const [index, raw] of lines.entries()) {
		const line = raw.replace(/\r$/, "");
		// `lastIndex` survives a global pattern between calls, so it is reset every line.
		regex.lastIndex = 0;
		if (!regex.test(line)) continue;
		if (matches.length === MAX_MATCHES_PER_FILE) {
			truncated = true;
			break;
		}
		const text = line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}…` : line;
		matches.push({ line: index + 1, text });
	}
	if (matches.length === 0) return undefined;
	return { path, matches, truncated };
}

export async function runGrep(
	cwd: string,
	options: {
		pattern: string;
		path?: string;
		caseSensitive?: boolean;
		respectGitignore?: boolean;
		skip?: number;
	},
): Promise<GrepOutcome | { error: string }> {
	const compiled = compilePattern(options.pattern, options.caseSensitive === true);
	if ("error" in compiled) return compiled;

	const respectGitignore = options.respectGitignore !== false;
	const found: GrepFile[] = [];
	// One budget across every root, so naming three of them cannot triple the work.
	const budget = { directories: MAX_DIRECTORIES };
	// A file named twice, directly and through its directory, is searched once.
	const seen = new Set<string>();
	for (const root of rootsFrom(options.path, cwd)) {
		await walkTree(root, {
			respectGitignore,
			budget,
			onFile: async (path) => {
				if (seen.has(path)) return;
				seen.add(path);
				const file = await searchFile(path, compiled.regex);
				if (file) found.push(file);
			},
		});
	}

	const skip = Math.max(0, Math.trunc(options.skip ?? 0));
	const page = found.slice(skip, skip + MAX_FILES);
	return {
		files: page,
		remaining: Math.max(0, found.length - skip - page.length),
		capped: budget.directories <= 0,
	};
}

/** Render an outcome for the model: grouped by file, with the line each match is on. */
export function renderGrep(outcome: GrepOutcome, cwd: string, skip: number): string {
	if (outcome.files.length === 0) {
		return outcome.capped
			? "No matches in the part of the tree that was searched. It was too large to finish."
			: "No matches.";
	}

	const lines: string[] = [];
	let total = 0;
	for (const file of outcome.files) {
		const shown = relative(cwd, file.path) || file.path;
		lines.push(shown.startsWith("..") ? file.path : shown);
		for (const match of file.matches) {
			lines.push(`${match.line}: ${match.text}`);
			total += 1;
		}
		if (file.truncated) lines.push("        … more matches in this file");
		lines.push("");
	}

	const fileWord = outcome.files.length === 1 ? "file" : "files";
	const matchWord = total === 1 ? "match" : "matches";
	let footer = `${outcome.files.length} ${fileWord}, ${total} ${matchWord}.`;
	if (outcome.remaining > 0) {
		footer += ` ${outcome.remaining} more ${outcome.remaining === 1 ? "file" : "files"} matched; pass skip=${skip + outcome.files.length} for the next page.`;
	}
	if (outcome.capped) footer += " The tree was too large to finish searching.";
	lines.push(footer);
	return lines.join("\n");
}

export async function executeGrepTool(
	cwd: string,
	params: unknown,
	recorder?: ReadRecorder,
): Promise<HostToolResult> {
	const input = (params ?? {}) as Record<string, unknown>;
	const pattern = input.pattern;
	if (typeof pattern !== "string" || pattern.length === 0) {
		return { output: "grep needs a `pattern`.", isError: true };
	}
	const path = typeof input.path === "string" ? input.path : undefined;
	const skip = typeof input.skip === "number" ? Math.max(0, Math.trunc(input.skip)) : 0;

	const outcome = await runGrep(cwd, {
		pattern,
		...(path !== undefined ? { path } : {}),
		caseSensitive: input.case === true,
		respectGitignore: input.gitignore !== false,
		skip,
	});
	if ("error" in outcome) return { output: outcome.error, isError: true };
	for (const file of outcome.files) recorder?.snapshots.noteSeen(recorder.sessionId, file.path);
	return { output: renderGrep(outcome, cwd, skip) };
}

const GREP_TOOL: HostToolSpec = {
	name: GREP_TOOL_NAME,
	label: "Grep",
	/*
	 * Base Pi's line for bash names grep as one of its examples, so a model looking
	 * for text is being pointed at the shell. This sits in the same list and says
	 * why not to go there.
	 */
	promptSnippet:
		"Search file contents by regular expression. Use it instead of `grep` or `rg` in bash: it skips what `.gitignore` skips, and reports each match with its line number.",
	description:
		"Search file contents one line at a time with a JavaScript (ECMAScript, Unicode mode) regex. Case-insensitive by default; set `case: true` for exact case. Files ignored by git are skipped; pass `gitignore: false` to include them. `path` defaults to the working directory. The line number and colon-space prefix are not part of the file text. Pass `skip` for the next page.",
	parameters: {
		type: "object",
		properties: {
			pattern: {
				type: "string",
				description:
					"JavaScript (ECMAScript, Unicode mode) regex matched per line. Case-insensitive by default; use case: true for exact case.",
			},
			path: {
				type: "string",
				description:
					"File or directory to search, or several separated by semicolons. Defaults to the working directory.",
			},
			case: { type: "boolean", description: "Match case exactly. Off by default." },
			gitignore: {
				type: "boolean",
				description: "Skip files git ignores. On by default.",
			},
			skip: { type: "number", description: "Files to skip, to read the next page of results." },
		},
		required: ["pattern"],
	},
};

/** Bind the tool to one session's working directory and its snapshots. */
export function grepToolFor(cwd: string, recorder?: ReadRecorder): HostToolRegistration {
	return {
		...GREP_TOOL,
		execute: (params, _signal, context) => executeGrepTool(context?.cwd ?? cwd, params, recorder),
	};
}
