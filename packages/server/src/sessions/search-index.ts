import { Database } from "bun:sqlite";
import { createReadStream, mkdirSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import {
	type FileEntry,
	parseSessionEntries,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { toChatMessage } from "@mica/agent-host/messages";
import {
	MicaError,
	type SessionExperience,
	type TranscriptSearchQuery,
	type TranscriptSearchResult,
	type TranscriptSearchState,
} from "@mica/protocol";
import { migrateReadEntries, readEntries } from "./entries.ts";

export type SearchSession = { id: string; path: string; experience?: SessionExperience };
type IndexedFile = {
	path: string;
	session_id: string;
	dev: number;
	ino: number;
	size: number;
	mtime: number;
	offset: number;
	digest: string;
	experience: SessionExperience;
};
const MAX_TOOL_RESULT_TEXT = 32 * 1024;
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function escapeSearchQuery(query: string): string {
	return query
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.map((term) => `"${term.replaceAll('"', '""')}"`)
		.join(" AND ");
}

async function digest(path: string, end: number): Promise<string> {
	const hash = new Bun.CryptoHasher("sha256");
	if (end === 0) return hash.digest("hex");
	const reader = Readable.toWeb(createReadStream(path, { start: 0, end: end - 1 })).getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			hash.update(value);
		}
	} finally {
		reader.releaseLock();
	}
	return hash.digest("hex");
}

export class TranscriptSearchIndex {
	#db?: Database;
	#state: TranscriptSearchState = { status: "idle" };
	#pending?: Promise<void>;
	#closed = false;
	#metadataValidated = false;
	parsedEntries = 0;

	constructor(
		readonly path: string,
		private readonly sessions: () => Promise<SearchSession[]>,
	) {}

	get state(): TranscriptSearchState {
		return { ...this.#state };
	}

	refresh(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (this.#pending) return this.#pending;
		this.#state = { status: "indexing", completed: 0, total: 0 };
		this.#pending = this.#refresh()
			.catch((error: unknown) => {
				this.#state = {
					status: "error",
					message: error instanceof Error ? error.message : String(error),
				};
			})
			.finally(() => {
				this.#pending = undefined;
			});
		return this.#pending;
	}

	async #open(): Promise<Database> {
		if (this.#db) return this.#db;
		mkdirSync(dirname(this.path), { recursive: true });
		const db = new Database(this.path);
		db.run("PRAGMA journal_mode = WAL");
		db.run(
			"CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, session_id TEXT NOT NULL, dev INTEGER, ino INTEGER, size INTEGER, mtime REAL, offset INTEGER, digest TEXT)",
		);
		const fileColumns = db.query<{ name: string }, []>("PRAGMA table_info(files)").all();
		if (!fileColumns.some((column) => column.name === "experience")) {
			db.run("ALTER TABLE files ADD COLUMN experience TEXT NOT NULL DEFAULT 'code'");
		}
		const columns = db.query<{ name: string }, []>("PRAGMA table_info(entries)").all();
		if (columns.length && !columns.some((column) => column.name === "role")) {
			db.run("DROP TABLE entries");
			db.run("DELETE FROM files");
			db.run("DELETE FROM published_paths");
		}
		db.run(
			"CREATE VIRTUAL TABLE IF NOT EXISTS entries USING fts5(session_id UNINDEXED, path UNINDEXED, entry_id UNINDEXED, projection UNINDEXED, text, role UNINDEXED)",
		);
		db.run(
			"CREATE TABLE IF NOT EXISTS published_paths (path TEXT NOT NULL, generation TEXT PRIMARY KEY)",
		);
		db.run("INSERT OR IGNORE INTO published_paths SELECT path, path FROM files");
		db.run("CREATE TABLE IF NOT EXISTS version (value INTEGER NOT NULL)");
		if (!db.query("SELECT value FROM version").get()) db.run("INSERT INTO version VALUES (0)");
		this.#db = db;
		return db;
	}

	async #refresh(): Promise<void> {
		const db = await this.#open();
		const sessions = await this.sessions();
		const permitted = new Map(
			sessions.map((session) => [session.path, session.experience ?? "code"]),
		);
		const files = db.query<IndexedFile, []>("SELECT * FROM files").all();
		for (const file of files) {
			if (permitted.get(file.path) !== file.experience) this.#remove(file.path);
		}
		this.#metadataValidated = true;
		this.parsedEntries = 0;
		let incomplete = 0;
		for (const [completed, session] of sessions.entries()) {
			if (this.#closed) return;
			this.#state = { status: "indexing", completed, total: sessions.length };
			if (!(await this.#index(session))) incomplete += 1;
			await pause();
		}
		this.#state = incomplete
			? { status: "indexing", completed: sessions.length - incomplete, total: sessions.length }
			: { status: "idle" };
	}

	#remove(path: string): void {
		const db = this.#db as Database;
		db.transaction(() => {
			db.run(
				"DELETE FROM entries WHERE path IN (SELECT generation FROM published_paths WHERE path = ?)",
				[path],
			);
			db.run("DELETE FROM published_paths WHERE path = ?", [path]);
			db.run("DELETE FROM files WHERE path = ?", [path]);
			db.run("UPDATE version SET value = value + 1");
		})();
	}

	async #index(session: SearchSession): Promise<boolean> {
		const db = this.#db as Database;
		const experience = session.experience ?? "code";
		let info: Awaited<ReturnType<typeof stat>>;
		try {
			info = await stat(session.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			this.#remove(session.path);
			return true;
		}
		const previous = db
			.query<IndexedFile, [string]>("SELECT * FROM files WHERE path = ?")
			.get(session.path);
		if (
			previous &&
			previous.session_id === session.id &&
			previous.experience === experience &&
			previous.dev === info.dev &&
			previous.ino === info.ino &&
			previous.size === info.size &&
			previous.mtime === info.mtimeMs
		)
			return true;
		let offset = 0;
		const headerReader = Bun.file(session.path).stream().getReader();
		const headerDecoder = new TextDecoder();
		let headerText = "";
		let header: Extract<FileEntry, { type: "session" }> | undefined;
		try {
			while (!header) {
				const chunk = await headerReader.read();
				headerText += headerDecoder.decode(chunk.value, { stream: !chunk.done });
				const newline = headerText.lastIndexOf("\n");
				if (newline >= 0 || chunk.done) {
					header = parseSessionEntries(chunk.done ? headerText : headerText.slice(0, newline)).find(
						(entry) => entry.type === "session",
					);
					headerText = headerText.slice(newline + 1);
				}
				if (chunk.done) break;
			}
		} finally {
			await headerReader.cancel();
			headerReader.releaseLock();
		}
		const legacy = (header?.version ?? 1) < 2;
		if (
			previous &&
			previous.size >= 0 &&
			previous.session_id === session.id &&
			previous.experience === experience &&
			previous.dev === info.dev &&
			previous.ino === info.ino &&
			info.size >= previous.size &&
			!legacy &&
			(await digest(session.path, previous.offset)) === previous.digest
		)
			offset = previous.offset;
		const generation = crypto.randomUUID();
		const migratedLegacy = legacy ? await readEntries(session.path) : undefined;
		let legacyOrdinal = 0;
		const insert = db.prepare(
			"INSERT INTO entries(session_id, path, entry_id, projection, text, role) VALUES (?, ?, ?, ?, ?, ?)",
		);
		let batch: Array<[string, string, string, number, string, string]> = [];
		let batchBytes = 0;
		let batchStarted = performance.now();
		const flush = async () => {
			let written = 0;
			while (written < batch.length) {
				const started = performance.now();
				db.transaction(() => {
					do {
						insert.run(...(batch[written++] as (typeof batch)[number]));
					} while (written < batch.length && performance.now() - started < 8);
				})();
				await pause();
			}
			batch = [];
			batchBytes = 0;
			batchStarted = performance.now();
		};
		const reader = Readable.toWeb(
			createReadStream(session.path, { start: offset, end: Math.max(0, info.size - 1) }),
		).getReader();
		const decoder = new TextDecoder();
		let remainder = "";
		let end = offset;
		try {
			let ended = false;
			while (!ended) {
				const chunk = await reader.read();
				ended = chunk.done;
				remainder += decoder.decode(chunk.value, { stream: !ended });
				while (remainder.length > 0) {
					const newline = remainder.indexOf("\n");
					if (newline < 0 && !ended) break;
					const line = newline < 0 ? remainder : remainder.slice(0, newline);
					const raw = parseSessionEntries(line)[0];
					const entry = migratedLegacy
						? raw && migratedLegacy[legacyOrdinal++]
						: migrateReadEntries([
								...(header ? [structuredClone(header)] : []),
								...(raw ? [raw] : []),
							]).find((candidate) => candidate.type !== "session");
					if (newline < 0 && !raw) break;
					end += Buffer.byteLength(line) + (newline < 0 ? 0 : 1);
					remainder = newline < 0 ? "" : remainder.slice(newline + 1);
					this.parsedEntries += 1;
					if (entry && (entry.type === "message" || entry.type === "compaction")) {
						for (const [projection, message] of sessionEntryToContextMessages(entry).entries()) {
							const mapped = toChatMessage(message, projection);
							if (!mapped) continue;
							if (
								experience === "chat" &&
								(entry.type === "compaction" ||
									(mapped.role !== "user" && mapped.role !== "assistant"))
							)
								continue;
							const text = (
								entry.type === "compaction"
									? entry.summary
									: [
											...mapped.content.flatMap((part) => {
												if (part.type === "text") return [part.text];
												if (experience !== "chat" && part.type === "thinking")
													return [part.thinking];
												return [];
											}),
											...(mapped.role === "assistant" && mapped.errorMessage
												? [mapped.errorMessage]
												: []),
										].join("\n")
							).slice(0, mapped.role === "toolResult" ? MAX_TOOL_RESULT_TEXT : undefined);
							if (text.trim()) {
								batch.push([session.id, generation, entry.id, projection, text, mapped.role]);
								batchBytes += Buffer.byteLength(text);
								if (batchBytes >= 64 * 1024 || performance.now() - batchStarted >= 8) {
									await flush();
								}
							}
						}
					}
					if (performance.now() - batchStarted >= 8) {
						await flush();
					}
				}
			}
			await flush();
		} finally {
			reader.releaseLock();
			insert.finalize();
		}
		const fingerprint = await digest(session.path, end);
		const after = await stat(session.path);
		if (
			after.dev !== info.dev ||
			after.ino !== info.ino ||
			after.size < info.size ||
			(after.size === info.size && after.mtimeMs !== info.mtimeMs)
		) {
			db.run("DELETE FROM entries WHERE path = ?", [generation]);
			return false;
		}
		db.transaction(() => {
			if (offset === 0) this.#remove(session.path);
			db.run("INSERT INTO published_paths VALUES (?, ?)", [session.path, generation]);
			db.run("INSERT OR REPLACE INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
				session.path,
				session.id,
				info.dev,
				info.ino,
				info.size,
				info.mtimeMs,
				end,
				fingerprint,
				experience,
			]);
			db.run("UPDATE version SET value = value + 1");
		})();
		return true;
	}

	async query(options: TranscriptSearchQuery): Promise<TranscriptSearchResult> {
		if (!this.#metadataValidated) {
			return {
				state:
					this.#state.status === "indexing"
						? this.state
						: { status: "indexing", completed: 0, total: 0 },
				hits: [],
				cursor: null,
			};
		}
		const db = await this.#open();
		if (this.#state.status !== "idle" && options.cursor)
			throw new MicaError("stale_cursor", "Search index is updating. Repeat the query.");
		if (this.#state.status === "error") return { state: this.state, hits: [], cursor: null };
		const version = (
			db.query<{ value: number }, []>("SELECT value FROM version").get() as { value: number }
		).value;
		if (options.cursor && options.cursor.version !== version)
			throw new MicaError("stale_cursor", "Search index changed. Repeat the query.");
		const match = escapeSearchQuery(options.query.slice(0, 512));
		if (!match) return { state: this.state, hits: [], cursor: null };
		const limit = Math.min(50, Math.max(1, options.limit ?? 20));
		const rows = db
			.query<
				{
					rowid: number;
					session_id: string;
					entry_id: string;
					projection: number;
					role: "user" | "assistant" | "toolResult" | "custom";
					match_count: number;
				},
				[string, string | null, string | null, number, number]
			>(
				`WITH matches AS MATERIALIZED (
					SELECT rowid, session_id, entry_id, projection, role, bm25(entries) AS score
					FROM entries WHERE entries MATCH ?
					AND path IN (SELECT generation FROM published_paths)
					AND (? IS NULL OR session_id = ?)
				), ranked AS (
					SELECT *, count(*) OVER (PARTITION BY session_id) AS match_count,
						row_number() OVER (PARTITION BY session_id ORDER BY role = 'toolResult', score, rowid) AS position
					FROM matches
				)
				SELECT * FROM ranked ${options.sessionId ? "" : "WHERE position = 1"}
				ORDER BY role = 'toolResult', score, rowid LIMIT ? OFFSET ?`,
			)
			.all(
				match,
				options.sessionId ?? null,
				options.sessionId ?? null,
				limit + 1,
				options.cursor?.after ?? 0,
			);
		const page = rows.slice(0, limit);
		// snippet() is the costly part of a match, so only the rows shown pay for it.
		const snippets = new Map(
			db
				.query<{ rowid: number; snippet: string }, [string, ...number[]]>(
					`SELECT rowid, snippet(entries, 4, '', '', '…', 48) AS snippet FROM entries WHERE entries MATCH ? AND rowid IN (${page.map(() => "?").join(",")})`,
				)
				.all(match, ...page.map((row) => row.rowid))
				.map((row) => [row.rowid, row.snippet]),
		);
		return {
			state: this.state,
			hits: page.map((row) => ({
				anchor: { sessionId: row.session_id, entryId: row.entry_id, projection: row.projection },
				snippet: (snippets.get(row.rowid) ?? "").slice(0, 512),
				role: row.role,
				...(options.sessionId ? {} : { matchCount: row.match_count }),
			})),
			cursor:
				this.#state.status === "idle" && rows.length > limit
					? { version, after: (options.cursor?.after ?? 0) + limit }
					: null,
		};
	}

	async removeSession(sessionId: string): Promise<void> {
		await this.#pending;
		const db = await this.#open();
		for (const file of db
			.query<IndexedFile, [string]>("SELECT * FROM files WHERE session_id = ?")
			.all(sessionId))
			this.#remove(file.path);
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#pending;
		this.#db?.close();
		this.#db = undefined;
	}
}
