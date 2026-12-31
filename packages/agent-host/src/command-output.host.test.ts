import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { AdmissionClient, setAdmissionClient } from "./admission.ts";
import { createHostRuntime } from "./host.ts";

test("trusted child bash inherits reduction, approval ordering, and raw artifacts without child extensions", async () => {
	const directory = await mkdtemp(join(tmpdir(), "mica-child-rtk-"));
	const previousPath = process.env.PATH;
	const previousCwd = process.cwd();
	const agentDir = join(directory, "agent");
	await mkdir(join(directory, ".pi", "agents"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "off",
		}),
	);
	await writeFile(
		join(directory, ".pi", "agents", "rtk-child.md"),
		"---\nname: rtk-child\ndescription: Test trusted bash\ntools: all\nextensions: false\n---\nRun the requested command.\n",
	);
	await writeFile(join(directory, "git"), '#!/bin/sh\nprintf "verbose detail\\nsummary\\n"\n', {
		mode: 0o700,
	});
	await writeFile(
		join(directory, "rtk"),
		'#!/bin/sh\nif [ "$1" = "--version" ]; then printf "rtk 0.51.0\\n"; exit 0; fi\nif [ "$1" = "rewrite" ]; then printf "rtk run %s" "$2"; exit 3; fi\nshift\n"$@" | tail -n 1\n',
		{ mode: 0o700 },
	);
	process.env.PATH = `${directory}:${previousPath}`;
	process.chdir(directory);
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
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
				name: "Faux",
				contextWindow: 200000,
				maxTokens: 8192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	runtime.registerNativeProvider(faux.provider);
	let details: unknown;
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"Agent",
					{
						prompt: "Run fixture",
						description: "Fixture",
						subagent_type: "rtk-child",
						run_in_background: false,
					},
					{ id: "agent-child" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxToolCall("bash", { command: "git status" }, { id: "child-bash" })], {
			stopReason: "toolUse",
		}),
		(context) => {
			const result = context.messages.findLast((message) => message.role === "toolResult");
			if (result?.role === "toolResult") details = result.details;
			return fauxAssistantMessage([fauxText("child done")], { stopReason: "stop" });
		},
		fauxAssistantMessage([fauxText("done")], { stopReason: "stop" }),
	]);
	const host = await createHostRuntime({
		cwd: directory,
		agentDir,
		modelRuntime: runtime,
		extensions: { subagents: true, mcp: false, marketplace: false, web: false, memory: false },
	});
	const approvals: unknown[] = [];
	const approvalIds: string[] = [];
	host.onPush((push) => {
		if (push.type !== "approval.request") return;
		if (push.toolName === "bash") approvals.push(push.input);
		if (push.toolName === "bash") approvalIds.push(push.requestId);
		host.resolveApproval(push.sessionKey, push.requestId, true);
	});
	try {
		const admission = new AdmissionClient((frame) => {
			if (frame.type === "admission.acquire")
				admission.receive({ type: "admission.granted", requestId: frame.requestId });
		});
		setAdmissionClient(admission);
		await host.handle({
			type: "session.open",
			sessionKey: "root",
			cwd: directory,
			model: { provider: "faux", modelId: "faux-1" },
			approvalGate: true,
		});
		await host.handle({ type: "session.prompt", sessionKey: "root", text: "Run the child." });
		expect(approvals).toEqual([
			expect.objectContaining({
				originalCommand: "git status",
				effectiveCommand: "rtk run git status",
			}),
		]);
		expect(approvalIds).toHaveLength(1);
		expect(approvalIds[0]).not.toBe("child-bash:approval");
		const metadata = (
			details as { commandOutput: { rawLogPath: string; effectiveCommand: string } }
		).commandOutput;
		expect(metadata.effectiveCommand).toBe("rtk run git status");
		expect(await readFile(metadata.rawLogPath, "utf8")).toBe("verbose detail\nsummary\n");
	} finally {
		await host.shutdown();
		setAdmissionClient(undefined);
		process.env.PATH = previousPath;
		process.chdir(previousCwd);
		await rm(directory, { recursive: true, force: true });
	}
}, 30000);
