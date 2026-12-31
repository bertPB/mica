/**
 * Take a quota reading now and then, so there is a series to compare tokens against.
 *
 * The provider only ever answers with what the account has used at this moment, so a
 * history has to be built by asking repeatedly. Every reading costs a request to the
 * provider, which is why this asks only when a turn has actually finished since the
 * last one: a server left open overnight should cost nothing.
 *
 * A failed read writes nothing. A gap in the series says the reading is unknown,
 * where repeating the previous value would claim the account had not moved.
 */
import type { DiagnosticLogger } from "../logging.ts";
import type { ProviderQuota } from "./quota.ts";
import type { QuotaSampleStore } from "./quota-samples.ts";

/**
 * How often a reading is taken, when anything has happened.
 *
 * Ten minutes brackets individual turns closely enough during active work to be worth
 * joining, while leaving weeks of readings inside the store's bound.
 */
const DEFAULT_SAMPLE_INTERVAL_MS = 10 * 60 * 1000;

export type QuotaSamplerOptions = {
	quota: Pick<ProviderQuota, "read" | "invalidate">;
	store: Pick<QuotaSampleStore, "append">;
	/** Milliseconds between readings. */
	intervalMs?: number;
	clock?: () => number;
	diagnostics?: DiagnosticLogger;
};

export class QuotaSampler {
	readonly #options: QuotaSamplerOptions;
	readonly #intervalMs: number;
	readonly #clock: () => number;
	#timer: ReturnType<typeof setInterval> | null = null;
	/**
	 * When a turn last ended, as told by the supervisor.
	 *
	 * Compared against the last reading rather than counted, because what matters is
	 * whether anything has happened since, not how much.
	 */
	#lastTurnEndedAt: number | undefined;
	#lastSampledAt: number | undefined;
	#sampling = false;

	constructor(options: QuotaSamplerOptions) {
		this.#options = options;
		this.#intervalMs = Math.max(1_000, options.intervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS);
		this.#clock = options.clock ?? Date.now;
	}

	start(): void {
		if (this.#timer) return;
		this.#timer = setInterval(() => void this.sampleIfDue(), this.#intervalMs);
		// Never hold the process open for this.
		this.#timer.unref?.();
	}

	stop(): void {
		if (this.#timer) clearInterval(this.#timer);
		this.#timer = null;
	}

	/** Told by the supervisor whenever a turn finishes, which is what makes a reading worth taking. */
	noteTurnEnded(): void {
		this.#lastTurnEndedAt = this.#clock();
	}

	/**
	 * Take a reading, unless nothing has happened since the last one.
	 *
	 * Public so a test can drive it without a timer, and so the first reading can be
	 * taken as soon as a turn ends rather than up to a whole interval later.
	 */
	async sampleIfDue(): Promise<void> {
		if (this.#sampling) return;
		const lastTurn = this.#lastTurnEndedAt;
		if (lastTurn === undefined) return;
		const lastSample = this.#lastSampledAt;
		if (lastSample !== undefined && lastTurn <= lastSample) return;

		this.#sampling = true;
		try {
			/*
			 * Discarded first, because a reading served from the panel's cache would
			 * describe a moment that has already passed and be written down as this one.
			 * The fresh answer warms that cache in turn, so the panel gains rather than
			 * loses by this.
			 */
			this.#options.quota.invalidate();
			const reports = await this.#options.quota.read();
			const at = this.#clock();
			for (const report of reports) {
				await this.#options.store.append({
					at,
					provider: report.provider,
					limits: report.limits.map((limit) => ({
						id: limit.id,
						label: limit.label,
						...(limit.amount.usedFraction === undefined
							? {}
							: { usedFraction: limit.amount.usedFraction }),
						...(limit.window?.resetsAt === undefined ? {} : { resetsAt: limit.window.resetsAt }),
					})),
				});
			}
			/*
			 * Marked only when something was written. A provider that answered with
			 * nothing leaves the next tick free to try again, rather than waiting for
			 * another turn to end first.
			 */
			if (reports.length > 0) this.#lastSampledAt = at;
		} catch (error) {
			this.#options.diagnostics?.debug("quota.sample.failed", {
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		} finally {
			this.#sampling = false;
		}
	}
}
