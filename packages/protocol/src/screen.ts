/** The `screen` tool, with which an agent operates Windows apps on a machine meant for agents. */
import { z } from "zod";

export const SCREEN_TOOL_NAME = "screen";

/** What a call tells everyone but the model. */
export const ScreenDetailsSchema = z.object({
	machine: z.string(),
	window: z.string().optional(),
	/** What the ids in the steps stood for, for the one who reads along. */
	names: z.record(z.string(), z.string()).optional(),
});
export type ScreenDetails = z.infer<typeof ScreenDetailsSchema>;
