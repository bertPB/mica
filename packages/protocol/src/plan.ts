/**
 * Planning is exploratory intent, independent of tool permissions and draft existence.
 * Draft publication returns immediately and does not authorize implementation.
 * Drafts travel as tool arguments for review; approved plans are persisted by the server.
 */
import { z } from "zod";
import { ThinkingLevelSchema } from "./thinking.ts";

/**
 * Planning intent. `plan_paused` sets exploration aside without discarding the draft.
 * Turning planning off does not start implementation or remove the document.
 */
export const PlanModeSchema = z.enum(["none", "plan", "plan_paused"]);
export type PlanMode = z.infer<typeof PlanModeSchema>;

/**
 * How the approved plan is meant to be carried out.
 *
 * `iterative` takes the steps one at a time; `parallel` hands them out at once. It
 * changes what the transcript underneath will look like, so it is worth showing.
 */
export const PlanWorkflowSchema = z.enum(["parallel", "iterative"]);
export type PlanWorkflow = z.infer<typeof PlanWorkflowSchema>;

/**
 * The current reviewable draft. `approvalId` identifies its publication revision.
 * Each successful publication replaces the document and issues a fresh ID.
 * The content travels with the event so review does not require a file read.
 */
export const PendingPlanApprovalSchema = z.object({
	approvalId: z.string(),
	title: z.string(),
	planContent: z.string(),
});
export type PendingPlanApproval = z.infer<typeof PendingPlanApprovalSchema>;

/**
 * Everything about a session's plan, in one shape.
 *
 * Carried on the session state as well as pushed, so a client that reconnects mid-plan
 * recovers by asking rather than by having kept the frames. A browser tab reconnects
 * often, so this is the ordinary case and not the edge.
 */
export const PlanStateSchema = z.object({
	mode: PlanModeSchema,
	workflow: PlanWorkflowSchema.optional(),
	/**
	 * The current reviewable draft, without its content, independent of planning intent.
	 * The full text arrives with publication or an explicit plan fetch.
	 */
	awaitingApproval: PendingPlanApprovalSchema.omit({ planContent: true }).optional(),
	/** The plan itself, when asked for. */
	content: z.string().optional(),
});
export type PlanState = z.infer<typeof PlanStateSchema>;

/**
 * What resolving a plan approval leaves the host attached to.
 *
 * Approving without preserving context starts execution in a fresh omp session. The
 * plan itself remains on the originating session, while the execution identity lets a
 * host move its live attachment and UI to the conversation that is now doing the work.
 */
export const PlanApprovalResolutionSchema = z.object({
	plan: PlanStateSchema,
	executionSessionId: z.string().optional(),
	executionSessionPath: z.string().optional(),
});
export type PlanApprovalResolution = z.infer<typeof PlanApprovalResolutionSchema>;

/**
 * What the user decided.
 *
 * `approve` explicitly starts the matching draft revision. `reject` discards it.
 * `refine` retains the draft and routes feedback through ordinary conversation.
 * None of these decisions answers a blocked tool call.
 */
export const PlanDecisionSchema = z.discriminatedUnion("decision", [
	z.object({
		decision: z.literal("approve"),
		/**
		 * Preserve the exploration context by default. Only explicit false requests
		 * a fresh execution session.
		 */
		preserveContext: z.boolean().optional(),
		/** Summarize the conversation before executing. Only meaningful when preserving it. */
		compactBeforeExecute: z.boolean().optional(),
		/**
		 * Hand execution to a different model than the one that planned.
		 *
		 * A role name, not a model: `default`, `slow`, `smol` and so on. A role the user
		 * has not configured resolves to nothing and is ignored in silence, so a client
		 * should offer only roles it knows are set.
		 */
		executionModelRole: z.string().optional(),
		/**
		 * Use this edited content for both execution and the persisted approved plan.
		 */
		editedContent: z.string().optional(),
	}),
	z.object({
		decision: z.enum(["refine", "reject"]),
		/** Why. Sent to the agent as an ordinary message when refining. */
		feedback: z.string().optional(),
	}),
]);
export type PlanDecision = z.infer<typeof PlanDecisionSchema>;

/** How a settled approval turned out. */
export const PlanApprovalResultSchema = z.object({
	approvalId: z.string(),
	decision: z.enum(["approve", "refine", "reject"]),
	/** Whether the agent actually started work. False for refine and reject. */
	executionDispatched: z.boolean(),
	/** Present when the decision asked for compaction first. */
	compaction: z.string().optional(),
});
export type PlanApprovalResult = z.infer<typeof PlanApprovalResultSchema>;

/**
 * A model role the user has configured.
 *
 * A role names a model indirectly. `default` is the model a new session starts on,
 * and it is base Pi's own default rather than a copy of it. Approving a plan can hand
 * the work to any other role named here.
 *
 * Only configured roles are listed. An unknown role is ignored in silence further
 * down, so offering one would be a control that appears to work and does not.
 */
export const ModelRoleSchema = z.object({
	role: z.string(),
	/** `provider/model`. */
	model: z.string(),
	/** Pinned effort for this role, applied with the model when a plan hands over. */
	thinking: ThinkingLevelSchema.optional(),
	scope: z.enum(["global", "project"]),
});
export type ModelRole = z.infer<typeof ModelRoleSchema>;
