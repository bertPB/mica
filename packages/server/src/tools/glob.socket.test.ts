/**
 * Our `glob`, reached by a real model through a real host.
 *
 * The point no unit test can make: `find` and `ls` are no longer offered, so a
 * session has to answer a "what files are there" question through this tool or not
 * at all. The tool list the session opens with is asserted here for that reason.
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
import { globToolFor } from "./glob.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

describe("the glob tool a session really offers", () => {
	let runtime: HostRuntime | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await runtime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		runtime = undefined;
		directory = undefined;
	});

	test("a name search answers with our listing and leaves node_modules out", async () => {
		directory = mkdtempSync(join(tmpdir(), "glob-socket-"));
		const cwd = directory;
		await mkdir(join(cwd, "src"), { recursive: true });
		await mkdir(join(cwd, "node_modules", "left-pad"), { recursive: true });
		await writeFile(join(cwd, ".gitignore"), "node_modules\n");
		await writeFile(join(cwd, "src", "app.ts"), "export const app = 1;\n");
		await writeFile(join(cwd, "node_modules", "left-pad", "index.ts"), "export const dep = 2;\n");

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
		const glob = globToolFor(cwd);
		await runtime.handle({
			type: "session.open",
			sessionKey: "s",
			cwd,
			model: MODEL,
			/* Exactly what the runner sends: the built-ins plus every host tool name. */
			/* What the runner now sends: no `find`, no `ls`. */
			tools: ["read", "bash", "edit", "write", "grep", "glob"],
			hostTools: [{ name: glob.name, description: glob.description, parameters: glob.parameters }],
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("glob", { path: "**/*.ts" }, { id: "glob-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("searched")], { stopReason: "stop" }),
		]);

		const turn = runtime.handle({
			type: "session.prompt",
			sessionKey: "s",
			text: "what typescript is here",
		});

		/* The host asks the server to run its own tool; answer the way the server does. */
		for (let waited = 0; waited < 200; waited += 1) {
			const call = pushes.find((push) => push.type === "tool.call");
			if (call && call.type === "tool.call") {
				const result = await glob.execute(call.arguments, new AbortController().signal);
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
				push.type === "event" && push.event.type === "tool.end" && push.event.toolName === "glob",
		);
		expect(end).toBeDefined();
		if (end?.type !== "event" || end.event.type !== "tool.end") return;
		expect(end.event.isError).toBe(false);
		const output = end.event.output ?? "";
		// Ours groups by directory and gives an age. Nothing from the dependencies.
		expect(output).toContain("src/");
		expect(output).toContain("app.ts");
		expect(output).toMatch(/ago/);
		expect(output).not.toContain("node_modules");
	}, 60_000);
});
