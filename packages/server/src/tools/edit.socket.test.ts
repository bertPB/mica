/**
 * Our `edit`, reached by a real model through a real host.
 *
 * Three things no unit test can show. Base Pi ships a built-in called `edit`, so
 * ours has to be the one the session offers. A read and the edit that follows it
 * have to agree through the same snapshot store. And the diff has to survive the
 * trip: the bridge pinned a tool's `details` to `undefined` for its whole life,
 * which silently voided anything a server tool tried to hand a client.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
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
import { editToolFor } from "./edit.ts";
import { readToolFor } from "./read.ts";
import { SnapshotStore } from "./snapshots.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };

describe("the edit tool a session really offers", () => {
	let runtime: HostRuntime | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await runtime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		runtime = undefined;
		directory = undefined;
	});

	const replacement = { oldText: "const b = 2;", newText: "const b = 22;" };
	async function checkEdit(_form: string, args: Record<string, unknown>) {
		directory = mkdtempSync(join(tmpdir(), "edit-socket-"));
		const cwd = directory;
		const target = join(cwd, "app.ts");
		await writeFile(target, "const a = 1;\nconst b = 2;\nconst c = 3;\n");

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

		/* One store for both tools, exactly as the supervisor builds them. */
		const snapshots = new SnapshotStore();
		const context = { sessionId: "s", snapshots };
		const read = readToolFor(cwd, context);
		const edit = editToolFor(cwd, context);
		const byName = new Map([
			[read.name, read],
			[edit.name, edit],
		]);

		await runtime.handle({
			type: "session.open",
			sessionKey: "s",
			cwd,
			model: MODEL,
			tools: ["read", "bash", "edit", "write", "grep", "glob"],
			hostTools: [read, edit].map((tool) => ({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
			})),
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: target }, { id: "read-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("edit", { path: target, ...args }, { id: "edit-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("edited")], { stopReason: "stop" }),
		]);

		const turn = runtime.handle({ type: "session.prompt", sessionKey: "s", text: "rename b" });

		const answered = new Set<string>();
		for (let waited = 0; waited < 400; waited += 1) {
			const call = pushes.find((push) => push.type === "tool.call" && !answered.has(push.callId));
			if (call && call.type === "tool.call") {
				answered.add(call.callId);
				const tool = byName.get(call.name);
				if (tool) {
					if (call.name === "edit")
						expect(call.arguments).toEqual({ path: target, edits: [replacement] });
					const result = await tool.execute(call.arguments, new AbortController().signal);
					const output = typeof result === "string" ? result : result.output;
					const isError = typeof result === "string" ? false : result.isError === true;
					const details = typeof result === "string" ? undefined : result.details;
					runtime.resolveToolCall("s", call.callId, output, isError, details);
				}
			}
			if (answered.size >= 2) break;
			await Bun.sleep(10);
		}
		await turn;

		expect(await readFile(target, "utf8")).toBe("const a = 1;\nconst b = 22;\nconst c = 3;\n");

		const end = pushes.find(
			(push) =>
				push.type === "event" && push.event.type === "tool.end" && push.event.toolName === "edit",
		);
		expect(end).toBeDefined();
		if (end?.type !== "event" || end.event.type !== "tool.end") return;
		expect(end.event.isError).toBe(false);
		// The diff reached the event, rather than being dropped as it used to be.
		const details = end.event.details as { diff?: string } | undefined;
		expect(details?.diff ?? "").toContain("+const b = 22;");
	}

	test.each([
		["JSON string", { edits: JSON.stringify([replacement]) }],
		["single object", { edits: replacement }],
		["legacy top-level fields", replacement],
	] as const)("normalizes %s edits through the host tool", checkEdit, 60_000);
});
