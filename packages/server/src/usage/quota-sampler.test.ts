import { describe, expect, test } from "bun:test";
import type { QuotaSample, UsageReport } from "@mica/protocol";
import { QuotaSampler } from "./quota-sampler.ts";

function report(usedFraction: number): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: 0,
		limits: [
			{
				id: "five_hour",
				label: "Session",
				scope: { provider: "anthropic" },
				window: { id: "5h", label: "5 hours", resetsAt: 9_000 },
				amount: { unit: "percent", usedFraction },
			},
		],
	};
}

function harness(options: { reports?: () => UsageReport[]; fail?: boolean } = {}): {
	sampler: QuotaSampler;
	written: QuotaSample[];
	reads: number;
	invalidations: number;
	advance: (ms: number) => void;
	counts: () => { reads: number; invalidations: number };
} {
	let now = 1_000;
	let reads = 0;
	let invalidations = 0;
	const written: QuotaSample[] = [];
	const sampler = new QuotaSampler({
		clock: () => now,
		quota: {
			invalidate: () => {
				invalidations += 1;
			},
			read: async () => {
				reads += 1;
				if (options.fail) throw new Error("provider is unreachable");
				return options.reports?.() ?? [report(0.2)];
			},
		},
		store: {
			append: async (entry) => {
				written.push(entry);
			},
		},
	});
	return {
		sampler,
		written,
		reads,
		invalidations,
		advance: (ms: number) => {
			now += ms;
		},
		counts: () => ({ reads, invalidations }),
	};
}

describe("QuotaSampler", () => {
	/*
	 * The whole reason for the skip. Every reading costs a request to the provider, so a
	 * server left open overnight with nothing running must cost nothing.
	 */
	test("takes no reading when no turn has finished", async () => {
		const h = harness();

		await h.sampler.sampleIfDue();

		expect(h.counts().reads).toBe(0);
		expect(h.written).toEqual([]);
	});

	test("takes one reading after a turn, and not a second until another turn", async () => {
		const h = harness();

		h.sampler.noteTurnEnded();
		await h.sampler.sampleIfDue();
		h.advance(60_000);
		await h.sampler.sampleIfDue();

		expect(h.counts().reads).toBe(1);
		expect(h.written).toHaveLength(1);

		h.sampler.noteTurnEnded();
		await h.sampler.sampleIfDue();

		expect(h.counts().reads).toBe(2);
		expect(h.written).toHaveLength(2);
	});

	test("discards the held answer first, so a reading is of this moment", async () => {
		const h = harness();

		h.sampler.noteTurnEnded();
		await h.sampler.sampleIfDue();

		expect(h.counts().invalidations).toBe(1);
	});

	test("writes the fraction and the reset the provider gave", async () => {
		const h = harness();

		h.sampler.noteTurnEnded();
		await h.sampler.sampleIfDue();

		expect(h.written[0]).toEqual({
			at: 1_000,
			provider: "anthropic",
			limits: [{ id: "five_hour", label: "Session", usedFraction: 0.2, resetsAt: 9_000 }],
		});
	});

	/*
	 * A gap says the reading is unknown. Repeating the previous value would claim the
	 * account had not moved, which is the one thing a series must never invent.
	 */
	test("writes nothing when the provider cannot be read, and tries again next tick", async () => {
		const h = harness({ fail: true });

		h.sampler.noteTurnEnded();
		await h.sampler.sampleIfDue();

		expect(h.written).toEqual([]);

		await h.sampler.sampleIfDue();
		expect(h.counts().reads).toBe(2);
	});

	test("leaves the next tick free when a provider answered with nothing", async () => {
		const h = harness({ reports: () => [] });

		h.sampler.noteTurnEnded();
		await h.sampler.sampleIfDue();
		await h.sampler.sampleIfDue();

		expect(h.counts().reads).toBe(2);
		expect(h.written).toEqual([]);
	});

	test("stopping is safe before starting and twice over", () => {
		const h = harness();

		expect(() => {
			h.sampler.stop();
			h.sampler.start();
			h.sampler.start();
			h.sampler.stop();
			h.sampler.stop();
		}).not.toThrow();
	});
});
