/**
 * Stopping a turn while it is running.
 *
 * A prompt is awaited for as long as the turn lasts, and every command from one
 * connection used to run in order behind it. So `session.abort` reached the
 * session only after the turn it was meant to stop had already ended. A real
 * session logged four presses of Stop arriving and all four completing after
 * `agent.end`, which is indistinguishable from a dead button.
 *
 * Replies already jumped that queue for the same reason. This holds the rule down
 * for aborts, over a real socket, because the queue only exists there.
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
import { grantAdmission } from "./admission-fixture.ts";
import { connectHost, createHostRuntime, type HostRuntime, serveHost } from "./index.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

describe("stopping a turn that is still running", () => {
	let runtime: HostRuntime | undefined;
	let server: { socketPath: string; stop(): Promise<void> } | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await server?.stop();
		await runtime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		server = undefined;
		runtime = undefined;
		directory = undefined;
	});

	test("the abort reaches the session before the turn ends", async () => {
		directory = mkdtempSync(join(tmpdir(), "abort-turn-"));
		const cwd = directory;
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		const faux: FauxProviderHandle = fauxProvider({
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
		});
		server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");

		/* A tool nobody answers, so the turn is genuinely mid-flight when Stop lands. */
		const held = Promise.withResolvers<void>();
		let toolStarted = false;
		session.onToolCall(() => {
			toolStarted = true;
		});
		const order: string[] = [];
		session.onEvent((event) => {
			if (event.type === "agent.end") order.push("agent.end");
		});

		await session.open({
			cwd,
			model: MODEL,
			tools: ["read"],
			hostTools: [
				{
					name: "wait_here",
					description: "Never answers.",
					parameters: { type: "object", properties: {} },
				},
			],
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wait_here", {}, { id: "w-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
		]);

		const turn = session.send<"ok">({ type: "session.prompt", text: "hold there" });
		for (let waited = 0; waited < 300 && !toolStarted; waited += 1) await Bun.sleep(10);
		expect(toolStarted).toBe(true);

		/*
		 * The whole point. Behind the queue this call could not settle until the turn
		 * had ended, so it timed out here rather than returning.
		 */
		const stopped = await Promise.race([
			session.send<"ok">({ type: "session.abort" }).then(() => {
				order.push("abort");
				return "abort returned" as const;
			}),
			Bun.sleep(4_000).then(() => "abort never returned" as const),
		]);
		/*
		 * Returning at all is the whole assertion. The tool is never answered, so the
		 * prompt cannot finish on its own: behind the queue this abort had nothing to
		 * wait for but a turn that would never end.
		 *
		 * `agent.end` lands inside the abort call rather than after it, because ending
		 * the turn is what the abort does. That ordering is the fix working, not a
		 * race, so it is not asserted on.
		 */
		expect(stopped).toBe("abort returned");
		expect(order).toContain("agent.end");

		held.resolve();
		await Promise.race([turn.catch(() => undefined), Bun.sleep(4_000)]);
		await client.close();
	}, 60_000);
});
