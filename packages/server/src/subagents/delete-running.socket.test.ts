import { grantAdmission } from "../../../agent-host/src/admission-fixture.ts";
/**
 * Deleting a conversation while a helper it started is still running.
 *
 * A delete is refused while a session is working, but a backgrounded helper runs
 * after the parent's turn has ended, so that refusal does not cover this. The
 * delete then removes the helper transcripts and the extension's scratch
 * directory, and a helper still running is a writer nobody told.
 *
 * What this holds down is that stopping the session is enough: a real helper is
 * held open across a real delete, then allowed to answer, and it writes nothing
 * back. No transcript, no scratch file, nothing for a listing to find and nothing
 * a person could reach.
 *
 * It says nothing about the order of the delete's own steps. Swapping the search
 * for helpers and the stop passes just the same, because a helper that has been
 * stopped never writes either way.
 *
 * Where it would bite is a change that lets helpers outlive the session that
 * started them, which is one of the ways the shutdown problem could be answered.
 * Do that, and the helper released below settles into files a delete has already
 * removed, and this fails.
 *
 * The host process is left running on purpose. It is only stopped when no other
 * session shares the working directory, so a second conversation open in the same
 * folder keeps it alive, and that is the case where a helper could survive.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type FauxProviderHandle,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { connectHost, createHostRuntime, type HostRuntime, serveHost } from "@mica/agent-host";
import { SUBAGENT_NOTICE_TYPE } from "@mica/protocol";
import { deleteConversation } from "../sessions/delete.ts";
import { SessionStore } from "../sessions/store.ts";
import { sessionScratchDir } from "./transcript.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };
const TOOLS = ["read", "bash", "edit", "write"];

describe("deleting a conversation while its helper still runs", () => {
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

	async function serve(): Promise<{ cwd: string; faux: FauxProviderHandle }> {
		directory = mkdtempSync(join(tmpdir(), "mica-delete-running-"));
		const cwd = directory;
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
			}),
		});
		server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
		return { cwd, faux };
	}

	test("leaves nothing on disk for the helper to write back into", async () => {
		const { cwd, faux } = await serve();
		if (!server) throw new Error("no server");

		/* The helper is held open until this test lets it answer. */
		const running = Promise.withResolvers<void>();
		const held = Promise.withResolvers<AssistantMessage>();

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"Agent",
						{
							prompt: "Say hello and stop.",
							description: "delete probe",
							subagent_type: "general-purpose",
						},
						{ id: "agent-1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("the parent carries on")], { stopReason: "stop" }),
			(): Promise<AssistantMessage> => {
				running.resolve();
				return held.promise;
			},
			fauxAssistantMessage([fauxText("the parent read the notice")], { stopReason: "stop" }),
		]);

		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");
		session.onApproval((request) => {
			void session.resolveApproval(request.requestId, true);
		});

		/* The two facts the delete turns on: has the parent finished, has the helper? */
		let parentFinished = false;
		let helperSettled = false;
		session.onEvent((event) => {
			if (event.type === "agent.end") parentFinished = true;
			if (event.type === "message.end") {
				const message = event.message;
				if (message.role === "custom" && message.customType === SUBAGENT_NOTICE_TYPE) {
					helperSettled = true;
				}
			}
		});

		const opened = await session.open({ cwd, model: MODEL, tools: TOOLS, approvalGate: true });
		const sessionId = opened.state.sessionId;
		await session.send<"ok">({ type: "session.prompt", text: "delegate this" });
		await running.promise;
		await new Promise((resolve) => setTimeout(resolve, 1_500));

		/*
		 * The gap this covers. The parent is finished, so nothing refuses the delete,
		 * and the helper has not settled, so it is still a live writer.
		 */
		expect(parentFinished).toBe(true);
		expect(helperSettled).toBe(false);

		const sessionsRoot = join(cwd, "sessions");
		const scratch = sessionScratchDir(cwd, sessionId);
		const store = new SessionStore({ sessionsRoot });
		const summary = await store.find(sessionId);
		if (!summary) throw new Error("the conversation was never written");
		expect(existsSync(scratch)).toBe(true);

		/* What the supervisor does, in its order: stop, find the helpers, delete. */
		await session.close();
		const helpers = await store.helperTranscriptsOf(summary.path);
		await deleteConversation({ sessionsRoot, summary, helpers });

		/* Now let the held helper answer, into a conversation that has gone. */
		held.resolve(fauxAssistantMessage([fauxText("hello from the helper")], { stopReason: "stop" }));
		await new Promise((resolve) => setTimeout(resolve, 3_000));

		expect(existsSync(summary.path)).toBe(false);
		expect(existsSync(scratch)).toBe(false);
		expect(await store.helperTranscriptsOf(summary.path)).toEqual([]);

		/* Nothing anywhere, not just nothing where the delete looked. */
		const left = (readdirSync(sessionsRoot, { recursive: true }) as string[]).filter((name) =>
			name.endsWith(".jsonl"),
		);
		expect(left).toEqual([]);

		await client.close();
	}, 90_000);
});
