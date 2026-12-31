import { z } from "zod";
import { SettingScopeSchema } from "./settings.ts";

export const SkillInfoSchema = z.object({
	name: z.string(),
	description: z.string(),
	/** Absolute path to the skill's Markdown file. */
	path: z.string(),
	scope: SettingScopeSchema,
	disableModelInvocation: z.boolean(),
	source: z.enum(["local", "configured", "package", "marketplace"]),
	editable: z.boolean(),
});
export type SkillInfo = z.infer<typeof SkillInfoSchema>;

/** Effective, enabled skills after native discovery and collision resolution. */
export const SkillListResultSchema = z.object({
	skills: z.array(SkillInfoSchema),
	directories: z.object({ global: z.string(), project: z.string().optional() }),
});
export type SkillListResult = z.infer<typeof SkillListResultSchema>;

export type SkillFile = { content: string; revision: string };
export type SkillSaveResult = { path: string; inventory: SkillListResult | null };
