import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
	DefaultResourceLoader,
	ModelRuntime,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { standaloneAdmission } from "./admission-fixture.ts";
import { createHostRuntime, MICA_SKILLS_PATH } from "./host.ts";

test("discovers the bundled mica skills", async () => {
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: mkdtempSync(join(tmpdir(), "mica-skills-test-")),
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalSkillPaths: [MICA_SKILLS_PATH],
	});
	await loader.reload();

	const skills = loader.getSkills().skills;
	expect(skills.map((skill) => skill.name)).toEqual(
		expect.arrayContaining(["mica-brainstorming", "mica-writing-plans", "mica-artifacts"]),
	);
	expect(loader.getSkills().diagnostics).toEqual([]);
});

test("hosted replace-mode Plan loaders inherit trusted skills and respect skill selection", async () => {
	const vendor = new URL(".", import.meta.resolve("@tintinweb/pi-subagents/package.json"));
	const { AgentManager } = await import(new URL("src/agent-manager.ts", vendor).href);
	const { registerAgents } = await import(new URL("src/agent-types.ts", vendor).href);
	const { DEFAULT_AGENTS } = await import(new URL("src/default-agents.ts", vendor).href);
	const plan = DEFAULT_AGENTS.get("Plan");
	if (!plan) throw new Error("missing Plan definition");
	const cwd = mkdtempSync(join(tmpdir(), "mica-plan-skills-"));
	const agentDir = join(cwd, "agent");
	const trustedSkills = join(cwd, "trusted-skills");
	mkdirSync(join(trustedSkills, "trusted-example"), { recursive: true });
	writeFileSync(
		join(trustedSkills, "trusted-example", "SKILL.md"),
		"---\nname: trusted-example\ndescription: A trusted test skill.\n---\nTest instructions.\n",
	);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	standaloneAdmission();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux = fauxProvider({
		provider: "plan-skills",
		api: "plan-skills",
		models: [{ id: "model", name: "Model", contextWindow: 200000, maxTokens: 8192 }],
	});
	runtime.registerNativeProvider(faux.provider);
	let selection: true | false | string[] = true;
	let checked = 0;
	const host = await createHostRuntime({
		cwd,
		agentDir,
		modelRuntime: runtime,
		settingsManager: SettingsManager.inMemory({
			defaultProvider: "plan-skills",
			defaultModel: "model",
		}),
		extensions: { subagents: false, mcp: false, marketplace: false, web: false, memory: false },
		resourceLoaderOptions: {
			additionalSkillPaths: [trustedSkills],
			appendSystemPrompt: ["PRIVATE_PARENT_PROMPT"],
			extensionFactories: [
				(pi) => {
					pi.registerCommand("check-plan-skills", {
						description: "test delegated loader",
						handler: async (_args, ctx) => {
							registerAgents(
								new Map([
									[
										"Plan",
										{ ...plan, skills: selection, extensions: false, persistSession: false },
									],
								]),
							);
							const manager = new AgentManager();
							faux.setResponses([fauxAssistantMessage([fauxText("planned")])]);
							const { record } = await manager.spawnAndWait(pi, ctx, "Plan", "Make a mockup", {
								description: "plan",
							});
							const names = record.session.resourceLoader
								.getSkills()
								.skills.map((skill: { name: string }) => skill.name);
							const included =
								selection === true ||
								(Array.isArray(selection) && selection.includes("mica-artifacts"));
							expect(names.includes("mica-artifacts")).toBe(included);
							expect(record.session.systemPrompt.includes("mica-artifacts")).toBe(included);
							expect(record.session.systemPrompt).not.toContain("PRIVATE_PARENT_PROMPT");
							expect(names.includes("trusted-example")).toBe(selection === true);
							expect(record.session.getActiveToolNames()).toContain("artifact");
							expect(record.session.getActiveToolNames()).not.toContain("write");
							expect(record.session.getActiveToolNames()).not.toContain("edit");
							if (selection === false) expect(names).toEqual([]);
							if (Array.isArray(selection)) expect(names).toEqual(selection);
							record.session.dispose();
							checked++;
						},
					});
				},
			],
		},
	});
	try {
		expect(existsSync(join(agentDir, "skills"))).toBe(false);
		await host.handle({
			type: "session.open",
			sessionKey: "root",
			cwd,
			readOnly: true,
			hostTools: [
				{
					name: "artifact",
					description: "Session artifact",
					parameters: { type: "object", properties: {} },
				},
			],
			model: { provider: "plan-skills", modelId: "model" },
		});
		for (selection of [true, false, ["mica-writing-plans"], ["mica-artifacts"]]) {
			await host.handle({ type: "session.prompt", sessionKey: "root", text: "/check-plan-skills" });
		}
		expect(checked).toBe(4);
	} finally {
		await host.shutdown();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(cwd, { recursive: true, force: true });
	}
}, 30000);
