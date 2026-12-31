/**
 * Our own `glob`, standing in for base Pi's `find` and `ls`.
 *
 * Both of those are offered to the model, and both walk everything: in a checkout
 * with dependencies installed, asking where the components are answers with a few
 * thousand paths out of `node_modules`. So `find` and `ls` are no longer offered,
 * and this is what the session has instead.
 *
 * It answers the two questions those tools were used for. A pattern finds files by
 * name anywhere under a root. A plain directory lists what is directly inside it.
 * Both skip what git skips, both group by directory so the shape of the answer
 * shows the shape of the project, and both are newest first, because the file you
 * are looking for is usually the one you touched last.
 */
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { HostToolSpec } from "@mica/agent-host";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import { humanSize, relativeAge } from "./format.ts";
import { MAX_DIRECTORIES, walkTree } from "./tree.ts";

export const GLOB_TOOL_NAME = "glob";

/** Paths returned when no limit is asked for. */
const DEFAULT_LIMIT = 100;
/** Nothing above this, whatever was asked for, so one call cannot fill the context. */
const MAX_LIMIT = 1_000;

export type GlobEntry = {
	path: string;
	directory: boolean;
	size: number;
	modifiedMs: number;
};

export type GlobOutcome = {
	entries: GlobEntry[];
	/** Matches beyond the limit, so the answer can say what it left out. */
	remaining: number;
	capped: boolean;
};

/** Anything that makes a path a pattern rather than a place. */
function looksLikePattern(text: string): boolean {
	return /[*?[\]{}]/u.test(text);
}

/**
 * Split a pattern into the deepest directory that is not itself a pattern, and the
 * rest. Walking from there rather than from the working directory is what keeps
 * `packages/ui/src/**\/*.tsx` from visiting the whole repository.
 */
export function splitPattern(pattern: string, cwd: string): { root: string; rest: string } {
	const absolute = isAbsolute(pattern) ? pattern : join(cwd, pattern);
	const parts = absolute.split("/");
	const fixed: string[] = [];
	for (const part of parts) {
		if (looksLikePattern(part)) break;
		fixed.push(part);
	}
	const root = fixed.join("/") || "/";
	const rest = parts.slice(fixed.length).join("/");
	return { root, rest: rest.length > 0 ? rest : "*" };
}

async function describe(path: string, directory: boolean): Promise<GlobEntry | undefined> {
	try {
		const info = await stat(path);
		return { path, directory, size: info.size, modifiedMs: info.mtimeMs };
	} catch {
		return undefined;
	}
}

export async function runGlob(
	cwd: string,
	options: { path?: string; respectGitignore?: boolean; hidden?: boolean; limit?: number },
): Promise<GlobOutcome | { error: string }> {
	const requested = options.path?.trim();
	const respectGitignore = options.respectGitignore !== false;
	const includeHidden = options.hidden !== false;
	const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(options.limit ?? DEFAULT_LIMIT)));

	const target = requested === undefined || requested.length === 0 ? cwd : requested;
	const budget = { directories: MAX_DIRECTORIES };
	const found: GlobEntry[] = [];
	let overflow = 0;

	/*
	 * A plain directory lists its own entries and stops there. This is the `ls` case,
	 * and recursing instead would answer a question nobody asked.
	 */
	if (!looksLikePattern(target)) {
		const root = isAbsolute(target) ? target : resolve(cwd, target);
		let info: Awaited<ReturnType<typeof stat>>;
		try {
			info = await stat(root);
		} catch {
			/*
			 * A bare word that is not a path is nearly always a name somebody is looking
			 * for. Saying only that it does not exist sends the model round the houses:
			 * one real session spent four calls and seventeen seconds working out that
			 * it had to ask again with stars around it.
			 */
			return {
				error: `No such file or directory: ${target}. To search for it by name, pass a pattern: \`**/*${basename(target)}*\`.`,
			};
		}
		if (info.isFile()) {
			const entry = await describe(root, false);
			return { entries: entry ? [entry] : [], remaining: 0, capped: false };
		}
		const { readdir } = await import("node:fs/promises");
		let names: import("node:fs").Dirent[];
		try {
			names = (await readdir(root, { withFileTypes: true })) as import("node:fs").Dirent[];
		} catch (error) {
			return { error: `Could not list ${target}: ${String(error)}` };
		}
		for (const entry of names) {
			if (entry.name === ".git") continue;
			if (!includeHidden && entry.name.startsWith(".")) continue;
			const described = await describe(join(root, entry.name), entry.isDirectory());
			if (described) found.push(described);
		}
	} else {
		const { root, rest } = splitPattern(target, cwd);
		const matcher = new Bun.Glob(rest);
		const consider = async (path: string, directory: boolean): Promise<void> => {
			if (!matcher.match(relative(root, path))) return;
			if (!includeHidden && basename(path).startsWith(".")) return;
			if (found.length >= limit) {
				overflow += 1;
				return;
			}
			const described = await describe(path, directory);
			if (described) found.push(described);
		};
		await walkTree(root, {
			respectGitignore,
			budget,
			onFile: (path) => consider(path, false),
			// A pattern names a directory as readily as a file, and `**/src` means one.
			onDirectory: (path) => consider(path, true),
		});
	}

	// Newest first: the file you want is usually the one you changed last.
	found.sort((left, right) => right.modifiedMs - left.modifiedMs);
	return {
		entries: found.slice(0, limit),
		remaining: overflow + Math.max(0, found.length - limit),
		capped: budget.directories <= 0,
	};
}

/** Render an outcome for the model: grouped by directory, newest first. */
export function renderGlob(outcome: GlobOutcome, cwd: string, now = Date.now()): string {
	if (outcome.entries.length === 0) {
		return outcome.capped
			? "Nothing matched in the part of the tree that was searched. It was too large to finish."
			: "Nothing matched.";
	}

	const groups = new Map<string, GlobEntry[]>();
	for (const entry of outcome.entries) {
		const parent = relative(cwd, dirname(entry.path)) || ".";
		const held = groups.get(parent);
		if (held) held.push(entry);
		else groups.set(parent, [entry]);
	}

	const lines: string[] = [];
	for (const [parent, entries] of groups) {
		lines.push(`${parent}/`);
		for (const entry of entries) {
			const name = basename(entry.path) + (entry.directory ? "/" : "");
			// A directory has no size worth printing, but the age stays in its column.
			const size = (entry.directory ? "" : humanSize(entry.size)).padStart(9);
			lines.push(`  ${name.padEnd(34)}${size}  ${relativeAge(entry.modifiedMs, now)}`);
		}
		lines.push("");
	}

	const word = outcome.entries.length === 1 ? "entry" : "entries";
	let footer = `${outcome.entries.length} ${word}.`;
	if (outcome.remaining > 0) footer += ` ${outcome.remaining} more not shown; raise \`limit\`.`;
	if (outcome.capped) footer += " The tree was too large to finish searching.";
	lines.push(footer);
	return lines.join("\n");
}

export async function executeGlobTool(cwd: string, params: unknown): Promise<HostToolResult> {
	const input = (params ?? {}) as Record<string, unknown>;
	const outcome = await runGlob(cwd, {
		...(typeof input.path === "string" ? { path: input.path } : {}),
		respectGitignore: input.gitignore !== false,
		hidden: input.hidden !== false,
		...(typeof input.limit === "number" ? { limit: input.limit } : {}),
	});
	if ("error" in outcome) return { output: outcome.error, isError: true };
	return { output: renderGlob(outcome, cwd) };
}

const GLOB_TOOL: HostToolSpec = {
	name: GLOB_TOOL_NAME,
	label: "Glob",
	/*
	 * `find` and `ls` are no longer offered, so this snippet is the only line telling
	 * the model where those two questions go now.
	 */
	promptSnippet:
		"Find files by name, or list a directory. Use it instead of `ls` or `find` in bash: it skips what `.gitignore` skips and answers newest first.",
	description:
		"Find files by name pattern, or list one directory. A pattern such as `src/**/*.ts` matches anywhere under the fixed part of the path; a plain directory lists what is directly inside it, without recursing. Files ignored by git are skipped; pass `gitignore: false` to include them. Results are grouped by directory, newest first, with size and age. Directories are shown with a trailing slash.",
	parameters: {
		type: "object",
		properties: {
			path: {
				type: "string",
				description:
					"Glob pattern, directory, or file. Defaults to the working directory, which lists it.",
			},
			gitignore: { type: "boolean", description: "Skip files git ignores. On by default." },
			hidden: { type: "boolean", description: "Include dotfiles. On by default." },
			limit: { type: "number", description: `Most paths to return. ${DEFAULT_LIMIT} by default.` },
		},
	},
};

/** Bind the tool to one session's working directory. */
export function globToolFor(cwd: string): HostToolRegistration {
	return {
		...GLOB_TOOL,
		execute: (params, _signal, context) => executeGlobTool(context?.cwd ?? cwd, params),
	};
}
