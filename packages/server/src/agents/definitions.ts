import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, parse } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
	type AgentDefinition,
	type AgentDefinitionInput,
	MicaError,
	type SettingScope,
	ThinkingLevelSchema,
} from "@mica/protocol";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function assertDirectory(cwd: string): void {
	if (!isAbsolute(cwd)) throw new MicaError("invalid_request", "cwd must be absolute");
}

function assertName(name: string): void {
	if (!NAME.test(name)) {
		throw new MicaError(
			"invalid_request",
			"agent names may contain only letters, numbers, dots, underscores, and hyphens",
		);
	}
}

function scopeDirectory(agentDir: string, cwd: string, scope: SettingScope): string {
	return scope === "global" ? join(agentDir, "agents") : join(cwd, ".pi", "agents");
}

function tools(value: unknown): string[] {
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	if (typeof value === "string")
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	return ["*"];
}

async function readDefinitions(directory: string, scope: SettingScope): Promise<AgentDefinition[]> {
	let entries: string[];
	try {
		entries = (await readdir(directory)).filter((entry) => entry.endsWith(".md"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}

	const definitions: AgentDefinition[] = [];
	for (const entry of entries.sort()) {
		const path = join(directory, entry);
		try {
			const parsed = parseFrontmatter<Record<string, unknown>>(await readFile(path, "utf8"));
			const frontmatter = parsed.frontmatter;
			const fallback = parse(entry).name;
			const name = typeof frontmatter.name === "string" ? frontmatter.name : fallback;
			if (!NAME.test(name)) continue;
			const thinking = ThinkingLevelSchema.safeParse(frontmatter.thinking);
			definitions.push({
				name,
				...(typeof frontmatter.display_name === "string"
					? { displayName: frontmatter.display_name }
					: {}),
				...(typeof frontmatter.description === "string"
					? { description: frontmatter.description }
					: {}),
				...(typeof frontmatter.model === "string" ? { model: frontmatter.model } : {}),
				...(thinking.success ? { thinking: thinking.data } : {}),
				tools: tools(frontmatter.tools),
				prompt: parsed.body.trim(),
				enabled: frontmatter.enabled !== false,
				builtIn: false,
				scope,
				path,
			});
		} catch {
			// pi-subagents also skips malformed agent files; keep the GUI consistent.
		}
	}
	return definitions;
}

async function existingPath(
	agentDir: string,
	cwd: string,
	scope: SettingScope,
	name: string,
): Promise<string | undefined> {
	const directories =
		scope === "project"
			? [join(cwd, ".pi", "agents"), join(cwd, ".agents", "agents")]
			: [join(agentDir, "agents")];
	const wanted = name.toLowerCase();
	for (const directory of directories) {
		const canonical = join(directory, `${name}.md`);
		try {
			await access(canonical);
			return canonical;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		const match = (await readDefinitions(directory, scope)).find(
			(agent) => agent.name.toLowerCase() === wanted,
		);
		if (match?.path) return match.path;
	}
	return undefined;
}

export async function listAgentDefinitions(
	agentDir: string,
	cwd: string,
	scope: SettingScope,
): Promise<{ agents: AgentDefinition[] }> {
	assertDirectory(cwd);
	const custom = new Map<string, AgentDefinition>();
	if (scope === "project") {
		for (const agent of await readDefinitions(join(cwd, ".agents", "agents"), scope)) {
			custom.set(agent.name.toLowerCase(), agent);
		}
	}
	for (const agent of await readDefinitions(scopeDirectory(agentDir, cwd, scope), scope)) {
		custom.set(agent.name.toLowerCase(), agent);
	}
	return { agents: [...custom.values()] };
}

function yamlValue(value: unknown): string {
	return JSON.stringify(value);
}

function render(frontmatter: Record<string, unknown>, prompt: string): string {
	const lines = Object.entries(frontmatter)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}: ${yamlValue(value)}`);
	return `---\n${lines.join("\n")}\n---\n\n${prompt.trim()}\n`;
}

export async function saveAgentDefinition(
	agentDir: string,
	cwd: string,
	scope: SettingScope,
	agent: AgentDefinitionInput,
	previousName?: string,
): Promise<{ agents: AgentDefinition[] }> {
	assertDirectory(cwd);
	assertName(agent.name);
	if (previousName) assertName(previousName);
	const previous = previousName
		? await existingPath(agentDir, cwd, scope, previousName)
		: undefined;
	if (previousName && !previous) {
		throw new MicaError("invalid_state", `agent ${previousName} no longer exists`);
	}
	const directory = previous ? dirname(previous) : scopeDirectory(agentDir, cwd, scope);
	const target = join(directory, `${agent.name}.md`);
	const existing =
		target === previous ? undefined : await existingPath(agentDir, cwd, scope, agent.name);
	if (existing && existing !== previous) {
		throw new MicaError("invalid_state", `agent ${agent.name} already exists`);
	}
	let frontmatter: Record<string, unknown> = {};
	if (previous) {
		frontmatter = parseFrontmatter<Record<string, unknown>>(
			await readFile(previous, "utf8"),
		).frontmatter;
	}
	frontmatter.name = agent.name;
	for (const [key, value] of [
		["display_name", agent.displayName],
		["description", agent.description],
		["model", agent.model],
		["thinking", agent.thinking],
	] as const) {
		if (value === "") delete frontmatter[key];
		else if (value !== undefined) frontmatter[key] = value;
	}
	frontmatter.tools = agent.tools;
	if (agent.enabled) delete frontmatter.enabled;
	else frontmatter.enabled = false;

	await mkdir(directory, { recursive: true });
	const temporary = join(directory, `.${agent.name}.${randomUUID()}.tmp`);
	await writeFile(temporary, render(frontmatter, agent.prompt), { mode: 0o600 });
	await rename(temporary, target);
	if (previous && previous !== target) await unlink(previous);
	return listAgentDefinitions(agentDir, cwd, scope);
}

export async function deleteAgentDefinition(
	agentDir: string,
	cwd: string,
	scope: SettingScope,
	name: string,
): Promise<{ agents: AgentDefinition[] }> {
	assertDirectory(cwd);
	const path = await existingPath(agentDir, cwd, scope, name);
	if (path) await unlink(path);
	return listAgentDefinitions(agentDir, cwd, scope);
}
