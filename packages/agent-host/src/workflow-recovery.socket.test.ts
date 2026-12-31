import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { grantAdmission } from "./admission-fixture.ts";
import { connectHost } from "./client.ts";
import { createHostRuntime, type HostRuntime } from "./host.ts";
import { serveHost } from "./socket-server.ts";

const journalModule = "@tintinweb/pi-subagents/src/workflow/journal.ts";
const outputModule = "@tintinweb/pi-subagents/src/output-file.ts";
const { appendJournal, readJournal } = await import(journalModule);
const { sessionTaskDir } = await import(outputModule);

const script =
	'export const meta = { name: "Recovery socket", description: "restart" }; return await agent("recovery child", { label: "child", isolation: "worktree" });';

test("socket recovery on a new host replays a worktree step without child usage", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "recovery-socket-"));
	let runtime: HostRuntime | undefined;
	let server: Awaited<ReturnType<typeof serveHost>> | undefined;
	let client: Awaited<ReturnType<typeof connectHost>> | undefined;
	let childCalls = 0;
	const faux = fauxProvider({
		provider: "faux",
		api: "faux",
		models: [
			{
				id: "faux-1",
				name: "Faux",
				contextWindow: 200000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			{
				id: "faux-2",
				name: "Faux 2",
				contextWindow: 200000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const start = async () => {
		const modelRuntime = await ModelRuntime.create({
			authPath: join(cwd, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
			refreshOnCreate: false,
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
			extensions: { mcp: false, marketplace: false, web: false, memory: false },
		});
		server = await serveHost({ runtime, socketPath: join(cwd, "host.sock") });
		client = await connectHost({ socketPath: server.socketPath, onAdmission: grantAdmission });
		return client.session("root");
	};
	try {
		writeFileSync(join(cwd, ".gitignore"), "*\n");
		execFileSync("git", ["init", "--quiet"], { cwd });
		writeFileSync(join(cwd, "source.ts"), "original");
		execFileSync("git", ["add", "--force", "source.ts"], { cwd });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"--allow-empty",
				"-m",
				"initial",
				"--quiet",
			],
			{ cwd },
		);
		faux.setResponses(
			Array.from({ length: 30 }, () => (context) => {
				const latest = [...context.messages].reverse().find((message) => message.role === "user");
				const prompt = JSON.stringify(latest?.content);
				if (prompt.includes("recovery child")) {
					childCalls++;
					return fauxAssistantMessage([fauxText("saved answer")], { stopReason: "stop" });
				}
				if (
					prompt.includes("start recovery") &&
					!JSON.stringify(context.messages).includes('"toolName":"SubagentWorkflow"')
				)
					return fauxAssistantMessage(
						[fauxToolCall("SubagentWorkflow", { script }, { id: "start-workflow" })],
						{ stopReason: "toolUse" },
					);
				return fauxAssistantMessage([fauxText("done")], { stopReason: "stop" });
			}),
		);
		let session = await start();
		const opened = await session.open({
			cwd,
			model: { provider: "faux", modelId: "faux-1" },
			tools: ["read"],
		});
		expect(opened.stages).toEqual({
			servicesMs: expect.any(Number),
			sessionMs: expect.any(Number),
			extensionsMs: expect.any(Number),
		});
		await session.send<"ok">({ type: "session.prompt", text: "start recovery" });
		const settled = async () => {
			for (let attempt = 0; attempt < 300; attempt++) {
				const { state } = await session.send<"state">({ type: "session.state" });
				const run = Object.values(state.workflowRuns ?? {}).find(
					(value) => value.name === "Recovery socket",
				);
				if (run?.status === "completed") return { run, state };
				await Bun.sleep(10);
			}
			throw new Error("Workflow did not settle");
		};
		const before = await settled();
		expect(childCalls).toBe(1);
		const usage = before.state.usageRequests
			?.filter((record) => record.childAgentId)
			.map((record) => record.requestId);
		expect(usage?.length).toBeGreaterThan(0);
		client?.close();
		await server?.stop();
		await runtime?.shutdown();
		session = await start();
		await session.open({
			cwd,
			sessionPath: opened.sessionPath,
			model: { provider: "faux", modelId: "faux-1" },
			tools: ["read"],
		});
		writeFileSync(join(cwd, "source.ts"), "changed");
		const changedSource = await session.send<"workflowRecoveryPreview">({
			type: "session.previewWorkflowRecovery",
			runId: before.run.id,
		});
		expect(changedSource.preview.reusableSteps).toEqual([]);
		expect(changedSource.preview.invalidated[0]?.reason).toBe("source changed");
		writeFileSync(join(cwd, "source.ts"), "original");
		await session.send<"toolNames">({ type: "session.setReadOnly", readOnly: true });
		const changedPolicy = await session.send<"workflowRecoveryPreview">({
			type: "session.previewWorkflowRecovery",
			runId: before.run.id,
		});
		expect(changedPolicy.preview.invalidated[0]?.reason).toBe("policyHash changed");
		await session.send<"toolNames">({ type: "session.setReadOnly", readOnly: false });
		await session.send<"state">({ type: "session.setModel", provider: "faux", modelId: "faux-2" });
		const changedModel = await session.send<"workflowRecoveryPreview">({
			type: "session.previewWorkflowRecovery",
			runId: before.run.id,
		});
		expect(changedModel.preview.invalidated[0]?.reason).toBe("model changed");
		await session.send<"state">({ type: "session.setModel", provider: "faux", modelId: "faux-1" });
		const journalPath = join(
			sessionTaskDir(cwd, opened.state.sessionId),
			`${before.run.id}.workflow.jsonl`,
		);
		const originalJournal = readFileSync(journalPath, "utf8");
		const [entry] = readJournal(journalPath);
		expect(entry.recovery.worktreeSource).not.toBe("unknown");
		appendJournal(journalPath, {
			...entry,
			recovery: {
				...entry.recovery,
				worktreeSource: { ...entry.recovery.worktreeSource, diffHash: "changed" },
			},
		});
		const changedWorktree = await session.send<"workflowRecoveryPreview">({
			type: "session.previewWorkflowRecovery",
			runId: before.run.id,
		});
		expect(changedWorktree.preview.invalidated[0]?.reason).toBe("worktreeSource changed");
		writeFileSync(journalPath, originalJournal);
		const { preview } = await session.send<"workflowRecoveryPreview">({
			type: "session.previewWorkflowRecovery",
			runId: before.run.id,
		});
		expect(preview.reusableSteps).toEqual([0]);
		const [first, second] = await Promise.all([
			session.send<"workflowRecoveryRun">({
				type: "session.resumeWorkflow",
				runId: before.run.id,
				mode: "continue",
			}),
			session.send<"workflowRecoveryRun">({
				type: "session.resumeWorkflow",
				runId: before.run.id,
				mode: "continue",
			}),
		]);
		expect(first.run.id).toBe(second.run.id);
		const after = await settled();
		expect(childCalls).toBe(1);
		expect(
			after.state.usageRequests
				?.filter((record) => record.childAgentId)
				.map((record) => record.requestId),
		).toEqual(usage);
	} finally {
		client?.close();
		await server?.stop();
		await runtime?.shutdown();
		rmSync(cwd, { recursive: true, force: true });
	}
}, 30000);
