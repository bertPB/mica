import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { DeltaChannel, SessionEvent } from "@mica/protocol";
import { grantAdmission } from "./admission-fixture.ts";
import { DeltaBatch } from "./delta-batch.ts";
import { connectHost, createHostRuntime, serveHost } from "./index.ts";

const delta = (text: string, contentIndex = 0, channel: DeltaChannel = "text"): SessionEvent => ({
	type: "part.delta",
	messageId: "msg:0",
	contentIndex,
	channel,
	delta: text,
});

const textOf = (events: readonly SessionEvent[]): string =>
	events.map((event) => (event.type === "part.delta" ? event.delta : "")).join("");

describe("DeltaBatch", () => {
	let sent: SessionEvent[];
	let batch: DeltaBatch;
	beforeEach(() => {
		jest.useFakeTimers();
		sent = [];
		batch = new DeltaBatch((event) => sent.push(event));
	});
	afterEach(() => {
		jest.useRealTimers();
	});

	test("sends the first fragment at once and joins those that follow it closely", () => {
		for (const text of ["a", "b", "c"]) batch.push(delta(text));
		expect(sent).toEqual([delta("a")]);
		jest.advanceTimersByTime(80);
		expect(sent).toEqual([delta("a"), delta("bc")]);
		batch.push(delta("d"));
		expect(sent).toHaveLength(2);
		jest.advanceTimersByTime(80);
		expect(textOf(sent)).toBe("abcd");
	});

	test("does not hold back a stream that is slower than the batches", () => {
		for (const text of ["a", "b", "c"]) {
			batch.push(delta(text));
			expect(sent.at(-1)).toEqual(delta(text));
			jest.advanceTimersByTime(100);
		}
	});

	test("sends what waits before any other event, and the next part's first fragment at once", () => {
		const end: SessionEvent = {
			type: "part.end",
			messageId: "msg:0",
			contentIndex: 0,
			channel: "thinking",
			part: { type: "thinking", thinking: "ab" },
		};
		batch.push(delta("a", 0, "thinking"));
		batch.push(delta("b", 0, "thinking"));
		batch.push(end);
		batch.push(delta("c", 1));
		expect(sent).toEqual([
			delta("a", 0, "thinking"),
			delta("b", 0, "thinking"),
			end,
			delta("c", 1),
		]);
	});

	test("keeps parts that are written in turns apart and in order", () => {
		for (const [text, index] of [
			["a", 0],
			["b", 1],
			["c", 1],
			["d", 0],
		] as const)
			batch.push(delta(text, index, "toolcall"));
		batch.flush();
		expect(sent).toEqual([
			delta("a", 0, "toolcall"),
			delta("bc", 1, "toolcall"),
			delta("d", 0, "toolcall"),
		]);
	});

	test("leaves no timer behind", () => {
		batch.push(delta("a"));
		batch.push(delta("b"));
		batch.flush();
		expect(jest.getTimerCount()).toBe(0);
		batch.push(delta("c"));
		jest.advanceTimersByTime(80);
		expect(jest.getTimerCount()).toBe(0);
	});
});

describe("a session that streams in batches", () => {
	const cleanups: Array<() => Promise<unknown>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** A session in the middle of a long answer. `written` is what the model has said so far. */
	async function streaming() {
		const cwd = mkdtempSync(join(tmpdir(), "delta-batch-"));
		cleanups.push(() => rm(cwd, { recursive: true, force: true }));
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const faux = fauxProvider({
			provider: "faux",
			api: "faux",
			models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 8_192 }],
			tokensPerSecond: 200,
			tokenSize: { min: 1, max: 1 },
		});
		modelRuntime.registerNativeProvider(faux.provider);
		let written = "";
		const runtime = await createHostRuntime({
			cwd,
			agentDir: join(cwd, "agent"),
			sessionsRoot: join(cwd, "sessions"),
			modelRuntime,
			settingsManager: SettingsManager.inMemory({
				defaultProvider: "faux",
				defaultModel: "faux-1",
				defaultThinkingLevel: "off",
			}),
			resourceLoaderOptions: {
				extensionFactories: [
					(pi) => {
						pi.on("message_update", ({ assistantMessageEvent: inner }) => {
							if (inner.type === "text_delta") written += inner.delta;
						});
					},
				],
			},
		});
		cleanups.push(() => runtime.shutdown());
		const server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
		cleanups.push(() => server.stop());
		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		cleanups.push(() => client.close());
		const session = client.session("s");
		const events: SessionEvent[] = [];
		session.onEvent((event) => events.push(event));
		await session.open({ cwd, model: { provider: "faux", modelId: "faux-1" }, tools: [] });
		faux.setResponses([
			fauxAssistantMessage([fauxText("one two three four ".repeat(400))], { stopReason: "stop" }),
		]);
		void session.send({ type: "session.prompt", text: "talk" }).catch(() => undefined);
		const deltas = () => events.filter((event) => event.type === "part.delta");
		while (deltas().length < 4) await Bun.sleep(5);
		return { session, events, deltas, written: () => written };
	}

	test("has sent everything by the time a history read is answered", async () => {
		const { session, events, deltas, written } = await streaming();
		expect(written().length / deltas().length).toBeGreaterThan(20);
		for (let read = 0; read < 5; read += 1) {
			const before = written();
			await session.send({ type: "session.messages" });
			expect(textOf(events).startsWith(before)).toBe(true);
			await Bun.sleep(30);
		}
	}, 30_000);

	test("an abort loses nothing and ends the message after its last text", async () => {
		const { session, events } = await streaming();
		await session.send({ type: "session.abort" });
		const end = events.findIndex(
			(event) => event.type === "message.end" && event.message.role === "assistant",
		);
		const ended = events[end];
		if (ended?.type !== "message.end") throw new Error("the message did not end");
		expect(ended.message.content).toEqual([{ type: "text", text: textOf(events.slice(0, end)) }]);
		expect(textOf(events.slice(end))).toBe("");
	}, 30_000);

	test("says nothing more once it is closed", async () => {
		const { session, events } = await streaming();
		await session.send({ type: "session.close" });
		const count = events.length;
		await Bun.sleep(250);
		expect(events).toHaveLength(count);
	}, 30_000);
});
