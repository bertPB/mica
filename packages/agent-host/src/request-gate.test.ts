import { expect, test } from "bun:test";

const { gatedProviderStream } = await import(
	`${import.meta.resolve("@earendil-works/pi-coding-agent").replace(/\/index\.js$/, "")}/mica-request-gate.js`
);

const info = {
	provider: "test",
	modelId: "test",
	kind: "turn",
	sessionId: "root",
	maxOutputTokens: 10,
};

for (const kind of ["turn", "compaction", "warming", "retry"]) {
	test(`${kind} awaits admission and releases before the consumer runs tools`, async () => {
		const admitted = Promise.withResolvers<void>();
		let started = false;
		let released = 0;
		const message = { usage: { output: 1 } };
		const pending = gatedProviderStream(
			async () => {
				await admitted.promise;
				return { release: () => released++ };
			},
			{ ...info, kind },
			() => {
				started = true;
				return {
					result: async () => message,
					async *[Symbol.asyncIterator]() {
						yield { type: "done", message };
					},
				};
			},
		);
		await Promise.resolve();
		expect(started).toBe(false);
		admitted.resolve();
		const stream = await pending;
		for await (const _ of stream) expect(released).toBe(1);
		await stream.result();
		expect(released).toBe(1);
	});
}

test("a provider throw releases admission", async () => {
	let released = 0;
	await expect(
		gatedProviderStream(
			async () => ({ release: () => released++ }),
			info,
			() => {
				throw new Error("provider failed");
			},
		),
	).rejects.toThrow("provider failed");
	expect(released).toBe(1);
});

test("cancellation after admission does not start the provider", async () => {
	const controller = new AbortController();
	let released = 0;
	let started = false;
	await expect(
		gatedProviderStream(
			async () => {
				controller.abort(new Error("cancelled"));
				return { release: () => released++ };
			},
			{ ...info, signal: controller.signal },
			() => {
				started = true;
			},
		),
	).rejects.toThrow("cancelled");
	expect(started).toBe(false);
	expect(released).toBe(1);
});

test("consumer close aborts the provider and holds admission until termination", async () => {
	let released = 0;
	let signal: AbortSignal | undefined;
	const terminated = Promise.withResolvers<unknown>();
	const aborted = Promise.withResolvers<void>();
	const stream = await gatedProviderStream(
		async () => ({ release: () => released++ }),
		info,
		(providerSignal: AbortSignal) => {
			signal = providerSignal;
			providerSignal.addEventListener("abort", () => aborted.resolve(), { once: true });
			return {
				result: () => terminated.promise,
				async *[Symbol.asyncIterator]() {
					yield { type: "text_delta", delta: "hello" };
				},
			};
		},
	);
	const iterator = stream[Symbol.asyncIterator]();
	await iterator.next();
	const closed = iterator.return();
	await aborted.promise;
	expect(signal?.aborted).toBe(true);
	expect(released).toBe(0);
	terminated.resolve({ stopReason: "aborted" });
	await closed;
	expect(released).toBe(1);
});
