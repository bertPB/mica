/**
 * Our own `read`, replacing base Pi's.
 *
 * Base Pi's reads a file and nothing else: a directory throws `EISDIR: illegal
 * operation on a directory, read`, which says nothing about what to do instead.
 * A model with omp habits calls `read ./` first, gets an errno, reasons, and tries
 * again. One real session did that six times in a single turn before giving up and
 * asking the person what to do.
 *
 * So this one answers the question the model was really asking. A directory lists
 * its entries. A file comes back with line numbers and a stated window, so a long
 * file does not arrive whole and the model is told how to ask for the rest.
 */
import { createReadStream } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { detectSupportedImageMimeTypeFromFile, resizeImage } from "@earendil-works/pi-coding-agent";
import type { HostToolSpec } from "@mica/agent-host";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import { humanSize, relativeAge } from "./format.ts";
import { fileLines } from "./patch.ts";
import type { SnapshotStore } from "./snapshots.ts";

export const READ_TOOL_NAME = "read";

/** Lines returned when no window is asked for. Enough to read a file, not to drown in one. */
const DEFAULT_LINE_LIMIT = 2_000;
/** Refuse rather than stream a huge file into the context. */
const MAX_BYTES = 2 * 1024 * 1024;
/** Directory entries listed before the tail is summarised. */
const MAX_ENTRIES = 300;

/** One inclusive, 1-based range of lines. */
export type LineRange = { from: number; to: number };

export type ReadSelector = {
	/** Absent means the whole file, subject to the default limit. */
	ranges: LineRange[];
	/** Return the bytes as they are: no line numbers, no window footer. */
	raw: boolean;
};

/**
 * Split a trailing selector off a path.
 *
 * A selector is only a selector if it parses as one. `C:\src\x.ts` and a file whose
 * name genuinely contains a colon both have to survive, so anything that does not
 * match the grammar is left as part of the path.
 */
export function splitSelector(input: string): { path: string; selector: ReadSelector } {
	let path = input;
	const selector: ReadSelector = { ranges: [], raw: false };
	for (;;) {
		const colon = path.lastIndexOf(":");
		if (colon <= 0) break;
		const tail = path.slice(colon + 1);
		if (tail === "raw") {
			selector.raw = true;
			path = path.slice(0, colon);
			continue;
		}
		const ranges = parseRanges(tail);
		if (ranges === undefined || selector.ranges.length > 0) break;
		selector.ranges = ranges;
		path = path.slice(0, colon);
	}
	return { path, selector };
}

/** `50`, `50-200`, `50+150`, or several of those separated by commas. */
function parseRanges(text: string): LineRange[] | undefined {
	if (text.length === 0) return undefined;
	const ranges: LineRange[] = [];
	for (const part of text.split(",")) {
		const span = /^(\d+)(?:(-)(\d+)?|(\+)(\d+))?$/u.exec(part);
		if (!span) return undefined;
		const from = Number(span[1]);
		if (from < 1) return undefined;
		if (span[2] === "-") {
			const to = span[3] === undefined ? Number.POSITIVE_INFINITY : Number(span[3]);
			if (to < from) return undefined;
			ranges.push({ from, to });
		} else if (span[4] === "+") {
			const count = Number(span[5]);
			if (count < 1) return undefined;
			ranges.push({ from, to: from + count - 1 });
		} else {
			ranges.push({ from, to: from });
		}
	}
	return ranges;
}

/** A directory, as a listing rather than an error. */
async function listDirectory(path: string, now: number): Promise<string> {
	const names = await readdir(path, { withFileTypes: true });
	const rows = await Promise.all(
		names.map(async (entry) => {
			const child = join(path, entry.name);
			const directory = entry.isDirectory();
			try {
				const info = await stat(child);
				return {
					directory,
					name: directory ? `${entry.name}/` : entry.name,
					detail: directory ? "" : humanSize(info.size),
					age: relativeAge(info.mtimeMs, now),
				};
			} catch {
				// A symlink to nowhere, or something removed between the two calls.
				return { directory, name: entry.name, detail: "(unreadable)", age: "" };
			}
		}),
	);
	rows.sort((left, right) =>
		left.directory === right.directory
			? left.name.localeCompare(right.name)
			: left.directory
				? -1
				: 1,
	);
	const shown = rows.slice(0, MAX_ENTRIES);
	const width = Math.max(0, ...shown.map((row) => row.name.length));
	const lines = shown.map(
		(row) => `- ${row.name.padEnd(width)}  ${row.detail.padStart(8)}  ${row.age}`,
	);
	if (rows.length > shown.length) {
		lines.push(`... ${rows.length - shown.length} more entries`);
	}
	return [`${path} (directory, ${rows.length} entries)`, ...lines].join("\n");
}

/** Which lines a selector asks for, clamped to what the file has. */
function selectedLines(total: number, ranges: readonly LineRange[]): LineRange[] {
	if (ranges.length === 0) return [{ from: 1, to: Math.min(total, DEFAULT_LINE_LIMIT) }];
	const clamped: LineRange[] = [];
	for (const range of ranges) {
		const from = Math.min(range.from, total + 1);
		const to = Math.min(range.to, total);
		if (from <= to) clamped.push({ from, to });
	}
	return clamped;
}

export function renderFile(path: string, lines: readonly string[], selector: ReadSelector): string {
	const total = lines.length;
	if (selector.raw) {
		const ranges = selectedLines(total, selector.ranges);
		return ranges.map((range) => lines.slice(range.from - 1, range.to).join("\n")).join("\n");
	}
	return renderNumbered(path, total, selector.ranges, (index) => lines[index]?.replace(/\r$/, ""));
}

function renderNumbered(
	path: string,
	total: number,
	selection: readonly LineRange[],
	row: (index: number) => string | undefined,
): string {
	const ranges = selectedLines(total, selection);
	const width = String(Math.max(1, ...ranges.map((range) => range.to))).length;
	const body: string[] = [];
	let previousEnd = 0;
	for (const range of ranges) {
		if (previousEnd > 0 && range.from > previousEnd + 1) body.push("...");
		for (let line = range.from; line <= range.to; line += 1) {
			const entry = row(line - 1);
			if (entry !== undefined) body.push(`${String(line).padStart(width)}\t${entry}`);
		}
		previousEnd = range.to;
	}

	const shownTo = ranges.length > 0 ? (ranges[ranges.length - 1]?.to ?? 0) : 0;
	const covered = ranges.reduce((count, range) => count + (range.to - range.from + 1), 0);
	const count = `${total} line${total === 1 ? "" : "s"}`;
	const header = `[${path}] (${count})`;
	const footer =
		covered < total
			? `[Showing ${covered} of ${total} lines. Read on with \`${path}:${shownTo + 1}\`, or name a range like \`${path}:100-200\`.]`
			: undefined;
	return [header, ...body, ...(footer ? [footer] : [])].join("\n");
}

async function readLargeRange(path: string, selector: ReadSelector): Promise<HostToolResult> {
	const rows = new Map<number, string>();
	const lastLine = Math.max(...selector.ranges.map((range) => range.to));
	let total = 0;
	let size = 0;
	const pending: string[] = [];
	function collect(raw: string): boolean {
		total += 1;
		if (total > lastLine) return true;
		const repeats = selector.ranges.filter(({ from, to }) => from <= total && total <= to).length;
		if (repeats > 0) {
			size += repeats * (Buffer.byteLength(raw) + 32);
			if (size > MAX_BYTES) return false;
			rows.set(total - 1, selector.raw ? raw : raw.replace(/\r$/, ""));
		}
		return true;
	}
	const stream = createReadStream(path, { encoding: "utf8" });
	const tooLarge = {
		output: `${path}: selected text exceeds ${humanSize(MAX_BYTES)}. Request a smaller range.`,
		isError: true,
	};
	for await (const chunk of stream) {
		const lines = chunk.split("\n");
		if (lines.length === 1) {
			pending.push(chunk);
			continue;
		}
		pending.push(lines[0] ?? "");
		if (!collect(pending.join(""))) return tooLarge;
		pending.length = 0;
		pending.push(lines.pop() ?? "");
		for (const line of lines.slice(1)) if (!collect(line)) return tooLarge;
	}
	const last = pending.join("");
	if (last && !collect(last)) return tooLarge;
	if (selector.raw) {
		return selectedLines(total, selector.ranges)
			.map(({ from, to }) => {
				const lines: string[] = [];
				for (let line = from; line <= to; line += 1) lines.push(rows.get(line - 1) ?? "");
				return lines.join("\n");
			})
			.join("\n");
	}
	return renderNumbered(path, total, selector.ranges, (index) => rows.get(index));
}

/** Whether the bytes look like something a model should be shown. */
export function looksBinary(bytes: Uint8Array): boolean {
	const sample = bytes.subarray(0, 4096);
	for (const byte of sample) if (byte === 0) return true;
	return false;
}

/**
 * Why a path is not there, when a selector is the likelier reason.
 *
 * A selector only counts as one if it parses, so `Desktop:0-2` is read as a file
 * with a colon in its name. Reporting "no such file or directory" for that is true
 * and useless: the model wrote a range starting at line 0, and lines start at 1.
 * Naming what actually went wrong stops it guessing at the path instead.
 */
async function notFound(path: string, cwd: string): Promise<string> {
	const colon = path.lastIndexOf(":");
	if (colon > 0) {
		const base = path.slice(0, colon);
		try {
			await stat(isAbsolute(base) ? base : resolve(cwd, base));
			return `${base} exists, but \`${path.slice(colon)}\` is not a range this understands. Lines start at 1: use \`:1-20\`, \`:50+150\`, \`:400-\`, or leave it off.`;
		} catch {
			// The colon really was part of a path that is not there.
		}
	}
	return `No such file or directory: ${path}. To create it, use \`write\`.`;
}

/** Record reads for the write guard. */
export type ReadRecorder = { sessionId: string; snapshots: SnapshotStore };

export async function executeReadTool(
	cwd: string,
	params: unknown,
	now: number = Date.now(),
	recorder?: ReadRecorder,
): Promise<HostToolResult> {
	const requested =
		params && typeof params === "object" && "path" in params
			? (params as { path: unknown }).path
			: undefined;
	if (typeof requested !== "string" || requested.trim().length === 0) {
		return { output: "read needs a `path`.", isError: true };
	}

	const { path: rawPath, selector } = splitSelector(requested.trim());
	const path = isAbsolute(rawPath) ? resolve(rawPath) : resolve(cwd, rawPath);

	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === "ENOENT") return { output: await notFound(path, cwd), isError: true };
		if (code === "EACCES") return { output: `Permission denied: ${path}`, isError: true };
		return { output: `Could not read ${path}: ${String(error)}`, isError: true };
	}

	if (info.isDirectory()) {
		if (selector.ranges.length > 0 || selector.raw) {
			return {
				output: `${path} is a directory, and a line range only applies to a file. Read it without one.`,
				isError: true,
			};
		}
		try {
			return await listDirectory(path, now);
		} catch (error) {
			return { output: `Could not list ${path}: ${String(error)}`, isError: true };
		}
	}
	const mime = await detectSupportedImageMimeTypeFromFile(path);
	if (
		mime === "image/png" ||
		mime === "image/jpeg" ||
		mime === "image/gif" ||
		mime === "image/webp"
	) {
		const image =
			info.size <= 32 * MAX_BYTES
				? await resizeImage(await readFile(path), mime).catch(() => null)
				: null;
		if (image) recorder?.snapshots.noteSeen(recorder.sessionId, path);
		return image
			? {
					output: `Read image file: ${path}`,
					images: [{ type: "image", mimeType: image.mimeType, data: image.data }],
				}
			: { output: `Could not fit ${path} within the inline image limits.`, isError: true };
	}

	if (info.size > MAX_BYTES) {
		const handle = await open(path, "r");
		try {
			const sample = Buffer.alloc(4096);
			const { bytesRead } = await handle.read(sample);
			if (looksBinary(sample.subarray(0, bytesRead)))
				return { output: `${path} is not text (${humanSize(info.size)}).`, isError: true };
		} finally {
			await handle.close();
		}
		if (selector.ranges.length > 0) {
			const result = await readLargeRange(path, selector);
			if (typeof result === "string") recorder?.snapshots.noteSeen(recorder.sessionId, path);
			return result;
		}
		return {
			output: `${path} is ${humanSize(info.size)}, over the ${humanSize(MAX_BYTES)} limit. Name a range, such as \`${rawPath}:1-500\`.`,
			isError: true,
		};
	}

	const bytes = await readFile(path);
	if (looksBinary(bytes)) {
		return {
			output: `${path} is not text (${humanSize(info.size)}).`,
			isError: true,
		};
	}
	const text = bytes.toString("utf8");
	recorder?.snapshots.remember(recorder.sessionId, path, text);
	const lines = fileLines(text);
	return renderFile(path, lines, selector);
}

const READ_TOOL: HostToolSpec = {
	name: READ_TOOL_NAME,
	label: "Read",
	/*
	 * Base Pi's own line for bash is "Execute bash commands (ls, grep, find,
	 * etc.)", so a model asked what is in a directory is being told where to go.
	 * This is the counter-instruction, and it sits in the same list.
	 */
	promptSnippet:
		"Read a file, or list a directory. Use it for both instead of `ls`, `cat`, `head` or `tail` in bash. A range reads part of a file: `src/app.ts:50-200`.",
	promptGuidelines: [
		"Use read, never bash, to look at files: no `cat`, `head`, `tail`, `sed -n`, `ls` or `cd dir && cat` in bash. To see several files, call read once per file in the same turn; they run in parallel. Keep bash for running programs, builds, tests and git.",
	],
	description:
		"Read text files or PNG, JPEG, GIF, or WebP images, or list a directory. Append a line range to a text file path: `src/app.ts:50-200`, `:50+150` for 150 lines from 50, `:400-` through the end, `:10-20,90-100` for several ranges, or `:raw` for text without line numbers. Reads start at the top by default. Each row starts with its line number and a tab, which are not part of the file text.",
	parameters: {
		type: "object",
		properties: {
			path: {
				type: "string",
				description:
					"File or directory, absolute or relative to the working directory, with an optional trailing selector.",
			},
		},
		required: ["path"],
	},
};

/** Bind the tool to one session's working directory, and to where it records what it showed. */
export function readToolFor(cwd: string, recorder?: ReadRecorder): HostToolRegistration {
	return {
		...READ_TOOL,
		execute: (params, _signal, context) =>
			executeReadTool(context?.cwd ?? cwd, params, Date.now(), recorder),
	};
}
