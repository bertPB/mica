import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setProjectTrusted } from "./project-trust.ts";

afterEach(() => setProjectTrusted(undefined));

const vendor = (name: string, path: string) =>
	import(new URL(path, import.meta.resolve(`${name}/package.json`)).href);

test("the bundled extensions read a folder's own files only once it is trusted", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mica-trust-"));
	const files: Record<string, string> = {
		".pi/agents/own.md": "---\nname: own\ndescription: Own\nextensions: ./own.ts\n---\nWork.",
		".agents/agents/shared.md": "---\nname: shared\ndescription: Shared\n---\nWork.",
		".pi/workflows/own.js": "export const meta = {};",
		".pi/subagents.json": JSON.stringify({ maxConcurrent: 7 }),
		".pi/skills/own.md": "Own skill",
		".pi/settings.json": JSON.stringify({ enabledModels: ["own/model"] }),
	};
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), content);
	}
	const subagents = "@tintinweb/pi-subagents";
	const { loadCustomAgents } = await vendor(subagents, "src/custom-agents.ts");
	const { savedWorkflowRoots } = await vendor(subagents, "src/workflow/saved.ts");
	const { loadSettings } = await vendor(subagents, "src/settings.ts");
	const { preloadSkills } = await vendor(subagents, "src/skill-loader.ts");
	const { readEnabledModels } = await vendor(subagents, "src/enabled-models.ts");
	const { locationsFor } = await vendor(
		"pi-claude-marketplace",
		"extensions/pi-claude-marketplace/persistence/locations.ts",
	);
	const read = () => ({
		agents: loadCustomAgents(cwd).has("own") || loadCustomAgents(cwd).has("shared"),
		workflows: savedWorkflowRoots(cwd).some((root: string) => root.startsWith(cwd)),
		settings: loadSettings(cwd).maxConcurrent === 7,
		skills: preloadSkills(["own"], cwd)[0].content === "Own skill",
		models: readEnabledModels(cwd)?.includes("own/model") ?? false,
		plugins: locationsFor("project", cwd).scopeRoot.startsWith(cwd),
	});
	const all = (value: boolean) => ({
		agents: value,
		workflows: value,
		settings: value,
		skills: value,
		models: value,
		plugins: value,
	});

	const { withStateGuard } = await vendor(
		"pi-claude-marketplace",
		"extensions/pi-claude-marketplace/transaction/with-state-guard.ts",
	);
	const install = () => withStateGuard(locationsFor("project", cwd), () => "installed");

	setProjectTrusted(false);
	expect(read()).toEqual(all(false));
	expect(install()).rejects.toThrow("not trusted");
	setProjectTrusted(true);
	expect(read()).toEqual(all(true));
	expect(await install()).toBe("installed");
});
