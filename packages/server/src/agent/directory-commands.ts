/**
 * The slash commands a directory offers, read without starting a child.
 *
 * Base Pi exposes skills as a directory resource, but it exposes slash commands through
 * a live session's `getCommands`. A new-session composer has no session, so this adapter
 * advertises only the skill commands that can be discovered without one.
 */
import type { SlashCommand } from "@mica/protocol";
import type { SettingsStore } from "../settings/store.ts";
import { listSkillsForDirectory } from "./directory-skills.ts";

export async function listCommandsForDirectory(
	cwd: string,
	settings: SettingsStore,
	agentDir: string,
): Promise<SlashCommand[]> {
	const trusted = await settings.projectTrusted(cwd);
	const { skills } = await listSkillsForDirectory(trusted ? cwd : undefined, agentDir);
	const commands: SlashCommand[] = [];
	for (const skill of skills) {
		commands.push({
			name: `skill:${skill.name}`,
			description: skill.description,
			source: "skill",
		});
	}
	// Base Pi exposes builtins only from a live session, so directory builtins are omitted.
	// Base Pi has no directory-only file-command builder, so file commands are omitted.
	return commands;
}
