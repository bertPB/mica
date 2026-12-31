import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deleteAgentDefinition, listAgentDefinitions, saveAgentDefinition } from "./definitions.ts";

async function roots() {
	const root = await mkdtemp(join(tmpdir(), "mica-agents-"));
	return { agentDir: join(root, "pi"), cwd: join(root, "project") };
}

describe("agent definitions", () => {
	test("lists project agents with .pi overriding .agents", async () => {
		const { agentDir, cwd } = await roots();
		await mkdir(join(cwd, ".agents", "agents"), { recursive: true });
		await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
		await Bun.write(
			join(cwd, ".agents", "agents", "review.md"),
			"---\nname: review\nmodel: haiku\n---\n\nShared prompt\n",
		);
		await Bun.write(
			join(cwd, ".pi", "agents", "review.md"),
			"---\nname: review\ndisplay_name: Reviewer\nmodel: opus\ntools: [read, grep]\n---\n\nProject prompt\n",
		);

		const result = await listAgentDefinitions(agentDir, cwd, "project");
		expect(result.agents).toHaveLength(1);
		expect(result.agents[0]).toMatchObject({ name: "review", builtIn: false });
		expect(result.agents.at(-1)).toMatchObject({
			name: "review",
			displayName: "Reviewer",
			model: "opus",
			tools: ["read", "grep"],
			prompt: "Project prompt",
		});
	});

	test("finds an agent by frontmatter name when its filename differs", async () => {
		const { agentDir, cwd } = await roots();
		const directory = join(agentDir, "agents");
		await mkdir(directory, { recursive: true });
		await Bun.write(join(directory, "explore.md"), "---\nname: Explore\n---\n\nOriginal prompt\n");

		const saved = await saveAgentDefinition(
			agentDir,
			cwd,
			"global",
			{ name: "Explore", tools: ["read"], prompt: "Updated prompt", enabled: true },
			"Explore",
		);
		expect(saved.agents).toHaveLength(1);
		expect(await readFile(join(directory, "Explore.md"), "utf8")).toContain("Updated prompt");
		await expect(readFile(join(directory, "explore.md"))).rejects.toThrow();
	});

	test("saves, renames, preserves unknown frontmatter, and deletes", async () => {
		const { agentDir, cwd } = await roots();
		const directory = join(cwd, ".pi", "agents");
		await mkdir(directory, { recursive: true });
		await Bun.write(
			join(directory, "old.md"),
			"---\nname: old\nmax_turns: 12\n---\n\nOld prompt\n",
		);

		const saved = await saveAgentDefinition(
			agentDir,
			cwd,
			"project",
			{
				name: "reviewer",
				displayName: "Reviewer",
				model: "anthropic/claude-opus-5",
				thinking: "high",
				tools: ["read", "grep"],
				prompt: "Review it.",
				enabled: true,
			},
			"old",
		);
		expect(saved.agents.some((agent) => agent.name === "reviewer")).toBe(true);
		const content = await readFile(join(directory, "reviewer.md"), "utf8");
		expect(content).toContain("max_turns: 12");
		expect(content).toContain('display_name: "Reviewer"');
		expect(content).toContain("Review it.");
		await expect(readFile(join(directory, "old.md"), "utf8")).rejects.toThrow();

		const deleted = await deleteAgentDefinition(agentDir, cwd, "project", "reviewer");
		expect(deleted.agents.some((agent) => agent.name === "reviewer")).toBe(false);
	});

	test("edits and deletes definitions from the workspace fallback", async () => {
		const { agentDir, cwd } = await roots();
		const directory = join(cwd, ".agents", "agents");
		await mkdir(directory, { recursive: true });
		await Bun.write(join(directory, "shared.md"), "---\nname: shared\nmax_turns: 4\n---\n\nOld\n");

		await saveAgentDefinition(
			agentDir,
			cwd,
			"project",
			{ name: "renamed", tools: ["read"], prompt: "New", enabled: true },
			"shared",
		);
		expect(await readFile(join(directory, "renamed.md"), "utf8")).toContain("max_turns: 4");
		await deleteAgentDefinition(agentDir, cwd, "project", "renamed");
		await expect(readFile(join(directory, "renamed.md"), "utf8")).rejects.toThrow();
	});
	test("rejects path-like names", async () => {
		const { agentDir, cwd } = await roots();
		await expect(
			saveAgentDefinition(agentDir, cwd, "project", {
				name: "../escape",
				tools: ["read"],
				prompt: "no",
				enabled: true,
			}),
		).rejects.toThrow("agent names");
	});
});
