/**
 * A conversation is compacted at the token limit, inside the run that crosses it.
 *
 * Checked after the run, a limit comes too late: a long run of tool calls grows
 * without bound, and a message queued while it worked is read into the full context
 * first. Pi's own check runs between tool calls, and the patch gives it the limit.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { grantAdmission } from "./admission-fixture.ts";
import { connectHost, createHostRuntime, type HostRuntime, serveHost } from "./index.ts";

let runtime: HostRuntime | undefined;
let server: { socketPath: string; stop(): Promise<void> } | undefined;
let directory: string | undefined;

afterEach(async () => {
	await server?.stop();
	await runtime?.shutdown();
	if (directory) await rm(directory, { recursive: true, force: true });
	server = runtime = directory = undefined;
});

const respond: FauxResponseFactory = (context) => {
	if (getCurrentSystemPrompt(context.messages).startsWith("You are a context summarization"))
		return fauxAssistantMessage([fauxText("summary")]);
	const last = context.messages.at(-1);
	if (last?.role === "toolResult") return fauxAssistantMessage([fauxText("done")]);
	if (JSON.stringify(last?.content ?? "").includes("hello"))
		return fauxAssistantMessage([fauxText("hi ".repeat(4_000))]);
	if (JSON.stringify(last?.content ?? "").includes("warm"))
		return fauxAssistantMessage([fauxText("ok")]);
	return fauxAssistantMessage([fauxToolCall("read", { path: "big.txt" }, { id: "r-1" })], {
		stopReason: "toolUse",
	});
};

test("a run that crosses the token limit compacts before its next model call", async () => {
	directory = mkdtempSync(join(tmpdir(), "compaction-limit-"));
	const cwd = directory;
	// Short lines, so the read tool does not truncate it. About 1,500 tokens: less than
	// the recent tokens kept, which Pi needs to find a cut before the newest message.
	writeFileSync(join(cwd, "big.txt"), "lorem ipsum dolor sit amet x\n".repeat(200));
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
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "faux",
		defaultModel: "faux-1",
		defaultThinkingLevel: "off",
		compaction: { enabled: true, keepRecentTokens: 2_000, reserveTokens: 1_000 },
		mica: { compaction: { thresholdTokens: 0, method: "summary" } },
	} as never);
	runtime = await createHostRuntime({
		cwd,
		agentDir: join(cwd, "agent"),
		sessionsRoot: join(cwd, "sessions"),
		modelRuntime,
		settingsManager,
	});
	server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
	const session = (
		await connectHost({ socketPath: server.socketPath, onAdmission: grantAdmission })
	).session("s");
	const seen: string[] = [];
	session.onEvent((event) => {
		if (event.type === "tool.end") seen.push("tool.end");
		if (event.type === "compaction.start") seen.push(`compaction.start:${event.reason}`);
		if (event.type === "compaction.end") seen.push(`compaction.end:${event.errorMessage ?? "ok"}`);
		if (event.type === "message.end" && event.message.role === "assistant") seen.push("assistant");
	});
	await session.open({ cwd, model: { provider: "faux", modelId: "faux-1" }, tools: ["read"] });

	faux.setResponses(Array.from({ length: 8 }, () => respond));
	await session.send<"ok">({ type: "session.prompt", text: "hello" });
	/*
	 * The faux provider counts the uncached part of each prompt twice, as input and as
	 * cache write, so a turn that adds a lot overstates the context. Two small turns
	 * after the long reply bring the reported size back to the real one.
	 */
	await session.send<"ok">({ type: "session.prompt", text: "warm" });
	await session.send<"ok">({ type: "session.prompt", text: "warm" });
	expect(seen).toEqual(["assistant", "assistant", "assistant"]);
	seen.length = 0;

	// Just above what the conversation holds now, so only the file read crosses it.
	const state = await session.send<"state">({ type: "session.state" });
	const held = state.state.contextUsage?.tokens ?? 0;
	expect(held).toBeGreaterThan(0);
	// No token limit yet, so the window less the reserve is what it is measured against.
	expect(state.state.contextUsage?.contextWindow).toBe(199_000);
	settingsManager.applyOverrides({
		mica: { compaction: { thresholdTokens: held + 500 } },
	} as never);
	const limited = await session.send<"state">({ type: "session.state" });
	expect(limited.state.contextUsage).toEqual({
		tokens: held,
		contextWindow: held + 500,
		percent: (held / (held + 500)) * 100,
	});
	await session.send<"ok">({ type: "session.prompt", text: "read big.txt" });

	// On a window where Pi alone would wait for 199,000 tokens.
	expect(seen).toEqual([
		"assistant",
		"tool.end",
		"compaction.start:threshold",
		"compaction.end:ok",
		"assistant",
	]);
}, 30_000);
