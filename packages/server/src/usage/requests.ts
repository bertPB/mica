import { createReadStream } from "node:fs";
import { appendFile, mkdir, open, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
	aggregateRequestUsage,
	type RequestUsageRecord,
	RequestUsageRecordSchema,
	type RootUsageAggregate,
	RootUsageAggregateSchema,
} from "@mica/protocol";

export const REQUEST_DETAIL_LIMIT = 256;
/** Rows turned into text between two turns of the event loop during a rewrite. */
const REWRITE_CHUNK_ROWS = 2_000;
type StoredRow =
	| RequestUsageRecord
	| { type: "aggregate"; aggregate: RootUsageAggregate }
	| { type: "dedup"; requestId: string; rootSessionId?: string }
	| { type: "deleted"; rootSessionId: string };

function hasUsage(record: RequestUsageRecord): boolean {
	return record.tokens !== undefined || record.cost !== undefined;
}

export class RequestUsageStore {
	readonly path: string;
	#writes: Promise<unknown> = Promise.resolve();
	#loading: Promise<void> | undefined;
	#ids = new Map<string, string | undefined>();
	#retired = new Map<string, RootUsageAggregate>();
	#recent = new Map<string, RequestUsageRecord>();
	/** Ids in `#recent` whose usage is known, oldest first. Only these count towards the limit. */
	#withUsage = new Set<string>();
	#deleted = new Set<string>();
	#journalDetails = 0;
	#rewrites: Promise<unknown> = Promise.resolve();
	/** Lines added to the old file since a running rewrite took its snapshot. */
	#sinceSnapshot: string[] | undefined;

	constructor(options: { agentDir: string }) {
		this.path = join(options.agentDir, "mica", "usage", "requests.jsonl");
	}

	append(record: RequestUsageRecord): Promise<boolean> {
		const next = this.#writes.then(async () => {
			await this.#load();
			const parsed = RequestUsageRecordSchema.parse(record);
			if (this.#deleted.has(parsed.rootSessionId)) return false;
			if (this.#settles(parsed)) {
				await this.#appendRow(parsed);
				this.#remember(parsed);
				return true;
			}
			if (this.#ids.has(parsed.requestId)) {
				if (this.#ids.get(parsed.requestId) === undefined)
					this.#ids.set(parsed.requestId, parsed.rootSessionId);
				return false;
			}
			await mkdir(dirname(this.path), { recursive: true });
			await this.#appendRow(parsed);
			this.#remember(parsed);
			this.#journalDetails++;
			// Requests without usage are never retired, so only rows a rewrite would drop count.
			const droppable = this.#journalDetails - this.#recent.size;
			if (droppable >= REQUEST_DETAIL_LIMIT && !this.#sinceSnapshot)
				this.#compact().catch((error) => console.error("Could not rewrite request usage", error));
			return true;
		});
		this.#writes = next.catch(() => undefined);
		return next;
	}

	deleteSession(rootSessionId: string, recoveredIds: readonly string[] = []): Promise<void> {
		const next = this.#writes.then(async () => {
			await this.#load();
			this.#deleted.add(rootSessionId);
			for (const [id, owner] of this.#ids) if (owner === rootSessionId) this.#ids.delete(id);
			for (const id of recoveredIds) {
				if (this.#ids.get(id) === undefined) this.#ids.delete(id);
			}
			for (const [id, record] of this.#recent) {
				if (record.rootSessionId !== rootSessionId) continue;
				this.#retire(record);
				this.#recent.delete(id);
				this.#withUsage.delete(id);
			}
			await mkdir(dirname(this.path), { recursive: true });
		});
		this.#writes = next.catch(() => undefined);
		return next.then(() => this.#compact());
	}

	async readRootAggregate(rootSessionId: string): Promise<RootUsageAggregate> {
		await this.#writes;
		await this.#load();
		return aggregateRequestUsage(
			rootSessionId,
			[...this.#recent.values()],
			this.#retired.get(rootSessionId),
		);
	}

	async read(rootSessionId: string): Promise<RequestUsageRecord[]> {
		await this.#writes;
		await this.#load();
		return [...this.#recent.values()]
			.filter((record) => record.rootSessionId === rootSessionId)
			.map((record) => structuredClone(record));
	}

	#load(): Promise<void> {
		if (this.#loading) return this.#loading;
		this.#loading = (async () => {
			for await (const row of this.#rows()) {
				if (!("type" in row)) {
					this.#remember(row);
					this.#journalDetails++;
				} else if (row.type === "aggregate")
					this.#retired.set(row.aggregate.rootSessionId, row.aggregate);
				else if (row.type === "deleted") this.#deleted.add(row.rootSessionId);
				else this.#ids.set(row.requestId, row.rootSessionId);
			}
			// Older compacted ids lacked ownership. A single-root journal is unambiguous;
			// multi-root legacy child ids stay protected rather than guessed at.
			const roots = new Set([
				...this.#retired.keys(),
				...[...this.#recent.values()].map((record) => record.rootSessionId),
			]);
			for (const [id, owner] of this.#ids) {
				if (owner !== undefined) continue;
				const prefix = id.slice(0, id.indexOf(":"));
				this.#ids.set(
					id,
					roots.has(prefix) ? prefix : roots.size === 1 ? [...roots][0] : undefined,
				);
			}
		})();
		return this.#loading;
	}

	/** Whether this is the usage of a request that is stored without any. */
	#settles(record: RequestUsageRecord): boolean {
		const previous = this.#recent.get(record.requestId);
		return (
			previous !== undefined &&
			!hasUsage(previous) &&
			previous.rootSessionId === record.rootSessionId &&
			hasUsage(record)
		);
	}

	#remember(record: RequestUsageRecord): void {
		if (this.#ids.has(record.requestId)) {
			if (!this.#settles(record)) return;
		} else this.#ids.set(record.requestId, record.rootSessionId);
		this.#recent.set(record.requestId, record);
		if (!hasUsage(record)) return;
		this.#withUsage.add(record.requestId);
		if (this.#withUsage.size <= REQUEST_DETAIL_LIMIT) return;
		const [id = ""] = this.#withUsage;
		const oldest = this.#recent.get(id);
		if (!oldest) return;
		this.#retire(oldest);
		this.#recent.delete(id);
		this.#withUsage.delete(id);
	}

	#retire(record: RequestUsageRecord): void {
		this.#retired.set(
			record.rootSessionId,
			aggregateRequestUsage(
				record.rootSessionId,
				[record],
				this.#retired.get(record.rootSessionId),
			),
		);
	}

	async *#rows(): AsyncGenerator<StoredRow> {
		const stream = createReadStream(this.path, { encoding: "utf8" });
		const lines = createInterface({ input: stream, crlfDelay: Infinity });
		try {
			for await (const line of lines) {
				try {
					const value = JSON.parse(line);
					if (value.type === "aggregate") {
						const parsed = RootUsageAggregateSchema.safeParse(value.aggregate);
						if (parsed.success) yield { type: "aggregate", aggregate: parsed.data };
					} else if (value.type === "dedup" && typeof value.requestId === "string") yield value;
					else if (value.type === "deleted" && typeof value.rootSessionId === "string") yield value;
					else {
						const parsed = RequestUsageRecordSchema.safeParse(value);
						if (parsed.success) yield parsed.data;
					}
				} catch {}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		} finally {
			lines.close();
			stream.destroy();
		}
	}

	async #appendRow(record: RequestUsageRecord): Promise<void> {
		const line = `\n${JSON.stringify(record)}\n`;
		await appendFile(this.path, line, "utf8");
		this.#sinceSnapshot?.push(line);
	}

	#compact(): Promise<void> {
		const next = this.#rewrites.then(() => this.#rewrite());
		this.#rewrites = next.catch(() => undefined);
		return next;
	}

	/*
	 * Model requests wait for `#writes`, so the long part runs outside it. Appends meanwhile go
	 * to the old file, which stays complete, and are copied over just before the swap.
	 */
	async #rewrite(): Promise<void> {
		const added: string[] = [];
		this.#sinceSnapshot = added;
		// Transcript recovery has no age cutoff. Deletion ends that window, while
		// aggregates remain history and a tombstone rejects late delivery without ids.
		const rows: StoredRow[] = [];
		for (const [requestId, rootSessionId] of this.#ids)
			if (!this.#recent.has(requestId)) rows.push({ type: "dedup", requestId, rootSessionId });
		for (const rootSessionId of this.#deleted) rows.push({ type: "deleted", rootSessionId });
		for (const aggregate of this.#retired.values()) rows.push({ type: "aggregate", aggregate });
		for (const record of this.#recent.values()) rows.push(record);
		this.#journalDetails = this.#recent.size;
		const temporary = `${this.path}.tmp`;
		try {
			const file = await open(temporary, "w");
			try {
				for (let start = 0; start < rows.length; start += REWRITE_CHUNK_ROWS) {
					const chunk = rows.slice(start, start + REWRITE_CHUNK_ROWS);
					await file.appendFile(chunk.map((row) => `${JSON.stringify(row)}\n`).join(""), "utf8");
				}
				// Otherwise the rename flushes the whole file while requests wait for it.
				await file.sync();
			} finally {
				await file.close();
			}
			const swap = this.#writes.then(async () => {
				if (added.length > 0) await appendFile(temporary, added.join(""), "utf8");
				await rename(temporary, this.path);
			});
			this.#writes = swap.catch(() => undefined);
			await swap;
		} finally {
			this.#sinceSnapshot = undefined;
		}
	}
}
