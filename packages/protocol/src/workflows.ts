import { z } from "zod";

export const WorkflowPhaseSchema = z.object({
	title: z.string(),
	detail: z.string().optional(),
	model: z.string().optional(),
});
export type WorkflowPhase = z.infer<typeof WorkflowPhaseSchema>;

export const WorkflowRunStatusSchema = z.enum([
	"running",
	"paused",
	"completed",
	"failed",
	"killed",
	"interrupted",
	"discarded",
]);
export type WorkflowRunStatus = z.infer<typeof WorkflowRunStatusSchema>;

export const WorkflowRecoverySchema = z.enum(["live", "recorded", "interrupted", "unavailable"]);
export type WorkflowRecovery = z.infer<typeof WorkflowRecoverySchema>;

export const WorkflowRunSchema = z.object({
	id: z.string().min(1),
	name: z.string(),
	description: z.string().optional(),
	/** The parent tool call that started this run, if it was tool-started. */
	toolCallId: z.string().optional(),
	status: WorkflowRunStatusSchema,
	/** Whether this is a live snapshot, a persisted outcome, or unrecoverable work. */
	recovery: WorkflowRecoverySchema,
	/** A stop request was accepted; terminal status still waits for workflow settlement. */
	stopRequested: z.boolean().optional(),
	phases: z.array(WorkflowPhaseSchema).optional(),
	activePhaseIndex: z.int().nonnegative().optional(),
	activePhaseTitle: z.string().optional(),
	/** AgentRun ids owned by this workflow. These ids are transcript lookup handles, not paths. */
	childAgentIds: z.array(z.string()),
	startedAt: z.number().nonnegative(),
	completedAt: z.number().nonnegative().optional(),
	durationMs: z.number().nonnegative().optional(),
	agentCount: z.number().nonnegative().optional(),
	doneCount: z.number().nonnegative().optional(),
	totalTokens: z.number().nonnegative().optional(),
	toolUses: z.number().nonnegative().optional(),
	error: z.string().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRunSchema>;

export const WorkflowRecoveryPreviewSchema = z.object({
	reusableSteps: z.array(z.int().nonnegative()),
	invalidated: z.array(z.object({ step: z.int().nonnegative(), reason: z.string() })),
	interrupted: z.array(
		z.object({ step: z.int().nonnegative(), kind: z.enum(["agent", "gate"]), note: z.string() }),
	),
	legacy: z.boolean(),
});
export type WorkflowRecoveryPreview = z.infer<typeof WorkflowRecoveryPreviewSchema>;
