/** Legacy action run frames retained for reading old transcripts. */
import { z } from "zod";

export const ActionRunStatusSchema = z.enum(["running", "completed", "failed", "cancelled"]);
export type ActionRunStatus = z.infer<typeof ActionRunStatusSchema>;

/** Authoritative state of one action execution. */
export const ActionRunSchema = z.object({
	runId: z.uuid(),
	actionId: z.uuid(),
	status: ActionRunStatusSchema,
	cwd: z.string().min(1),
	output: z.string(),
	outputBytes: z.number().int().nonnegative(),
	truncated: z.boolean(),
	startedAt: z.number().int().nonnegative(),
	finishedAt: z.number().int().nonnegative().optional(),
	exitCode: z.number().int().optional(),
	timedOut: z.boolean().optional(),
	error: z.string().optional(),
});
export type ActionRun = z.infer<typeof ActionRunSchema>;
