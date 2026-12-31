import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxProviderHandle,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { connectHost, createHostRuntime, type HostRuntime, serveHost } from "@mica/agent-host";
import type { SessionState } from "@mica/protocol";
import { grantAdmission } from "../../../agent-host/src/admission-fixture.ts";
import { readSubagentTranscript } from "./transcript.ts";

const MODEL = { provider: "faux", modelId: "faux-1" };
const SCRIPT = [
	'export const meta = { name: "Transcript workflow", description: "write a worker transcript" };',
	'await agent("workflow child prompt", { label: "workflow child" });',
].join("\n");

describe("a workflow child's output transcript", () => {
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

	test("streams an owned worker transcript while live and after completion", async () => {
		directory = mkdtempSync(join(tmpdir(), "mica-workflow-transcript-"));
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

		const workerStarted = Promise.withResolvers<void>();
		const workerAnswer = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
		let workflowId = "";
		const response: FauxResponseFactory = (context) => {
			const latestUser = [...context.messages].reverse().find((message) => message.role === "user");
			const prompt = JSON.stringify(latestUser?.content ?? "");
			const history = JSON.stringify(context.messages);
			if (prompt.includes("workflow child prompt")) {
				workerStarted.resolve();
				return workerAnswer.promise;
			}
			if (
				prompt.includes("inspect workflow") &&
				!history.includes('"toolName":"get_workflow_status"')
			) {
				return fauxAssistantMessage(
					[
						fauxToolCall(
							"get_workflow_status",
							{ workflow_id: workflowId },
							{ id: "workflow-status" },
						),
					],
					{ stopReason: "toolUse" },
				);
			}
			if (prompt.includes("start workflow") && !history.includes('"toolName":"SubagentWorkflow"')) {
				return fauxAssistantMessage(
					[fauxToolCall("SubagentWorkflow", { script: SCRIPT }, { id: "workflow-start" })],
					{ stopReason: "toolUse" },
				);
			}
			return fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });
		};
		faux.setResponses(Array.from({ length: 20 }, () => response));

		const client = await connectHost({
			socketPath: server.socketPath,
			onAdmission: grantAdmission,
		});
		const session = client.session("s");
		session.onApproval((request) => {
			void session.resolveApproval(request.requestId, true);
		});
		const opened = await session.open({ cwd, model: MODEL, tools: ["read"], approvalGate: true });
		const sessionId = opened.state.sessionId;

		await session.send<"ok">({ type: "session.prompt", text: "start workflow" });
		await workerStarted.promise;

		async function currentState(): Promise<SessionState> {
			const result = await session.send<"state">({ type: "session.state" });
			if (result.kind !== "state") throw new Error("no workflow state returned");
			return result.state;
		}

		for (let attempt = 0; attempt < 200; attempt++) {
			const current = await currentState();
			const workflow = Object.values(current.workflowRuns ?? {}).find(
				(run) => run.name === "Transcript workflow" && run.childAgentIds.length > 0,
			);
			if (workflow) {
				workflowId = workflow.id;
				const workerId = workflow.childAgentIds[0];
				if (workerId && current.agentRuns?.[workerId]?.state === "running") break;
			}
			await Bun.sleep(10);
		}
		const liveState = await currentState();
		const liveWorkflow = liveState.workflowRuns?.[workflowId];
		const workerId = liveWorkflow?.childAgentIds[0];
		expect(liveWorkflow?.status).toBe("running");
		expect(workerId).toBeTruthy();
		if (!workerId) throw new Error("workflow has no owned worker id");
		const liveTranscript = await readSubagentTranscript(cwd, sessionId, workerId);
		expect(liveTranscript.messages.map((message) => message.role)).toEqual(["user"]);
		expect(liveTranscript.messages[0]?.content).toContainEqual({
			type: "text",
			text: expect.stringContaining("workflow child prompt"),
		});

		workerAnswer.resolve(
			fauxAssistantMessage([fauxText("finished worker answer")], { stopReason: "stop" }),
		);
		for (let attempt = 0; attempt < 200; attempt++) {
			const current = await currentState();
			if (current.workflowRuns?.[workflowId]?.status === "completed") break;
			await Bun.sleep(10);
		}
		const finishedState = await currentState();
		expect(finishedState.workflowRuns?.[workflowId]?.status).toBe("completed");
		expect(finishedState.workflowRuns?.[workflowId]?.childAgentIds).toEqual([workerId]);
		const finishedTranscript = await readSubagentTranscript(cwd, sessionId, workerId);
		expect(finishedTranscript.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
		]);
		expect(finishedTranscript.messages[1]?.content).toContainEqual({
			type: "text",
			text: "finished worker answer",
		});

		const statusOutput = Promise.withResolvers<string>();
		const unsubscribe = session.onEvent((event) => {
			if (event.type === "tool.end" && event.toolName === "get_workflow_status") {
				statusOutput.resolve(event.output ?? "");
			}
		});
		await session.send<"ok">({ type: "session.prompt", text: "inspect workflow" });
		unsubscribe();
		const reported = JSON.parse(await statusOutput.promise) as Array<{
			id: string;
			status: string;
			agents: Array<{ id: string; state: string }>;
		}>;
		expect(reported[0]).toMatchObject({
			id: workflowId,
			status: "completed",
			agents: [{ id: workerId, state: "completed" }],
		});

		await client.close();
	}, 60_000);
});
