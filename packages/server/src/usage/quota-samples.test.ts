import { describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { QuotaSample } from "@mica/protocol";
import { QuotaSampleStore } from "./quota-samples.ts";

function sample(at: number, usedFraction?: number): QuotaSample {
	return {
		at,
		provider: "anthropic",
		limits: [
			{
				id: "five_hour",
				label: "Session",
				...(usedFraction === undefined ? {} : { usedFraction }),
				resetsAt: at + 5 * 60 * 60 * 1000,
			},
		],
	};
}

async function withStore<T>(
	run: (store: QuotaSampleStore) => Promise<T>,
	options: { maxSamples?: number } = {},
): Promise<T> {
	const agentDir = await mkdtemp(join(tmpdir(), "mica-quota-samples-"));
	try {
		return await run(new QuotaSampleStore({ agentDir, ...options }));
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
}

describe("QuotaSampleStore", () => {
	test("reads a missing file as an empty series", async () => {
		await withStore(async (store) => {
			expect(await store.read()).toEqual([]);
		});
	});

	test("keeps readings oldest first, which is the order a series is walked in", async () => {
		await withStore(async (store) => {
			await store.append(sample(3_000, 0.3));
			await store.append(sample(1_000, 0.1));
			await store.append(sample(2_000, 0.2));

			expect((await store.read()).map((entry) => entry.at)).toEqual([1_000, 2_000, 3_000]);
		});
	});

	test("returns only readings at or after a given moment", async () => {
		await withStore(async (store) => {
			await store.append(sample(1_000, 0.1));
			await store.append(sample(2_000, 0.2));

			expect((await store.read({ since: 2_000 })).map((entry) => entry.at)).toEqual([2_000]);
		});
	});

	/*
	 * A crash part way through an append leaves a line with no newline. Writing after it
	 * would glue the two together and lose both readings, not just the torn one.
	 */
	test("recovers from a torn final line without losing the readings before it", async () => {
		await withStore(async (store) => {
			await mkdir(dirname(store.path), { recursive: true });
			await appendFile(store.path, `${JSON.stringify(sample(1_000, 0.1))}\n`, "utf8");
			await appendFile(store.path, '{"at":2000,"provider":"anthropic","li', "utf8");

			await store.append(sample(3_000, 0.3));

			expect((await store.read()).map((entry) => entry.at)).toEqual([1_000, 3_000]);
		});
	});

	test("drops a line that does not parse rather than failing the whole read", async () => {
		await withStore(async (store) => {
			await mkdir(dirname(store.path), { recursive: true });
			await appendFile(store.path, `not json\n${JSON.stringify(sample(1_000, 0.1))}\n`, "utf8");

			expect((await store.read()).map((entry) => entry.at)).toEqual([1_000]);
		});
	});

	test("trims to the newest readings once the file grows past twice the bound", async () => {
		await withStore(
			async (store) => {
				for (let index = 1; index <= 7; index += 1) await store.append(sample(index * 1_000));

				const kept = (await store.read()).map((entry) => entry.at);
				expect(kept.length).toBeLessThanOrEqual(4);
				expect(kept.at(-1)).toBe(7_000);
				// Trimming keeps the newest, so the oldest reading must be the one dropped.
				expect(kept).not.toContain(1_000);
				const raw = await readFile(store.path, "utf8");
				expect(raw.endsWith("\n")).toBe(true);
			},
			{ maxSamples: 2 },
		);
	});

	test("keeps a reading whose fraction the provider did not give", async () => {
		await withStore(async (store) => {
			await store.append(sample(1_000));

			const [only] = await store.read();
			expect(only?.limits[0]?.usedFraction).toBeUndefined();
			expect(only?.limits[0]?.id).toBe("five_hour");
		});
	});
});
