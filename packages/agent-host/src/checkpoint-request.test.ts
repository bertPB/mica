import { expect, spyOn, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";

/*
 * Only Anthropic's adapter is known to carry a lowered effort as a per-message marker for
 * every auth mode, so other APIs keep the session's effort rather than change the cache key.
 */
test.each([
	["anthropic-messages", true, "low"],
	["anthropic-messages", false, "high"],
	["openai-responses", true, "high"],
] as const)(
	"checkpoint preserves the live provider prefix (%s, mid-conversation effort: %s)",
	async (api, supportsMidConvoEffort, effort) => {
		const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
		const faux = fauxProvider({
			provider: "checkpoint-faux",
			api,
			models: [{ id: "one", name: "One" }],
		});
		const manager = SessionManager.inMemory();
		const tail = { role: "user" as const, content: "Checkpoint instruction", timestamp: 1 };
		const original = faux.provider.streamSimple.bind(faux.provider);
		let calls = 0;
		let checkpoint: Promise<unknown> | undefined;
		const stream = spyOn(faux.provider, "streamSimple").mockImplementation((...args) => {
			if (++calls === 2) {
				const prepare = Reflect.get(manager, Symbol.for("mica.checkpointRequest"));
				const signal = new AbortController().signal;
				checkpoint = Promise.resolve(prepare(tail, 100, signal)).then((send) => send(signal));
			}
			return original(...args);
		});
		runtime.registerNativeProvider(faux.provider);
		const model = runtime.getModel("checkpoint-faux", "one");
		if (!model) throw new Error("Missing faux model");
		Object.assign(model, { reasoning: true, compat: { supportsMidConvoEffort } });
		const auth = spyOn(runtime, "getAuth").mockResolvedValue({
			auth: { apiKey: "test" },
			env: { PI_CACHE_RETENTION: "long" },
		} as never);
		const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" });
		const resourceLoader = new DefaultResourceLoader({
			cwd: process.cwd(),
			agentDir: process.cwd(),
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			extensionFactories: [
				(pi) => {
					pi.on("context", (event) => ({
						messages: event.messages.map((message) =>
							message.role === "user" &&
							JSON.stringify(message.content).includes("Earlier question")
								? { ...message, content: "Hook-transformed history" }
								: message,
						),
					}));
				},
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			modelRuntime: runtime,
			model,
			sessionManager: manager,
			settingsManager,
			resourceLoader,
			thinkingLevel: "high",
			tools: ["read"],
		});
		try {
			faux.setResponses(
				["history", "ok", "checkpoint"].map((text) => fauxAssistantMessage([fauxText(text)])),
			);
			await session.prompt("Earlier question");
			await session.prompt("Live question");
			await checkpoint;
			const [, live, compacted] = stream.mock.calls;
			if (!live?.[2] || !compacted?.[2]) throw new Error("Missing provider requests");
			expect(live[1].messages[0]).toMatchObject({ role: "system", toolsAdded: expect.any(Array) });
			expect(live[1].messages.some((message) => message.role === "assistant")).toBe(true);
			expect(JSON.stringify(live[1].messages)).toContain("Hook-transformed history");
			expect(compacted[1]).toEqual({ ...live[1], messages: [...live[1].messages, tail] });
			const stable = ({
				maxTokens,
				signal,
				reasoning,
				...options
			}: NonNullable<(typeof live)[2]>) =>
				Object.fromEntries(
					Object.entries(options).map(([key, value]) => [
						key,
						typeof value === "function" ? "function" : value,
					]),
				);
			expect(stable(compacted[2])).toEqual(stable(live[2]));
			expect(live[2].reasoning).toBe("high");
			expect(compacted[2].reasoning).toBe(effort);
		} finally {
			session.dispose();
			auth.mockRestore();
		}
	},
);
