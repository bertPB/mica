/**
 * One session's lifecycle must not reach into another's extensions.
 *
 * A `services` owns one `resourceLoader`, whose extension result holds a single
 * runtime that every extension's `pi` API goes through. This host used to build
 * one of those per project directory and open every session from it, which broke
 * two ways at once:
 *
 *   - `ExtensionRunner.bindCore` writes the runtime's action delegates when a
 *     session is constructed and nothing rebinds them later, so the session that
 *     opened first was routed to the one that opened last.
 *   - `AgentSession.dispose` calls `invalidate` on that runtime, so closing any
 *     session left every other session's extensions throwing
 *     "This extension ctx is stale after session replacement or reload".
 *
 * The second is what a person saw: delegation stopped working in every
 * conversation as soon as another was closed, and the model, unable to delegate
 * and unable to say why, read the same directory fourteen times instead.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { standaloneAdmission } from "./admission-fixture.ts";
import { createHostRuntime, type HostRuntime } from "./host.ts";
import type { Push } from "./wire.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

describe("sessions sharing one host", () => {
	let runtime: HostRuntime | undefined;
	let directory: string | undefined;
	let faux: FauxProviderHandle | undefined;

	afterEach(async () => {
		await runtime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		runtime = undefined;
		directory = undefined;
		faux = undefined;
	});

	async function start(): Promise<string> {
		standaloneAdmission();
		directory = mkdtempSync(join(tmpdir(), "isolation-"));
		const cwd = directory;
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		faux = fauxProvider({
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
			}),
			/* Memory is not part of these delegation tests. Keep its database out of the test process. */
			extensions: { memory: false },
		});
		return cwd;
	}

	/** Delegate through the subagents extension and say what came back. */
	async function delegate(cwd: string, key: string, sessionPath?: string): Promise<string> {
		if (!runtime || !faux) throw new Error("not started");
		const pushes: Push[] = [];
		const stop = runtime.onPush((push) => pushes.push(push));
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"Agent",
						{
							prompt: "Say hi and stop.",
							description: "isolation probe",
							subagent_type: "general-purpose",
							run_in_background: false,
						},
						{ id: `a-${key}` },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("hi")], { stopReason: "stop" }),
			fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
		]);
		await runtime.handle({
			type: "session.open",
			sessionKey: key,
			cwd,
			model: MODEL,
			...(sessionPath ? { sessionPath } : {}),
		});
		await runtime.handle({ type: "session.prompt", sessionKey: key, text: "delegate" });
		stop();
		for (const push of pushes) {
			if (push.type !== "event") continue;
			if (push.event.type === "tool.end" && push.event.toolName === "Agent") {
				const text = push.event.output ?? "";
				if (text.includes("stale")) return "stale";
				return push.event.isError ? "error" : "ok";
			}
		}
		return "never called";
	}

	test("closing one session leaves the others able to delegate", async () => {
		const cwd = await start();
		if (!runtime) throw new Error("no runtime");

		expect(await delegate(cwd, "a")).toBe("ok");
		expect(await delegate(cwd, "b")).toBe("ok");

		/* The step that used to poison every other session in this host. */
		await runtime.handle({ type: "session.close", sessionKey: "a" });

		expect(await delegate(cwd, "b-again")).toBe("ok");
		expect(await delegate(cwd, "c")).toBe("ok");
	}, 120_000);

	/*
	 * The MCP adapter is bundled beside subagents, and it is the reason the sharing
	 * problem was found at all. One tool named `mcp`, not one per server.
	 */
	test("the mcp tool is offered, and can be turned off", async () => {
		const cwd = await start();
		if (!runtime || !faux) throw new Error("not started");
		const pushes: Push[] = [];
		runtime.onPush((push) => pushes.push(push));
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("mcp", {}, { id: "m-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
		]);
		await runtime.handle({ type: "session.open", sessionKey: "m", cwd, model: MODEL });
		await runtime.handle({ type: "session.prompt", sessionKey: "m", text: "check mcp" });
		const end = pushes.find(
			(push) =>
				push.type === "event" && push.event.type === "tool.end" && push.event.toolName === "mcp",
		);
		expect(end).toBeDefined();
		if (end?.type !== "event" || end.event.type !== "tool.end") return;
		expect(end.event.isError).toBe(false);
		/*
		 * The status line, not a server count. The adapter reads the machine's own MCP
		 * config, so how many servers exist is a property of whoever runs the tests.
		 * What this test owns is that the tool is registered and answers.
		 */
		expect(end.event.output ?? "").toMatch(/^MCP: \d+\/\d+ servers/);
	}, 120_000);

	test("a conversation reopened from disk can still delegate", async () => {
		const cwd = await start();
		if (!runtime) throw new Error("no runtime");

		const opened = await runtime.handle({
			type: "session.open",
			sessionKey: "seed",
			cwd,
			model: MODEL,
		});
		const sessionPath = (opened as { sessionPath?: string }).sessionPath;
		expect(sessionPath).toBeDefined();
		await runtime.handle({ type: "session.close", sessionKey: "seed" });

		expect(await delegate(cwd, "resumed", sessionPath)).toBe("ok");
	}, 120_000);

	test("role routing fetches server settings over the hidden host channel", async () => {
		const cwd = await start();
		if (!runtime || !faux) throw new Error("no runtime");
		const host = runtime;
		const pushes: Push[] = [];
		let requests = 0;
		const stop = host.onPush((push) => {
			pushes.push(push);
			if (push.type !== "tool.call" || push.name !== "mica:model-roles") return;
			requests++;
			host.resolveToolCall(push.sessionKey, push.callId, "[]");
		});
		await host.handle({
			type: "session.open",
			sessionKey: "roles",
			cwd,
			model: MODEL,
			modelRoles: [{ role: "economy", model: "faux/faux-1", scope: "project" }],
		});
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"Agent",
						{
							role: "economy",
							prompt: "research",
							description: "research",
							subagent_type: "general-purpose",
							run_in_background: false,
						},
						{ id: "fresh-role" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("done")]),
		]);
		await host.handle({ type: "session.prompt", sessionKey: "roles", text: "research" });
		stop();
		expect(requests).toBe(1);
		const result = pushes.find(
			(push) =>
				push.type === "event" && push.event.type === "tool.end" && push.event.toolName === "Agent",
		);
		expect(
			result?.type === "event" && result.event.type === "tool.end"
				? result.event.output
				: undefined,
		).toContain("Unknown or unconfigured model role");
	}, 120_000);
});
