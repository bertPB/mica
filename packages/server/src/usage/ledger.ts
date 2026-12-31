/**
 * Where finished turns are written down.
 *
 * One JSON record per line, appended. A turn ends far more often than the ledger is
 * read, so appending one line beats rewriting a whole JSON array every time.
 *
 * The file is capped. It is rewritten down to `maxRecords` once it holds twice that
 * many, so a long-lived server keeps a bounded file and pays for the rewrite once per
 * `maxRecords` turns instead of on every turn.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MicaError, type TurnUsageRecord, TurnUsageRecordSchema } from "@mica/protocol";

/**
 * A thousand records is enough to study a week of work and still leaves the file
 * small enough to read into memory in one go.
 */
export const DEFAULT_MAX_TURN_RECORDS = 1_000;

/**
 * Fields written by the removed provider-quota sampler.
 *
 * Old ledger lines are still useful. Strip only these fields before validating so a
 * quota removal cannot make a user's existing turn history unreadable.
 */
const LEGACY_QUOTA_FIELDS: Record<string, true> = {
	scope: true,
	quota: true,
	overlappedSessionIds: true,
	isolated: true,
};

export type TurnUsageLedgerOptions = {
	agentDir: string;
	/** Records kept after a rewrite. The file holds at most twice this many. */
	maxRecords?: number;
};

export type TurnUsageQuery = {
	sessionId?: string;
	limit?: number;
};

export class TurnUsageLedger {
	readonly path: string;
	readonly #maxRecords: number;
	/** What the file looks like now, or null before it has been surveyed. */
	#shape: { lines: number; terminated: boolean } | null = null;
	/** Serializes writers so an append cannot land in the middle of a rewrite. */
	#writes: Promise<unknown> = Promise.resolve();

	constructor(options: TurnUsageLedgerOptions) {
		this.path = join(options.agentDir, "mica", "usage", "turns.jsonl");
		this.#maxRecords = Math.max(1, options.maxRecords ?? DEFAULT_MAX_TURN_RECORDS);
	}

	/**
	 * Add one record.
	 *
	 * A crash part way through the previous append leaves a final line with no newline
	 * on the end. Writing straight after it would glue the two together and lose both,
	 * so the torn line is closed off first. It stays in the file as a line that does
	 * not parse, and the next rewrite removes it.
	 */
	async append(record: TurnUsageRecord): Promise<void> {
		await this.#write(async () => {
			const shape = this.#shape ?? (await this.#survey());
			await mkdir(dirname(this.path), { recursive: true });
			try {
				const opening = shape.terminated ? "" : "\n";
				await appendFile(this.path, `${opening}${JSON.stringify(record)}\n`, "utf8");
			} catch (error) {
				throw new MicaError("internal", "could not write the turn usage ledger", {
					cause: error,
				});
			}
			this.#shape = { lines: shape.lines + (shape.terminated ? 1 : 2), terminated: true };
			if (this.#shape.lines >= this.#maxRecords * 2) await this.#rewrite();
		});
	}

	/**
	 * Read records, newest first.
	 *
	 * Deliberately not behind the write lock. A rewrite swaps the file by rename, so a
	 * reader sees either the whole old file or the whole new one, and a half-written
	 * final line is dropped by the parser below.
	 */
	async read(query: TurnUsageQuery = {}): Promise<TurnUsageRecord[]> {
		const all = await this.#readAll();
		const matching =
			query.sessionId === undefined
				? all
				: all.filter((record) => record.sessionId === query.sessionId);
		matching.reverse();
		return query.limit === undefined ? matching : matching.slice(0, query.limit);
	}

	/**
	 * Parse the whole file, skipping any line that does not read back.
	 *
	 * A crash part way through an append leaves a torn final line. One torn line must
	 * not hide every good record behind it, so a bad line is dropped rather than raised.
	 */
	async #readAll(): Promise<TurnUsageRecord[]> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new MicaError("internal", "could not read the turn usage ledger", {
				cause: error,
			});
		}
		const records: TurnUsageRecord[] = [];
		for (const line of raw.split("\n")) {
			if (line.length === 0) continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				continue;
			}
			const parsed = TurnUsageRecordSchema.safeParse(stripLegacyQuota(value));
			if (parsed.success) records.push(parsed.data);
		}
		return records;
	}

	/** Count the whole lines on disk, and say whether the last one was finished. */
	async #survey(): Promise<{ lines: number; terminated: boolean }> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return { lines: 0, terminated: true };
			}
			throw new MicaError("internal", "could not read the turn usage ledger", {
				cause: error,
			});
		}
		let lines = 0;
		let index = raw.indexOf("\n");
		while (index >= 0) {
			lines += 1;
			index = raw.indexOf("\n", index + 1);
		}
		return { lines, terminated: raw.length === 0 || raw.endsWith("\n") };
	}

	/** Keep the newest records and drop the rest, swapping the file in one rename. */
	async #rewrite(): Promise<void> {
		const kept = (await this.#readAll()).slice(-this.#maxRecords);
		const temp = `${this.path}.${randomUUID()}.tmp`;
		try {
			await Bun.write(temp, kept.map((record) => `${JSON.stringify(record)}\n`).join(""));
			await rename(temp, this.path);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => undefined);
			throw new MicaError("internal", "could not trim the turn usage ledger", {
				cause: error,
			});
		}
		this.#shape = { lines: kept.length, terminated: true };
	}

	#write<T>(work: () => Promise<T>): Promise<T> {
		const next = this.#writes.then(work, work);
		// Keep the chain alive after a failed write, and never leave it unhandled.
		this.#writes = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
}

function stripLegacyQuota(value: unknown): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	return Object.fromEntries(
		Object.entries(value).filter(([key]) => LEGACY_QUOTA_FIELDS[key] !== true),
	);
}
