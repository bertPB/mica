import { grantAdmission } from "./admission-fixture.ts";
/**
 * A host tool, over a real socket, with the approval gate on.
 *
 * Every link in this chain had a passing test while `ask_user` hung in the
 * product, because each was tested against a fake of its neighbour and nothing
 * tested the join. The fault was in the join: commands were handled strictly one
 * at a time, `session.prompt` is awaited for the whole turn, and a turn that has
 * asked for an approval cannot finish until the answer arrives. The answer sat
 * behind the prompt, and the two waited for each other.
 *
 * The gate matters, which is why it is on here. The server opens every session
 * with `approvalGate: true`, so every tool call takes the mid-turn round trip
 * this deadlocked on.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	getCurrentSystemPrompt,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { connectHost } from "./client.ts";
import { createHostRuntime, type HostRuntime } from "./host.ts";
import { serveHost } from "./socket-server.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };
/** The shape the server actually ships: a JSON Schema object, not a TypeBox call. */
const ASK_PARAMETERS = {
	type: "object",
	properties: { questions: { type: "array", items: { type: "object", properties: {} } } },
	required: ["questions"],
};

describe("a host tool over the socket, with the approval gate on", () => {
	let runtime: HostRuntime | undefined;
	let server: { socketPath: string; stop(): Promise<void> } | undefined;
	let targetRuntime: HostRuntime | undefined;
	let targetServer: typeof server;
	let directory: string | undefined;

	afterEach(async () => {
		await server?.stop();
		await runtime?.shutdown();
		await targetServer?.stop();
		await targetRuntime?.shutdown();
		if (directory) await rm(directory, { recursive: true, force: true });
		server = undefined;
		runtime = undefined;
		directory = undefined;
	});

	async function serve(second = false) {
		if (!second) directory = mkdtempSync(join(tmpdir(), "mica-hosttool-"));
		if (!directory) throw new Error("Source host must be started first");
		const cwd = second ? mkdtempSync(join(directory, "worktree-")) : directory;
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
		const host = await createHostRuntime({
			cwd,
			agentDir: join(cwd, "agent"),
			modelRuntime,
			settingsManager: SettingsManager.inMemory({
				defaultProvider: "faux",
				defaultModel: "faux-1",
				defaultThinkingLevel: "off",
			}),
		});
		const socket = await serveHost({ runtime: host, socketPath: join(cwd, "host.sock") });
		if (second) {
			targetRuntime = host;
			targetServer = socket;
		} else {
			runtime = host;
			server = socket;
		}
		return { cwd, faux, socketPath: socket.socketPath };
	}

	// Real sockets, a real runtime and a real turn. Building those costs seconds
	// before the turn starts, and the default 5 would report that as a lost push.
	test("an approval is answered mid-turn, and the tool call then arrives", async () => {
		const { cwd, faux } = await serve();
		if (!server) throw new Error("no server");
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ask_user", { questions: [] }, { id: "ask-1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("thanks")], { stopReason: "stop" }),
		]);

		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");
		const called = Promise.withResolvers<{
			callId: string;
			name: string;
			rootSessionId?: string;
			cwd?: string;
		}>();
		const approved = Promise.withResolvers<string>();
		session.onToolCall((call) => called.resolve(call));
		session.onApproval((request) => approved.resolve(request.requestId));

		await session.open({
			cwd,
			model: MODEL,
			tools: ["ask_user"],
			approvalGate: true,
			hostTools: [{ name: "ask_user", description: "Ask the person", parameters: ASK_PARAMETERS }],
		});

		const prompt = session.send<"ok">({ type: "session.prompt", text: "ask me" });

		/*
		 * Answering this is what used to deadlock: the decision could not be read
		 * until the prompt returned, and the prompt could not return until the
		 * decision was read. Awaited rather than raced against a clock, so a
		 * regression reads as "the call never arrived" and not as a guessed number.
		 */
		const requestId = await approved.promise;
		await session.resolveApproval(requestId, true);

		const call = await called.promise;
		expect(call.name).toBe("ask_user");
		expect(call.rootSessionId).toBeString();
		expect(call.cwd).toBe(cwd);

		await session.resolveToolCall(call.callId, "they chose Red");
		await prompt;

		const messages = await session.send<"messages">({ type: "session.messages" });
		const answered =
			messages.kind === "messages" &&
			messages.messages.some(
				(message) =>
					message.role === "toolResult" &&
					message.content.some(
						(part) => part.type === "text" && part.text.includes("they chose Red"),
					),
			);
		expect(answered).toBe(true);
		await client.close();
	}, 30_000);
	test.each(["move", "queued", "abort", "disconnect"])(
		"handoff from a mixed tool batch: %s",
		async (mode) => {
			const queued = mode === "queued";
			const old = await serve();
			const { cwd, faux, socketPath } = await serve(true);
			old.faux.setResponses([
				(context) => {
					expect(getCurrentSystemPrompt(context.messages)).toContain(
						"use switch_worktree by branch or checkout path before editing",
					);
					return fauxAssistantMessage(
						[
							fauxToolCall("switch_worktree", {}, { id: "switch" }),
							fauxToolCall("sibling", {}, { id: "sibling" }),
						],
						{ stopReason: "toolUse" },
					);
				},
				...(queued
					? [
							fauxAssistantMessage([fauxText("tool error handled")]),
							fauxAssistantMessage([fauxText("queued work handled")]),
						]
					: [
							() => {
								throw new Error("old host contacted provider after the batch");
							},
						]),
			]);
			const source = await connectHost({ socketPath: old.socketPath, onAdmission: grantAdmission });
			const target = await connectHost({ socketPath, onAdmission: grantAdmission });
			try {
				const session = source.session("s");
				const { sessionPath } = await session.open({
					cwd: old.cwd,
					model: MODEL,
					tools: ["switch_worktree", "sibling", "bash"],
					hostTools: ["switch_worktree", "sibling"].map((name) => ({
						name,
						description: name,
						parameters: { type: "object", properties: {} },
					})),
				});
				if (!sessionPath) throw new Error("Expected a persisted session");
				const switching = Promise.withResolvers<string>();
				const sibling = Promise.withResolvers<string>();
				const boundary = Promise.withResolvers<{ callId: string; leafId: string }>();
				session.onToolCall(({ callId, name }) =>
					(name === "switch_worktree" ? switching : sibling).resolve(callId),
				);
				session.onHandoff?.(boundary.resolve);
				const prompt = session.send<"ok">({ type: "session.prompt", text: "Move my turn" });
				const callId = await switching.promise;
				if (queued)
					await session.send<"ok">({ type: "session.followUp", text: "Keep my queued work" });
				const answer = session.resolveToolCall(
					callId,
					"switched",
					false,
					undefined,
					undefined,
					undefined,
					true,
				);
				if (queued) await expect(answer).rejects.toThrow("queued message");
				else await answer;
				if (mode === "abort") {
					await session.send<"ok">({ type: "session.abort" });
					await prompt;
					old.faux.setResponses([fauxAssistantMessage([fauxText("still on source")])]);
					await session.send<"ok">({ type: "session.prompt", text: "Stay here" });
					expect(
						await Promise.race([boundary.promise, Promise.resolve(undefined)]),
					).toBeUndefined();
					return;
				}
				await session.resolveToolCall(await sibling.promise, "sibling finished");
				const settled = await prompt;
				if (queued) {
					const messages = SessionManager.open(sessionPath).buildSessionContext().messages;
					expect(messages.find((message) => message.role === "toolResult")).toMatchObject({
						isError: true,
					});
					expect(messages.filter((message) => message.role === "user")).toHaveLength(2);
					return;
				}
				const { leafId } = await boundary.promise;
				expect(settled.leafId).toBe(leafId);
				if (mode === "disconnect") {
					await source.close();
					const reconnected = await connectHost({
						socketPath: old.socketPath,
						onAdmission: grantAdmission,
					});
					try {
						old.faux.setResponses([fauxAssistantMessage([fauxText("still on source")])]);
						await reconnected
							.session("s")
							.send<"ok">({ type: "session.prompt", text: "Stay here" });
					} finally {
						await reconnected.close();
					}
					return;
				}
				expect(
					SessionManager.open(sessionPath)
						.buildSessionContext()
						.messages.map((m) => m.role)
						.filter((role) => role !== "system"),
				).toEqual(["user", "assistant", "toolResult", "toolResult"]);
				await session.close();
				SessionManager.open(sessionPath).appendCustomEntry("competing-leaf", {});
				const relocated = target.session("s");
				const reopened = await relocated.open({
					cwd,
					model: MODEL,
					sessionPath,
					initialLeafId: leafId,
					tools: ["switch_worktree", "sibling", "bash"],
					hostTools: ["switch_worktree", "sibling"].map((name) => ({
						name,
						description: name,
						parameters: { type: "object", properties: {} },
					})),
				});
				expect(reopened.sessionPath).toBe(sessionPath);
				expect(reopened.leafId).toBe(leafId);
				let continued = false;
				faux.setResponses([
					(context) => {
						continued = true;
						expect(getCurrentSystemPrompt(context.messages)).toContain(cwd);
						expect(context.messages.filter((m) => m.role === "user")).toHaveLength(1);
						expect(context.messages.filter((m) => m.role === "toolResult")).toHaveLength(2);
						return fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" }, { id: "pwd" })], {
							stopReason: "toolUse",
						});
					},
					(context) => {
						const result = context.messages.findLast((message) => message.role === "toolResult");
						expect(result).toMatchObject({
							toolCallId: "pwd",
							isError: false,
							content: [{ type: "text", text: expect.stringContaining(cwd) }],
						});
						return fauxAssistantMessage([fauxText("continued on target")]);
					},
				]);
				await relocated.send<"ok">({ type: "session.continue" });
				expect(continued).toBe(true);
				const entries = SessionManager.open(sessionPath).getBranch();
				expect(entries.at(-1)).toMatchObject({
					message: { content: [{ type: "text", text: "continued on target" }] },
				});
			} finally {
				await source.close();
				await target.close();
			}
		},
		30_000,
	);
});
