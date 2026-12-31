/**
 * Our `read`, reached by a real model through a real host.
 *
 * Two things no unit test can show. The tool has to be the one the session offers,
 * because base Pi ships a built-in of the same name and only one of them can win.
 * And the directory call that started all this has to come back as a listing rather
 * than as `EISDIR`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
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
import { createHostRuntime, type HostRuntime, type Push } from "@mica/agent-host";
import { standaloneAdmission } from "../../../agent-host/src/admission-fixture.ts";
import { readToolFor } from "./read.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

describe("the read tool a session really offers", () => {
	let runtime: HostRuntime | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await runtime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		runtime = undefined;
		directory = undefined;
	});

	test("a directory call comes back as a listing, not EISDIR", async () => {
		directory = mkdtempSync(join(tmpdir(), "read-socket-"));
		const cwd = directory;
		await mkdir(join(cwd, "src"), { recursive: true });
		await writeFile(join(cwd, "src", "app.ts"), "export const app = 1;\n");
		await writeFile(join(cwd, "README.md"), "# hello\n");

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
		standaloneAdmission();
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

		const pushes: Push[] = [];
		runtime.onPush((push) => pushes.push(push));

		/* Exactly what the server registers, and the tool list it opens with. */
		const read = readToolFor(cwd);
		await runtime.handle({
			type: "session.open",
			sessionKey: "s",
			cwd,
			model: MODEL,
			/* Exactly what the runner sends: the built-ins plus every host tool name. */
			tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
			hostTools: [{ name: read.name, description: read.description, parameters: read.parameters }],
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "./" }, { id: "read-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("looked")], { stopReason: "stop" }),
		]);

		const turn = runtime.handle({ type: "session.prompt", sessionKey: "s", text: "look around" });

		/* The host asks the server to run its own tool; answer the way the server does. */
		for (let waited = 0; waited < 200; waited += 1) {
			const call = pushes.find((push) => push.type === "tool.call");
			if (call && call.type === "tool.call") {
				const result = await read.execute(call.arguments, new AbortController().signal);
				runtime.resolveToolCall(
					"s",
					call.callId,
					typeof result === "string" ? result : result.output,
					typeof result === "string" ? false : result.isError === true,
				);
				break;
			}
			await Bun.sleep(10);
		}
		await turn;

		const end = pushes.find(
			(push) =>
				push.type === "event" && push.event.type === "tool.end" && push.event.toolName === "read",
		);
		expect(end).toBeDefined();
		if (end?.type !== "event" || end.event.type !== "tool.end") return;
		expect(end.event.isError).toBe(false);
		expect(end.event.output ?? "").toContain("directory");
		expect(end.event.output ?? "").toContain("src/");
		expect(end.event.output ?? "").not.toContain("EISDIR");
	}, 60_000);
});
