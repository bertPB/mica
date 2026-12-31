/**
 * Spend history, read straight from the transcripts.
 *
 * The turn ledger only holds turns this server ran, and only the last thousand of
 * them. Session files hold everything, including CLI sessions and helper
 * transcripts, and every assistant message in them already carries the model that
 * served it and the usage it cost. So the dashboard reads those instead.
 *
 * A finished transcript never changes, so each file is parsed once per version of
 * itself, keyed on size and mtime, and a repeat request costs a `stat`. Only the
 * newest session in each project is normally still being written.
 */
import { readdir, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { UsageHistoryResult, UsageHistoryRow } from "@mica/protocol";
import { readDeletedSessions } from "./deleted-sessions.ts";

/** Transcripts whose rows are kept. Rows per file are tiny; the cap is a safety net. */
const CACHE_LIMIT = 2_048;

/*
 * The pending read is held, not only its result, so a second request made while the
 * first is still reading (changing the range, reopening the panel, another device)
 * waits for that parse instead of starting another one of the same file.
 */
const cache = new Map<string, { key: string; rows: Promise<UsageHistoryRow[]> }>();

/** Local calendar day. Local, not UTC: a person reads "yesterday" in their own clock. */
function dayOf(timestamp: number): string {
	return new Date(timestamp).toLocaleDateString("en-CA");
}

function blank(row: Omit<UsageHistoryRow, keyof Totals>): UsageHistoryRow {
	return {
		...row,
		input: 0,
		output: 0,
		reasoning: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		messages: 0,
	};
}

type Totals = {
	input: number;
	output: number;
	reasoning: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	messages: number;
};

function add(into: UsageHistoryRow, usage: Record<string, unknown>): void {
	const n = (value: unknown): number =>
		typeof value === "number" && Number.isFinite(value) ? value : 0;
	const cost = usage.cost as Record<string, unknown> | undefined;
	into.input += n(usage.input);
	into.output += n(usage.output);
	into.reasoning += n(usage.reasoning);
	into.cacheRead += n(usage.cacheRead);
	into.cacheWrite += n(usage.cacheWrite) + n(usage.cacheWrite1h);
	into.cost += n(cost?.total);
	into.messages += 1;
}

/**
 * Whether a line can carry anything this reader uses.
 *
 * Most of a long transcript is tool output, and a single line of it can be megabytes.
 * Parsing every line to look for `usage` held a 521 MB transcript as one string plus a
 * copy split into lines, and the server peaked at 2.5 GB to total 20 rows. A substring
 * test costs nothing next to `JSON.parse`, and a line that fails it has no usage and is
 * not the header.
 */
function mayCarryRow(line: string): boolean {
	return line.includes('"usage"') || (line.length < 4096 && line.includes('"session"'));
}

/**
 * One transcript's rows, one per day and model.
 *
 * A line that will not parse is skipped rather than thrown, exactly as the session
 * reader does: a file whose last line was cut short by a crash still has every
 * entry before it. The file is streamed, so the most it holds at once is one chunk and
 * the longest line.
 */
export async function rowsForTranscript(path: string): Promise<UsageHistoryRow[]> {
	let sessionId =
		basename(path)
			.replace(/\.jsonl$/, "")
			.split("_")
			.pop() ?? basename(path);
	let cwd = "";
	const rows = new Map<string, UsageHistoryRow>();
	const take = (line: string): void => {
		if (line.length < 2 || !mayCarryRow(line)) return;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		if (entry.type === "session") {
			if (typeof entry.id === "string") sessionId = entry.id;
			if (typeof entry.cwd === "string") cwd = entry.cwd;
			return;
		}
		const message = (entry.message as Record<string, unknown> | undefined) ?? entry;
		const usage = message.usage as Record<string, unknown> | undefined;
		if (!usage) return;
		const at = Date.parse(String(entry.timestamp ?? ""));
		if (!Number.isFinite(at)) return;
		const provider = typeof message.provider === "string" ? message.provider : "unknown";
		const model = typeof message.model === "string" ? message.model : "unknown";
		const date = dayOf(at);
		const key = `${date}\u0000${provider}\u0000${model}`;
		let row = rows.get(key);
		if (!row) {
			row = blank({ date, sessionId, cwd, provider, model });
			rows.set(key, row);
		}
		add(row, usage);
	};
	try {
		const decoder = new TextDecoder();
		// Pieces of the line still being read. Only the new chunk is searched for its
		// end, so a line spanning many chunks is joined once rather than rescanned.
		let pieces: string[] = [];
		const reader = Bun.file(path).stream().getReader();
		for (let read = await reader.read(); !read.done; read = await reader.read()) {
			const text = decoder.decode(read.value, { stream: true });
			let start = 0;
			for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
				pieces.push(text.slice(start, end));
				take(pieces.join(""));
				pieces = [];
				start = end + 1;
			}
			if (start < text.length) pieces.push(text.slice(start));
		}
		pieces.push(decoder.decode());
		take(pieces.join(""));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return [];
	}
	// The header is the only place cwd and the real id appear, and it is the first
	// line, so rows made before it was seen cannot exist. Set them anyway for files
	// written by something that puts the header elsewhere.
	for (const row of rows.values()) {
		row.sessionId = sessionId;
		row.cwd = cwd;
	}
	return [...rows.values()];
}

async function cachedRows(path: string): Promise<UsageHistoryRow[]> {
	let key: string;
	try {
		const info = await stat(path);
		key = `${info.size}:${info.mtimeMs}`;
	} catch {
		return [];
	}
	const hit = cache.get(path);
	if (hit?.key === key) return hit.rows;
	const rows = rowsForTranscript(path);
	if (cache.size >= CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(path, { key, rows });
	rows.catch(() => {
		if (cache.get(path)?.rows === rows) cache.delete(path);
	});
	return rows;
}

/** Every transcript under the given session roots, root by root. They are one directory deep. */
async function transcripts(roots: readonly string[]): Promise<{ path: string; root: number }[]> {
	const paths: { path: string; root: number }[] = [];
	for (const [index, root] of roots.entries()) {
		let projects: string[];
		try {
			projects = (await readdir(root, { withFileTypes: true }))
				.filter((entry) => entry.isDirectory())
				.map((entry) => join(root, entry.name));
		} catch {
			continue;
		}
		for (const project of projects) {
			try {
				for (const name of await readdir(project)) {
					if (name.endsWith(".jsonl")) paths.push({ path: join(project, name), root: index });
				}
			} catch {
				/* A project directory that vanished mid-scan is simply not counted. */
			}
		}
	}
	return paths;
}

export type UsageHistoryOptions = {
	roots: readonly string[];
	days?: number;
	/** Session titles by id, when a caller has the store's listing to hand. */
	titles?: Map<string, string>;
	now?: number;
	deletedSessionsPath?: string;
};

/**
 * Read the history.
 *
 * Rows are merged across transcripts by day, session, and model, so a session that
 * was resumed into a second file still reads as one session. Across roots it is the
 * other way round: continuing an older conversation copies the whole transcript into
 * the writable root under the same id, so a session counts only from the first root
 * that holds it. A deleted transcript keeps the place of the root it was deleted from.
 */
export async function readUsageHistory(options: UsageHistoryOptions): Promise<UsageHistoryResult> {
	const now = options.now ?? Date.now();
	const cutoff = options.days ? dayOf(now - (options.days - 1) * 86_400_000) : undefined;
	const paths = await transcripts(options.roots);
	const merged = new Map<string, UsageHistoryRow>();
	const contributingSessions = new Set<string>();
	const batches: { rows: UsageHistoryRow[]; root: number }[] = [];
	for (const { path, root } of paths) batches.push({ rows: await cachedRows(path), root });
	if (options.deletedSessionsPath) {
		const scanned = new Set(paths.map(({ path }) => path));
		for (const record of await readDeletedSessions(options.deletedSessionsPath)) {
			if (scanned.has(record.transcript)) continue;
			const root = options.roots.findIndex((dir) =>
				record.transcript.startsWith(`${resolve(dir)}/`),
			);
			batches.push({ rows: record.rows, root: root === -1 ? options.roots.length : root });
		}
	}
	const owner = new Map<string, number>();
	for (const { rows, root } of batches) {
		for (const row of rows)
			owner.set(row.sessionId, Math.min(owner.get(row.sessionId) ?? root, root));
	}
	for (const { rows, root } of batches) {
		for (const row of rows) {
			if (cutoff !== undefined && row.date < cutoff) continue;
			if (owner.get(row.sessionId) !== root) continue;
			contributingSessions.add(row.sessionId);
			const key = `${row.date}\u0000${row.sessionId}\u0000${row.provider}\u0000${row.model}`;
			const into = merged.get(key);
			if (!into) {
				const title = options.titles?.get(row.sessionId);
				merged.set(key, { ...row, ...(title ? { title } : {}) });
				continue;
			}
			into.input += row.input;
			into.output += row.output;
			into.reasoning += row.reasoning;
			into.cacheRead += row.cacheRead;
			into.cacheWrite += row.cacheWrite;
			into.cost += row.cost;
			into.messages += row.messages;
		}
	}
	const rows = [...merged.values()].sort((left, right) =>
		left.date === right.date ? right.cost - left.cost : right.date.localeCompare(left.date),
	);
	return {
		rows,
		sessions: contributingSessions.size,
		scanned: paths.length,
		...(options.days ? { days: options.days } : {}),
		generatedAt: now,
	};
}
