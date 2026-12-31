/**
 * The host's table of helpers, and the extension record it is seeded from.
 *
 * Its own module, apart from `subagents.ts`, because `SessionState` carries it and
 * `subagents.ts` imports the message schemas, which would make the two a cycle.
 */
import { z } from "zod";

/**
 * The extension's own `custom` entry for a settled helper: its status and full result.
 *
 * Written into the parent session the moment a top-level helper ends, whether or not
 * anyone read it, which makes it the one durable fact about how a helper ended. Base
 * Pi keeps it as extension state rather than a message, so it never reaches a client
 * through the conversation; the host reads it to seed `SessionState.agentRuns`.
 */
export const SUBAGENT_RECORD_TYPE = "subagents:record";

export const AgentRunStateSchema = z.enum([
	"queued",
	"running",
	"completed",
	"error",
	"aborted",
	"stopped",
	"steered",
]);
export type AgentRunState = z.infer<typeof AgentRunStateSchema>;

/** The longest `resultPreview` a run carries. The full answer stays in the transcript. */
export const AGENT_RUN_PREVIEW_CHARS = 500;

export const AgentRoutingSchema = z.object({
	requested: z.object({
		model: z.string().optional(),
		role: z.string().optional(),
		effort: z.string().optional(),
	}),
	effective: z.object({ model: z.string(), effort: z.string() }),
	source: z.enum(["pin", "explicit", "role", "parent", "default"]),
	escalated: z.string().optional(),
	context: z
		.object({
			mode: z.enum(["brief", "inherit", "fresh", "resume"]),
			estimatedTokens: z.number().int().nonnegative(),
		})
		.optional(),
});
export type AgentRouting = z.infer<typeof AgentRoutingSchema>;

/** One helper as the host saw it. See `SessionState.agentRuns`. */
export const AgentRunSchema = z.object({
	id: z.string(),
	type: z.string().optional(),
	description: z.string().optional(),
	state: AgentRunStateSchema,
	background: z.boolean().optional(),
	startedAt: z.number().optional(),
	completedAt: z.number().optional(),
	durationMs: z.number().nonnegative().optional(),
	toolUses: z.number().optional(),
	routing: AgentRoutingSchema.optional(),
	totalTokens: z.number().optional(),
	resultPreview: z.string().optional(),
	error: z.string().optional(),
	/** The watchdog's latest verdict, while the helper still works. */
	checkin: z.string().optional(),
	/** Workflow run that owns this child, when it was workflow-spawned. */
	workflowId: z.string().optional(),
	/** Stable worker slot within the owning workflow run. */
	workflowIndex: z.int().nonnegative().optional(),
});
export type AgentRun = z.infer<typeof AgentRunSchema>;

/** The extension's word for how a helper ended, as one of ours. */
export function agentRunState(status: unknown, fallback: AgentRunState): AgentRunState {
	if (status === "failed") return "error";
	const parsed = AgentRunStateSchema.safeParse(status);
	return parsed.success ? parsed.data : fallback;
}

export function capPreview(text: string | undefined): string | undefined {
	const trimmed = text?.trim();
	if (!trimmed) return undefined;
	return trimmed.length > AGENT_RUN_PREVIEW_CHARS
		? `${trimmed.slice(0, AGENT_RUN_PREVIEW_CHARS)}…`
		: trimmed;
}

const RecordDataSchema = z.object({
	id: z.string().min(1),
	type: z.string().optional(),
	description: z.string().optional(),
	status: z.string(),
	result: z.string().optional(),
	error: z.string().optional(),
	startedAt: z.number().optional(),
	completedAt: z.number().optional(),
	routing: AgentRoutingSchema.optional(),
});

/**
 * A settled run from one `subagents:record` entry's `data`, or undefined for anything
 * that is not one. Parsed leniently because the payload belongs to the extension: a
 * field it adds is ignored, and one it drops leaves a gap rather than no run.
 */
export function agentRunFromRecord(data: unknown): AgentRun | undefined {
	const parsed = RecordDataSchema.safeParse(data);
	if (!parsed.success) return undefined;
	const record = parsed.data;
	const run: AgentRun = { id: record.id, state: agentRunState(record.status, "completed") };
	if (record.type !== undefined) run.type = record.type;
	if (record.description !== undefined) run.description = record.description;
	if (record.startedAt !== undefined) run.startedAt = record.startedAt;
	if (record.completedAt !== undefined) run.completedAt = record.completedAt;
	if (record.routing !== undefined) run.routing = record.routing;
	if (record.startedAt !== undefined && record.completedAt !== undefined) {
		run.durationMs = Math.max(0, record.completedAt - record.startedAt);
	}
	const preview = capPreview(record.result);
	if (preview !== undefined) run.resultPreview = preview;
	if (record.error !== undefined) run.error = record.error;
	return run;
}

/**
 * Every settled run a session file records, by agent id. The whole file, not the
 * current branch: a record on a branch the reader left still describes work that
 * finished. Later records win, because a resume reuses the id.
 */
export function agentRunsFromEntries(entries: readonly unknown[]): Record<string, AgentRun> {
	const runs: Record<string, AgentRun> = {};
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const { type, customType, data } = entry as {
			type?: unknown;
			customType?: unknown;
			data?: unknown;
		};
		if (type !== "custom" || customType !== SUBAGENT_RECORD_TYPE) continue;
		const run = agentRunFromRecord(data);
		if (run) runs[run.id] = run;
	}
	return runs;
}
