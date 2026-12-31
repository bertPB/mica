import { z } from "zod";
import { SettingScopeSchema } from "./settings.ts";
import { ThinkingLevelSchema } from "./thinking.ts";

export const AgentDefinitionSchema = z.object({
	name: z.string(),
	displayName: z.string().optional(),
	description: z.string().optional(),
	model: z.string().optional(),
	thinking: ThinkingLevelSchema.optional(),
	tools: z.array(z.string()),
	prompt: z.string(),
	enabled: z.boolean(),
	builtIn: z.boolean(),
	scope: SettingScopeSchema.optional(),
	path: z.string().optional(),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;

export const AgentDefinitionInputSchema = AgentDefinitionSchema.pick({
	name: true,
	displayName: true,
	description: true,
	model: true,
	thinking: true,
	tools: true,
	prompt: true,
	enabled: true,
});
export type AgentDefinitionInput = z.infer<typeof AgentDefinitionInputSchema>;

export const AgentListResultSchema = z.object({ agents: z.array(AgentDefinitionSchema) });
export type AgentListResult = z.infer<typeof AgentListResultSchema>;
