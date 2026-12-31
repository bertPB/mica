/**
 * The stream and a page name every message the same way.
 *
 * A client builds its transcript from both: the events while it watches, and a page
 * whenever it has to catch up. They only join if a message streams under the id a page
 * gives it. They did not after base Pi edited the model's context behind the
 * transcript: a retried error left every later message one id apart, and a compaction
 * left the stream counting on from where the old context ended.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ChatMessage } from "@mica/protocol";
import { grantAdmission } from "./admission-fixture.ts";
import { connectHost, createHostRuntime, type HostRuntime, serveHost } from "./index.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };
let runtime: HostRuntime | undefined;
let server: { socketPath: string; stop(): Promise<void> } | undefined;
let directory: string | undefined;

afterEach(async () => {
	await server?.stop();
	await runtime?.shutdown();
	if (directory) await rm(directory, { recursive: true, force: true });
	server = runtime = directory = undefined;
});

test("a retry and a compaction leave live ids and page ids in agreement", async () => {
	directory = mkdtempSync(join(tmpdir(), "transcript-agreement-"));
	const cwd = directory;
	writeFileSync(join(cwd, "a.txt"), "hello");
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
	runtime = await createHostRuntime({
		cwd,
		agentDir: join(cwd, "agent"),
		sessionsRoot: join(cwd, "sessions"),
		modelRuntime,
		settingsManager: SettingsManager.inMemory({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "off",
			retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 },
			compaction: { enabled: false, keepRecentTokens: 20, reserveTokens: 10 },
		}),
	});
	server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
	const session = (
		await connectHost({ socketPath: server.socketPath, onAdmission: grantAdmission })
	).session("s");
	const streamed = new Map<string, ChatMessage>();
	session.onEvent((event) => {
		if (event.type === "message.end") streamed.set(event.message.id, event.message);
		if (event.type === "transcript.reset") streamed.clear();
	});
	await session.open({ cwd, model: MODEL, tools: ["read"] });

	const expectAgreement = async (): Promise<void> => {
		const page = await session.send<"messages">({ type: "session.messages" });
		// Strictly increasing rather than dense: the system prompt Pi records in the
		// transcript holds an index but maps to no message.
		const indices = page.messages.map((message) => message.index);
		expect(indices).toEqual([...indices].sort((a, b) => a - b));
		expect(new Set(indices).size).toBe(indices.length);
		for (const message of streamed.values()) {
			expect(page.messages.find((paged) => paged.id === message.id)).toEqual(message);
		}
	};
	const prompt = async (text: string, ...responses: ReturnType<typeof fauxAssistantMessage>[]) => {
		faux.setResponses(responses);
		await session.send<"ok">({ type: "session.prompt", text });
		await expectAgreement();
	};

	await prompt(
		"read it",
		fauxAssistantMessage([fauxToolCall("read", { path: "a.txt" }, { id: "r-1" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage([fauxText("read it")]),
	);
	// Base Pi takes the failed attempt out of the context and keeps it in the session.
	await prompt(
		"again",
		fauxAssistantMessage([], { stopReason: "error", errorMessage: "529 overloaded_error" }),
		fauxAssistantMessage([fauxText("second attempt")]),
	);
	expect([...streamed.values()].filter((message) => message.role === "assistant")).toHaveLength(4);
	for (const word of ["x", "y", "z"]) {
		await prompt(`${word} `.repeat(40), fauxAssistantMessage([fauxText(`${word} `.repeat(40))]));
	}

	faux.setResponses([fauxAssistantMessage([fauxText("summary")])]);
	await session.send<"state">({ type: "session.compact" });
	await prompt("after", fauxAssistantMessage([fauxText("after compaction")]));
	// After the compaction's system prompt and its summary.
	expect([...streamed.keys()]).toEqual(["msg:3", "msg:4"]);
}, 30_000);
