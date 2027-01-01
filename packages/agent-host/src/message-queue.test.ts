/**
 * What becomes of the messages that wait when the agent is stopped.
 *
 * Pi ends a run and leaves its queues alone, so a waiting message used to stay behind
 * without an answer, and one the ending run took on its way out looked sent. These run the
 * host with a scripted model that holds each answer until the test lets it go.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import {
	type InlineExtension,
	ModelRuntime,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { GitHubWatch, QueuedMessage } from "@mica/protocol";
import { standaloneAdmission } from "./admission-fixture.ts";
import { createHostRuntime, type HostRuntime } from "./host.ts";
import type { ResponseData, SessionCommand, SessionKey } from "./wire.ts";

const IMAGE = {
	type: "image" as const,
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
};
const STOPPED = "The user stopped the work above";

type Command = SessionCommand extends infer C
	? C extends { sessionKey: SessionKey }
		? Omit<C, "sessionKey">
		: never
	: never;
type Request = {
	/** What the model is asked, without the first prompt and as plain text. */
	asked: string[];
	images: number;
	answer(): void;
	callTool(): void;
	fail(): void;
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function until<T>(read: () => T | undefined | false, label: string): Promise<T> {
	for (let attempt = 0; attempt < 400; attempt++) {
		const value = read();
		if (value) return value;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${label}`);
}

async function scene(extension?: InlineExtension, sessionPath?: string) {
	standaloneAdmission();
	const cwd = mkdtempSync(join(tmpdir(), "message-queue-"));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "faux",
		api: "faux",
		models: [
			{
				id: "faux-1",
				name: "Faux 1",
				contextWindow: 200_000,
				maxTokens: 8_192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const host: HostRuntime = await createHostRuntime({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime,
		settingsManager: SettingsManager.inMemory({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "off",
		}),
		extensions: { memory: false, marketplace: false, subagents: false, mcp: false, web: false },
		...(extension ? { resourceLoaderOptions: { extensionFactories: [extension] } } : {}),
	});
	const requests: Request[] = [];
	const respond: FauxResponseFactory = async (context, options) => {
		const reply = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		const users = context.messages.filter((message) => message.role === "user");
		const parts = users.flatMap((message) =>
			typeof message.content === "string"
				? [{ type: "text" as const, text: message.content }]
				: message.content,
		);
		const n = requests.length;
		requests.push({
			asked: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).slice(1),
			images: parts.filter((part) => part.type === "image").length,
			answer: () => reply.resolve(fauxAssistantMessage([fauxText(`answer ${n}`)])),
			callTool: () =>
				reply.resolve(
					fauxAssistantMessage([fauxToolCall("gate", {}, { id: `call-${n}` })], {
						stopReason: "toolUse",
					}),
				),
			fail: () =>
				reply.resolve(
					fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded_error" }),
				),
		});
		options?.signal?.addEventListener("abort", () =>
			reply.resolve(fauxAssistantMessage([fauxText("cut off")])),
		);
		return reply.promise;
	};
	faux.setResponses(Array.from({ length: 20 }, () => respond));

	const calls: string[] = [];
	let queued: QueuedMessage[] = [];
	host.onPush((push) => {
		if (push.type === "tool.call" && push.name === "gate") calls.push(push.callId);
		if (push.type === "event" && push.event.type === "state")
			queued = push.event.state.queuedMessages ?? [];
	});
	const send = (command: Command): Promise<ResponseData> =>
		host.handle({ ...command, sessionKey: "s" } as SessionCommand);
	const opened = await send({
		type: "session.open",
		cwd,
		...(sessionPath ? { sessionPath } : {}),
		model: { provider: "faux", modelId: "faux-1" },
		tools: [],
		hostTools: [{ name: "gate", description: "Gate", parameters: { type: "object" } }],
	});
	if (opened.kind !== "opened" || !opened.sessionPath) throw new Error("session did not open");
	const path = opened.sessionPath;
	cleanups.push(async () => {
		await host.shutdown();
		await rm(cwd, { recursive: true, force: true });
	});

	return {
		send,
		requests,
		calls,
		/** What every client is told, which is all a second one or a reload has. */
		waiting: () => queued.map(({ text }) => text),
		queued: () => queued,
		request: (index: number) => until(() => requests[index], `request ${index}`),
		start: () => void send({ type: "session.prompt", text: "start" }).catch(() => undefined),
		steer: (text: string, id = text, images?: (typeof IMAGE)[]) =>
			send({ type: "session.steer", text, images, queued: { id, text } }),
		followUp: (text: string, id = text, images?: (typeof IMAGE)[]) =>
			send({ type: "session.followUp", text, images, queued: { id, text } }),
		stop: () => send({ type: "session.abort", continueQueue: true }),
		stopAll: () => send({ type: "session.abort" }),
		remove: async (messageId: string) => {
			const result = await send({ type: "session.removeQueued", messageId });
			return result.kind === "queuedRemoval" ? result.message : undefined;
		},
		finishTool: () => host.resolveToolCall("s", calls.at(-1) ?? "", "done"),
		idle: async () => {
			// Long enough for a run that should not start to show up.
			await Bun.sleep(60);
			const { state } = (await send({ type: "session.state" })) as Extract<
				ResponseData,
				{ kind: "state" }
			>;
			return !state.isStreaming;
		},
		entries: () =>
			readFileSync(path, "utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		queueDir: join(path.replace(/\.jsonl$/, ""), "queue"),
		/** What a host that is killed right now leaves for the next one. */
		killed: () => {
			const dir = mkdtempSync(join(tmpdir(), "message-queue-killed-"));
			cleanups.push(() => rm(dir, { recursive: true, force: true }));
			const copy = join(dir, "session.jsonl");
			cpSync(path, copy);
			const queue = join(path.replace(/\.jsonl$/, ""), "queue");
			if (existsSync(queue)) cpSync(queue, join(dir, "session", "queue"), { recursive: true });
			return copy;
		},
		resume: (options: { turnNote?: string; continueQueue?: boolean }) =>
			send({ type: "session.resumeInterrupted", ...options }),
	};
}
type Scene = Awaited<ReturnType<typeof scene>>;

describe("a new host", () => {
	const note = "your turn was cut off";

	test("goes on with what waited, in order, with its mode and image", async () => {
		const first = await scene();
		first.start();
		(await first.request(0)).callTool();
		await until(() => first.calls.length, "the tool call");
		await first.followUp("last", "last", [IMAGE]);
		await first.steer("one");
		await first.steer("two", "two", [IMAGE]);
		await first.steer("gone");
		await first.remove("gone");

		const next = await scene(undefined, first.killed());
		expect(next.queued()).toEqual(first.queued());
		expect(await next.idle()).toBe(true);
		expect(next.requests).toHaveLength(0);

		expect(await next.resume({ turnNote: note, continueQueue: true })).toMatchObject({
			state: "resumed",
		});
		const order = [note, "one", "two", "last"];
		for (const index of [0, 1, 2]) {
			const request = await next.request(index);
			expect(request.asked.filter((text) => order.includes(text))).toEqual(
				order.slice(0, index + 2),
			);
			request.answer();
		}
		expect(next.requests[2]?.images).toBe(2);
		expect(await next.idle()).toBe(true);
		expect(next.requests).toHaveLength(3);
		expect(next.waiting()).toEqual([]);
		expect(existsSync(next.queueDir)).toBe(false);
	});

	test("sends nothing twice when the old one died before it had cleaned up", async () => {
		const first = await scene();
		first.start();
		await first.request(0);
		await first.steer("taken");
		await first.followUp("waits");
		const index = readFileSync(join(first.queueDir, "queue.json"), "utf8");
		first.requests[0]?.callTool();
		await until(() => first.calls.length, "the tool call");
		first.finishTool();
		await first.request(1);
		const path = first.killed();
		writeFileSync(join(path.replace(/\.jsonl$/, ""), "queue", "queue.json"), index);

		const next = await scene(undefined, path);
		expect(next.waiting()).toEqual(["waits"]);
		await next.resume({ turnNote: note, continueQueue: true });
		(await next.request(0)).answer();
		const request = await next.request(1);
		expect(request.asked.filter((text) => text === "taken")).toHaveLength(1);
		expect(request.asked.at(-1)).toBe("waits");
	});

	test("keeps a message the old one had taken but not written down", async () => {
		const taken = Promise.withResolvers<void>();
		const first = await scene({
			name: "slow-message-end",
			factory(pi) {
				pi.on("message_end", async ({ message }) => {
					if (!JSON.stringify(message).includes("next")) return;
					taken.resolve();
					await Bun.sleep(300);
				});
			},
		});
		first.start();
		await first.request(0);
		await first.steer("next");
		first.requests[0]?.answer();
		await taken.promise;
		await first.followUp("after");
		expect(first.waiting()).toEqual(["after"]);

		const next = await scene(undefined, first.killed());
		expect(next.waiting()).toEqual(["next", "after"]);
	});

	test("starts with what waited when the turn itself had ended", async () => {
		const first = await scene();
		first.start();
		await first.request(0);
		await first.followUp("next");
		const queue = first.killed();
		await first.remove("next");
		first.requests[0]?.answer();
		await first.idle();
		const path = first.killed();
		cpSync(queue.replace(/\.jsonl$/, ""), path.replace(/\.jsonl$/, ""), { recursive: true });

		const next = await scene(undefined, path);
		expect(await next.resume({ turnNote: note })).toMatchObject({ state: "finished" });
		expect(await next.resume({ turnNote: note, continueQueue: true })).toMatchObject({
			state: "resumed",
		});
		const request = await next.request(0);
		expect(request.asked).toEqual(["next"]);
		request.answer();
		expect(await next.idle()).toBe(true);
		expect(next.requests).toHaveLength(1);
	});

	test("leaves what the user stopped, until they write again", async () => {
		const first = await scene();
		first.start();
		await first.request(0);
		await first.followUp("one");
		await first.followUp("two");
		await first.stopAll();

		const next = await scene(undefined, first.killed());
		expect(next.waiting()).toEqual(["one", "two"]);
		await next.resume({ turnNote: note });
		(await next.request(0)).answer();
		expect(await next.idle()).toBe(true);
		expect(next.requests).toHaveLength(1);
		expect(next.waiting()).toEqual(["one", "two"]);
		await next.remove("one");

		const last = await scene(undefined, next.killed());
		expect(last.waiting()).toEqual(["two"]);
		last.start();
		(await last.request(0)).answer();
		expect((await last.request(1)).asked.at(-1)).toBe("two");
	});

	test("goes on after a turn that something else had started first", async () => {
		const first = await scene();
		first.start();
		await first.request(0);
		await first.followUp("next");

		const next = await scene(undefined, first.killed());
		await deliver(next);
		await next.request(0);
		expect(await next.resume({ turnNote: note, continueQueue: true })).toMatchObject({
			state: "running",
		});
		next.requests[0]?.answer();
		expect((await next.request(1)).asked.at(-1)).toBe("next");
	});

	test("moves a queue it cannot read aside instead of replacing it", async () => {
		const first = await scene();
		first.start();
		await first.request(0);
		await first.followUp("old");
		const path = first.killed();
		writeFileSync(join(path.replace(/\.jsonl$/, ""), "queue", "queue.json"), "{");

		const next = await scene(undefined, path);
		next.start();
		await next.request(0);
		await next.followUp("new");
		expect(next.waiting()).toEqual(["new"]);
		const kept = readdirSync(path.replace(/\.jsonl$/, "")).filter((name) =>
			name.startsWith("queue-unreadable-"),
		);
		expect(kept).toHaveLength(1);
	});

	test("writes a shared image once and drops it with its last message", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.followUp("one", "one", [IMAGE]);
		await s.followUp("two", "two", [IMAGE]);
		await s.followUp("three");
		expect(readdirSync(s.queueDir)).toHaveLength(2);
		await s.remove("one");
		expect(readdirSync(s.queueDir)).toHaveLength(2);
		await s.remove("two");
		expect(readdirSync(s.queueDir)).toEqual(["queue.json"]);
	});
});

const watch: GitHubWatch = {
	id: "job-1",
	label: "tests",
	command: "bun test",
	job: true,
	status: "passed",
	createdAt: 0,
};
const deliver = (s: Scene) => s.send({ type: "session.deliverGitHubWatch", watch });

describe("Stop", () => {
	test("with nothing queued ends the turn and starts nothing", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.stop();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(1);
	});

	for (const mode of ["steer", "followUp"] as const) {
		test(`while answering goes on with one ${mode} and its image`, async () => {
			const s = await scene();
			s.start();
			await s.request(0);
			await s[mode]("next", "next", [IMAGE]);
			expect(s.queued()).toEqual([{ id: "next", mode, text: "next", images: 1 }]);
			await s.stop();
			const next = await s.request(1);
			expect(next.asked[0]).toStartWith(STOPPED);
			expect(next.asked[1]).toBe("next");
			expect(next.images).toBe(1);
			expect(s.waiting()).toEqual([]);
			next.answer();
			expect(await s.idle()).toBe(true);
			expect(s.requests).toHaveLength(2);
		});

		test(`during a tool call goes on with one ${mode}`, async () => {
			const s = await scene();
			s.start();
			(await s.request(0)).callTool();
			await until(() => s.calls.length, "the tool call");
			await s[mode]("next");
			await s.stop();
			const next = await s.request(1);
			expect(next.asked.at(-1)).toBe("next");
			// Written down once, so it was not taken by the run that was ending.
			next.answer();
			await s.idle();
			const users = s.entries().filter((entry) => entry.message?.role === "user");
			expect(users).toHaveLength(2);
		});
	}

	test("between two steps answers a message the ending run had already taken", async () => {
		const taken = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const s = await scene({
			name: "slow-turn-start",
			factory(pi) {
				let turns = 0;
				pi.on("turn_start", async () => {
					if (++turns !== 2) return;
					taken.resolve();
					await release.promise;
				});
			},
		});
		s.start();
		await s.request(0);
		await s.steer("next");
		s.requests[0]?.callTool();
		await until(() => s.calls.length, "the tool call");
		s.finishTool();
		await taken.promise;
		expect(s.waiting()).toEqual(["next"]);
		const stopped = s.stop();
		release.resolve();
		await stopped;
		const next = await s.request(1);
		expect(next.asked.filter((text) => text === "next")).toHaveLength(1);
		next.answer();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(2);
	});

	test("while Pi waits to retry goes on with the queue", async () => {
		const s = await scene();
		s.start();
		(await s.request(0)).fail();
		await s.steer("next");
		await Bun.sleep(100);
		await s.stop();
		expect((await s.request(1)).asked.at(-1)).toBe("next");
	});

	test("keeps the order and takes the messages one at a time", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.followUp("last");
		await s.steer("first");
		await s.steer("second");
		expect(s.waiting()).toEqual(["first", "second", "last"]);
		await s.stop();
		for (const [index, text] of ["first", "second", "last"].entries()) {
			const request = await s.request(index + 1);
			expect(request.asked.at(-1)).toBe(text);
			request.answer();
		}
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(4);
	});

	test("a second time ends everything and leaves the rest waiting", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		for (const text of ["one", "two", "three"]) await s.followUp(text);
		await s.stop();
		await s.request(1);
		await s.stop();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(2);
		expect(s.waiting()).toEqual(["two", "three"]);
		expect(await s.remove("two")).toEqual({ text: "two", images: [] });
		expect(s.waiting()).toEqual(["three"]);

		s.start();
		(await s.request(2)).answer();
		expect((await s.request(3)).asked.at(-1)).toBe("three");
	});

	test("twice in a row ends everything before the queue goes on", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("one");
		await Promise.all([s.stop(), s.stop()]);
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(1);
		expect(s.waiting()).toEqual(["one"]);
	});

	test("goes on again with a message queued after the first Stop", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("one");
		await s.stop();
		await s.request(1);
		await s.steer("two");
		await s.stop();
		expect((await s.request(2)).asked.at(-1)).toBe("two");
	});

	test("goes on with a message queued while the first Stop was still ending the turn", async () => {
		const settling = Promise.withResolvers<void>();
		const s = await scene({
			name: "slow-settle",
			factory(pi) {
				pi.on("turn_end", () => settling.promise);
			},
		});
		s.start();
		await s.request(0);
		await s.steer("one");
		const first = s.stop();
		await s.steer("two");
		const second = s.stop();
		settling.resolve();
		await Promise.all([first, second]);
		expect((await s.request(1)).asked.at(-1)).toBe("one");
		expect(s.waiting()).toEqual(["two"]);
	});

	test("goes on with a message whose image was still being read", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		const steering = s.steer("late", "late", [IMAGE]);
		await Promise.all([s.stop(), steering]);
		expect((await s.request(1)).asked).toContain("late");
	});
});

describe("any other stop", () => {
	for (const where of ["answering", "in a tool call"])
		test(`while ${where} starts nothing and keeps the queue`, async () => {
			const s = await scene();
			s.start();
			const first = await s.request(0);
			if (where === "in a tool call") {
				first.callTool();
				await until(() => s.calls.length, "the tool call");
			}
			await s.steer("one");
			await s.followUp("two");
			await s.stopAll();
			expect(await s.idle()).toBe(true);
			expect(s.requests).toHaveLength(1);
			expect(s.waiting()).toEqual(["one", "two"]);
		});

	test("overrules a Stop that is still under way", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("one");
		await Promise.all([s.stop(), s.stopAll()]);
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(1);
	});

	test("holds back a message that came in as the last turn settled", async () => {
		const settling = Promise.withResolvers<void>();
		let settled = 0;
		const s = await scene({
			name: "slow-settle",
			factory(pi) {
				pi.on("agent_settled", async () => {
					if (++settled === 2) await settling.promise;
				});
			},
		});
		s.start();
		await s.request(0);
		await s.steer("one");
		await s.stop();
		(await s.request(1)).answer();
		await until(() => settled === 2, "the second run to settle");
		await s.steer("late");
		await s.stopAll();
		settling.resolve();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(2);
		expect(s.waiting()).toEqual(["late"]);
	});

	test("answers a prompt and a queued message that both came in as the turn settled", async () => {
		const settling = Promise.withResolvers<void>();
		let settled = 0;
		const s = await scene({
			name: "slow-settle",
			factory(pi) {
				pi.on("agent_settled", async () => {
					if (++settled === 2) await settling.promise;
				});
			},
		});
		s.start();
		await s.request(0);
		await s.steer("one");
		await s.stop();
		(await s.request(1)).answer();
		await until(() => settled === 2, "the second run to settle");
		await s.steer("queued");
		const prompt = s.send({ type: "session.prompt", text: "prompt" });
		settling.resolve();
		const next = await s.request(2);
		next.answer();
		await prompt;
		expect(await s.idle()).toBe(true);
		expect(next.asked.slice(-2).sort()).toEqual(["prompt", "queued"]);
		expect(s.requests).toHaveLength(3);
		expect(s.waiting()).toEqual([]);
	});

	for (const everything of [false, true])
		test(`${everything ? "keeps" : "goes on with"} a prompt that waited for an extension's turn`, async () => {
			const settling = Promise.withResolvers<void>();
			let settled = 0;
			const s = await scene({
				name: "stop-hook",
				factory(pi) {
					pi.on("agent_settled", async () => {
						if (++settled !== 2) return;
						await settling.promise;
						pi.sendMessage(
							{ customType: "hook", content: "hook", display: false },
							{ triggerTurn: true },
						);
					});
				},
			});
			s.start();
			await s.request(0);
			await s.steer("one");
			await s.stop();
			(await s.request(1)).answer();
			await until(() => settled === 2, "the second run to settle");
			const prompt = s.send({ type: "session.prompt", text: "prompt" });
			settling.resolve();
			await s.request(2);
			if (everything) {
				await s.stopAll();
				await prompt;
				expect(await s.idle()).toBe(true);
				expect(s.requests).toHaveLength(3);
				expect(s.waiting()).toEqual(["prompt"]);
				return;
			}
			await s.stop();
			const next = await s.request(3);
			expect(next.asked.at(-1)).toBe("prompt");
			next.answer();
			await prompt;
		});

	test("ends a turn an extension started while the first Stop was settling", async () => {
		let settled = 0;
		const s = await scene({
			name: "stop-hook",
			factory(pi) {
				pi.on("agent_settled", () => {
					if (++settled === 1)
						pi.sendMessage(
							{ customType: "hook", content: "hook", display: false },
							{ triggerTurn: true },
						);
				});
			},
		});
		s.start();
		await s.request(0);
		const first = s.stop();
		await s.request(1);
		await s.stopAll();
		await first;
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(2);
	});

	test("keeps what is left when a prompt starts no turn", async () => {
		const s = await scene({
			name: "command",
			factory(pi) {
				pi.registerCommand("noop", { description: "Nothing", handler: async () => {} });
			},
		});
		s.start();
		await s.request(0);
		await s.steer("mine");
		await s.stopAll();
		await s.send({ type: "session.prompt", text: "/noop" });
		await deliver(s);
		const job = await s.request(1);
		expect(job.asked).not.toContain("mine");
		job.answer();
		await s.idle();
		expect(s.waiting()).toEqual(["mine"]);
	});

	test("keeps what is left out of a turn that a job result starts", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("mine");
		await s.stopAll();
		await s.idle();
		await deliver(s);
		const job = await s.request(1);
		expect(job.asked.join("\n")).toContain("A job finished");
		expect(job.asked).not.toContain("mine");
		job.answer();
		await s.idle();
		expect(s.requests).toHaveLength(2);
		expect(s.waiting()).toEqual(["mine"]);
		s.start();
		expect((await s.request(2)).asked.at(-1)).toBe("mine");
	});

	test("ends the turn a Stop went on with", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("one");
		await s.steer("two");
		await s.stop();
		await s.stopAll();
		expect(await s.idle()).toBe(true);
		expect(s.waiting()).toContain("two");
	});
});

describe("what no person typed", () => {
	test("a job result alone starts no turn after Stop and is kept for the next", async () => {
		const s = await scene();
		s.start();
		(await s.request(0)).callTool();
		await until(() => s.calls.length, "the tool call");
		expect(await deliver(s)).toMatchObject({ state: "started" });
		await s.stop();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(1);
		expect(await deliver(s)).toMatchObject({ state: "settled" });
		s.start();
		expect((await s.request(1)).asked.join("\n")).toContain("A job finished");
	});

	test("a job result comes after the message a Stop goes on with", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await deliver(s);
		await s.steer("mine");
		await s.stop();
		const next = await s.request(1);
		expect(next.asked.at(-1)).toBe("mine");
		next.answer();
		expect((await s.request(2)).asked.at(-1)).toContain("A job finished");
	});

	test("a message from the project's coordinator alone starts no turn", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.send({ type: "session.steer", text: "from the coordinator" });
		await s.stop();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(1);
		expect(s.waiting()).toEqual(["from the coordinator"]);
	});
});

describe("removing a queued message", () => {
	test("takes one of two that read the same and leaves the other its image", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("same", "a");
		await s.steer("same", "b", [IMAGE]);
		expect(await s.remove("a")).toEqual({ text: "same", images: [] });
		expect(s.queued()).toEqual([{ id: "b", mode: "steer", text: "same", images: 1 }]);
		await s.stop();
		const next = await s.request(1);
		expect(next.asked.filter((text) => text === "same")).toHaveLength(1);
		expect(next.images).toBe(1);
		next.answer();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(2);
	});

	test("gives back the image that went with it", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.followUp("look", "look", [IMAGE]);
		expect((await s.remove("look"))?.images).toHaveLength(1);
		s.requests[0]?.answer();
		expect(await s.idle()).toBe(true);
		expect(s.requests).toHaveLength(1);
	});

	test("does nothing to one the agent has just taken", async () => {
		const s = await scene();
		s.start();
		await s.request(0);
		await s.steer("next");
		s.requests[0]?.answer();
		await s.request(1);
		expect(await s.remove("next")).toBeUndefined();
		s.requests[1]?.answer();
		await s.idle();
		expect(s.entries().filter((entry) => entry.message?.role === "user")).toHaveLength(2);
	});
});

test("a message that arrives just after the turn ended is answered", async () => {
	const s = await scene();
	s.start();
	(await s.request(0)).answer();
	await s.idle();
	await s.steer("late");
	expect((await s.request(1)).asked).toEqual(["late"]);
});
