/**
 * A series of quota readings, kept so tokens can be put beside them.
 *
 * The provider reports what the whole subscription has used, as a fraction, right
 * now. One reading answers "can I keep going". A series of them, joined to the turn
 * ledger by time, is the only sound way to ask what a turn of some shape costs
 * against a plan: the counter is account-wide, so a single before-and-after around
 * one turn credits that turn with everything else that happened in the window.
 *
 * Deliberately the same shape as `TurnUsageLedger`, down to the torn-line handling,
 * because the two files are read together and a reader should not have to hold two
 * sets of rules. Kept apart from that ledger rather than folded into the turn record:
 * a reading belongs to the account and a turn record belongs to a turn, and writing
 * one onto the other would make every turn claim a number that was never about it.
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MicaError, type QuotaSample, QuotaSampleSchema } from "@mica/protocol";

/**
 * Readings kept after a trim.
 *
 * At the sampler's own cadence, and with its skip-while-idle rule, this is weeks of
 * ordinary use. It is deliberately of the same order as the turn ledger's thousand
 * records, because a reading whose turns have aged out can no longer be joined to
 * anything.
 */
const DEFAULT_MAX_SAMPLES = 2_000;

export type QuotaSampleStoreOptions = {
	agentDir: string;
	/** Readings kept after a rewrite. The file holds at most twice this many. */
	maxSamples?: number;
};

export type QuotaSampleQuery = {
	/** Oldest reading to return, as a millisecond timestamp. */
	since?: number;
};

export class QuotaSampleStore {
	readonly path: string;
	readonly #maxSamples: number;
	/** What the file looks like now, or null before it has been surveyed. */
	#shape: { lines: number; terminated: boolean } | null = null;
	/** Serializes writers so an append cannot land in the middle of a rewrite. */
	#writes: Promise<unknown> = Promise.resolve();

	constructor(options: QuotaSampleStoreOptions) {
		this.path = join(options.agentDir, "mica", "usage", "quota-samples.jsonl");
		this.#maxSamples = Math.max(1, options.maxSamples ?? DEFAULT_MAX_SAMPLES);
	}

	/**
	 * Add one reading.
	 *
	 * A crash part way through the previous append leaves a final line with no newline
	 * on the end. Writing straight after it would glue the two together and lose both,
	 * so the torn line is closed off first. It stays as a line that does not parse, and
	 * the next rewrite removes it.
	 */
	async append(sample: QuotaSample): Promise<void> {
		await this.#write(async () => {
			const shape = this.#shape ?? (await this.#survey());
			await mkdir(dirname(this.path), { recursive: true });
			try {
				const opening = shape.terminated ? "" : "\n";
				await appendFile(this.path, `${opening}${JSON.stringify(sample)}\n`, "utf8");
			} catch (error) {
				throw new MicaError("internal", "could not write the quota sample store", {
					cause: error,
				});
			}
			this.#shape = { lines: shape.lines + (shape.terminated ? 1 : 2), terminated: true };
			if (this.#shape.lines >= this.#maxSamples * 2) await this.#rewrite();
		});
	}

	/**
	 * Read the series, oldest first.
	 *
	 * Oldest first because that is the order a series is walked in, unlike the turn
	 * ledger which answers newest first for a list.
	 *
	 * Not behind the write lock. A rewrite swaps the file by rename, so a reader sees
	 * either the whole old file or the whole new one.
	 */
	async read(query: QuotaSampleQuery = {}): Promise<QuotaSample[]> {
		const all = await this.#readAll();
		const since = query.since;
		return since === undefined ? all : all.filter((sample) => sample.at >= since);
	}

	/** Parse the whole file, skipping any line that does not read back. */
	async #readAll(): Promise<QuotaSample[]> {
		let raw: string;
		try {
			raw = await readFile(this.path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new MicaError("internal", "could not read the quota sample store", {
				cause: error,
			});
		}
		const samples: QuotaSample[] = [];
		for (const line of raw.split("\n")) {
			if (line.length === 0) continue;
			let value: unknown;
			try {
				value = JSON.parse(line);
			} catch {
				continue;
			}
			const parsed = QuotaSampleSchema.safeParse(value);
			if (parsed.success) samples.push(parsed.data);
		}
		/*
		 * Sorted rather than trusted. Appends are serialized so the file is written in
		 * order, but a clock that steps backwards would put a reading out of place, and
		 * every interval built downstream assumes the series only moves forwards.
		 */
		samples.sort((left, right) => left.at - right.at);
		return samples;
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
			throw new MicaError("internal", "could not read the quota sample store", {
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

	/** Keep the newest readings and drop the rest, swapping the file in one rename. */
	async #rewrite(): Promise<void> {
		const kept = (await this.#readAll()).slice(-this.#maxSamples);
		const temp = `${this.path}.${randomUUID()}.tmp`;
		try {
			await Bun.write(temp, kept.map((sample) => `${JSON.stringify(sample)}\n`).join(""));
			await rename(temp, this.path);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => undefined);
			throw new MicaError("internal", "could not trim the quota sample store", {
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
