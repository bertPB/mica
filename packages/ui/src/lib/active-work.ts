import type { ChatMessage, GitHubWatch, SessionState, WorkflowRun } from "@mica/protocol";
import { helperName, type SubagentRun, type SubagentRunState } from "./subagent-runs.ts";
import { resultsByCall } from "./timeline.ts";

export type ActiveWorkHelperState = SubagentRunState | "unavailable";

/** A model request the server holds back until a slot or a budget frees up. */
export type AdmissionHold = NonNullable<SessionState["admission"]>[number];

export type ActiveWorkHelper = {
	id: string;
	run: SubagentRun;
	name: string;
	state: ActiveWorkHelperState;
	activity?: string;
	elapsedMs?: number;
	transcriptAvailable: boolean;
};

export type ActiveWorkWorkflow = {
	run: WorkflowRun;
	helpers: ActiveWorkHelper[];
	live: boolean;
	/** The step it is on, in the workflow's own words. */
	phase?: string;
	elapsedMs?: number;
};

export type ActiveWorkModel = {
	helpers: ActiveWorkHelper[];
	workflows: ActiveWorkWorkflow[];
	/** Held requests that belong to none of the helpers: the chat's own. */
	holds: AdmissionHold[];
};

/** One piece of live work as the strip behind the reply box names it. */
export type LiveWork = {
	name: string;
	state: "waiting" | "running" | "queued";
	activity?: string | undefined;
	elapsedMs?: number | undefined;
};

export type ActiveWorkInput = {
	runs: readonly SubagentRun[];
	workflowRuns?: Readonly<Record<string, WorkflowRun>> | undefined;
	now: number;
	admission?: readonly AdmissionHold[];
};

const finiteNonNegative = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

export function formatDurationMs(durationMs: number | undefined): string | undefined {
	if (!finiteNonNegative(durationMs)) return undefined;
	const seconds = Math.floor(durationMs / 1_000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h ${minutes % 60}m`;
}

/**
 * How long a run or a whole turn took. One that took less than a second still took some
 * time, and `0s` reads as though nothing happened. Past a second the tenth is noise.
 */
export function formatElapsed(durationMs: number | undefined): string | undefined {
	if (durationMs !== undefined && durationMs < 50) return undefined;
	return durationMs !== undefined && durationMs < 1_000
		? formatStepDuration(durationMs)
		: formatDurationMs(durationMs);
}

/** Format a short tool duration without losing useful sub-second detail. */
export function formatStepDuration(durationMs: number | undefined): string | undefined {
	if (!finiteNonNegative(durationMs)) return undefined;
	if (durationMs < 10_000) return `${(durationMs / 1_000).toFixed(1)}s`;
	return formatDurationMs(durationMs);
}

export type LastHelperTool = {
	name: string;
	calledAt?: number;
	durationMs?: number;
	inProgress: boolean;
};

export function lastHelperTool(
	messages: readonly ChatMessage[],
	now: number,
	working: boolean,
): LastHelperTool | undefined {
	let latest:
		| { id: string; name: string; calledAt?: number; index: number; partIndex: number }
		| undefined;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const [partIndex, part] of message.content.entries()) {
			if (part.type !== "toolCall") continue;
			if (
				latest &&
				(message.index < latest.index ||
					(message.index === latest.index && partIndex <= latest.partIndex))
			)
				continue;
			const calledAt =
				Number.isFinite(message.timestamp) && message.timestamp > 0 ? message.timestamp : undefined;
			latest = {
				id: part.id,
				name: part.name,
				...(calledAt !== undefined ? { calledAt } : {}),
				index: message.index,
				partIndex,
			};
		}
	}
	if (!latest) return undefined;

	const result = resultsByCall(messages).get(latest.id);
	const elapsedMs =
		latest.calledAt === undefined
			? undefined
			: result
				? result.timestamp - latest.calledAt
				: working
					? now - latest.calledAt
					: undefined;
	return {
		name: latest.name || "tool call",
		...(latest.calledAt !== undefined ? { calledAt: latest.calledAt } : {}),
		...(finiteNonNegative(elapsedMs) ? { durationMs: elapsedMs } : {}),
		inProgress: result === undefined && working,
	};
}

/** Compact token counts, because a bar has room for a glance rather than a figure. */
export function formatTokens(tokens: number | undefined): string | undefined {
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return undefined;
	if (tokens < 1000) return `${Math.round(tokens)}`;
	if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
	return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function elapsedFrom(startedAt: number | undefined, now: number): number | undefined {
	if (!finiteNonNegative(startedAt) || !finiteNonNegative(now) || now < startedAt) return undefined;
	return now - startedAt;
}

function settled(state: SubagentRunState): boolean {
	return state !== "queued" && state !== "running" && state !== "background";
}

export function isLiveWorkflow(run: WorkflowRun): boolean {
	return run.recovery === "live" && (run.status === "running" || run.status === "paused");
}

export function isRecoverableWorkflow(run: WorkflowRun): boolean {
	return (
		run.status !== "discarded" &&
		(run.recovery === "interrupted" ||
			run.status === "interrupted" ||
			(run.status === "failed" && Boolean(run.error?.includes("side effects may have occurred"))))
	);
}

function workflowElapsed(run: WorkflowRun, now: number): number | undefined {
	if (isLiveWorkflow(run)) return elapsedFrom(run.startedAt, now);
	if (finiteNonNegative(run.durationMs)) return run.durationMs;
	return run.completedAt !== undefined ? elapsedFrom(run.startedAt, run.completedAt) : undefined;
}

function helperElapsed(run: SubagentRun, now: number): number | undefined {
	if (run.state === "queued") return undefined;
	if (!settled(run.state)) return elapsedFrom(run.startedAt, now);
	if (finiteNonNegative(run.durationMs)) return run.durationMs;
	if (finiteNonNegative(run.startedAt) && finiteNonNegative(run.completedAt)) {
		return run.completedAt >= run.startedAt ? run.completedAt - run.startedAt : undefined;
	}
	return undefined;
}

function helperSortGroup({ state }: ActiveWorkHelper): number {
	if (state === "background" || state === "running") return 0;
	if (state === "queued") return 1;
	return state === "completed" || state === "unavailable" ? 3 : 2;
}

function holdFor(run: SubagentRun, admission: readonly AdmissionHold[]): AdmissionHold | undefined {
	if (settled(run.state)) return undefined;
	return admission.find((hold) => hold.agentId && hold.agentId === (run.agentId ?? run.id));
}

export function buildHelperRows(
	runs: readonly SubagentRun[],
	now: number,
	workflowRuns?: Readonly<Record<string, WorkflowRun>>,
	admission: readonly AdmissionHold[] = [],
): ActiveWorkHelper[] {
	const workflowByChild = new Map<string, WorkflowRun>();
	for (const workflow of Object.values(workflowRuns ?? {})) {
		for (const id of workflow.childAgentIds) workflowByChild.set(id, workflow);
	}
	const uniqueRuns = [...new Map(runs.map((run) => [run.id, run])).values()];
	const rows = uniqueRuns.map((run) => {
		const workflow =
			(run.workflowId ? workflowRuns?.[run.workflowId] : undefined) ??
			workflowByChild.get(run.agentId ?? run.id) ??
			workflowByChild.get(run.id);
		const unavailable =
			workflow?.recovery === "unavailable" &&
			(run.state === "running" || run.state === "background");
		const state: ActiveWorkHelperState = unavailable ? "unavailable" : run.state;
		const elapsedMs = unavailable ? undefined : helperElapsed(run, now);
		const activity = holdFor(run, admission)?.reason ?? run.activity;
		return {
			id: run.id,
			run,
			name: helperName(run),
			state,
			...(activity ? { activity } : {}),
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
			transcriptAvailable: Boolean(
				run.outputFile ||
					run.agentId ||
					(run.toolCallId !== undefined && run.id !== run.toolCallId),
			),
		};
	});

	return rows.sort((left, right) => {
		const group = helperSortGroup(left) - helperSortGroup(right);
		const started = (left.run.startedAt ?? 0) - (right.run.startedAt ?? 0);
		return group || started || left.id.localeCompare(right.id);
	});
}

export function buildWorkflowRows(
	workflowRuns: Readonly<Record<string, WorkflowRun>> | undefined,
	helpers: readonly ActiveWorkHelper[],
	now: number,
): ActiveWorkWorkflow[] {
	return Object.values(workflowRuns ?? {})
		.map((run) => {
			const childIds = new Set(run.childAgentIds);
			const children = helpers
				.filter(
					(helper) =>
						run.id === helper.run.workflowId || childIds.has(helper.run.agentId ?? helper.id),
				)
				.sort(
					(left, right) =>
						(left.run.workflowIndex ?? Number.MAX_SAFE_INTEGER) -
							(right.run.workflowIndex ?? Number.MAX_SAFE_INTEGER) ||
						left.id.localeCompare(right.id),
				);
			const live = isLiveWorkflow(run);
			const elapsedMs = workflowElapsed(run, now);
			const phase =
				run.activePhaseTitle ??
				(run.activePhaseIndex === undefined
					? undefined
					: run.phases?.[run.activePhaseIndex]?.title);
			return {
				run,
				helpers: children,
				live,
				...(live && phase ? { phase } : {}),
				...(elapsedMs !== undefined ? { elapsedMs } : {}),
			};
		})
		.sort((left, right) => left.run.startedAt - right.run.startedAt);
}

export function buildActiveWorkModel(input: ActiveWorkInput): ActiveWorkModel {
	const admission = input.admission ?? [];
	const helpers = buildHelperRows(input.runs, input.now, input.workflowRuns, admission);
	const workflows = buildWorkflowRows(input.workflowRuns, helpers, input.now);
	const holds = admission.filter(
		(hold) => !helpers.some((helper) => holdFor(helper.run, [hold]) !== undefined),
	);
	return { helpers, workflows, holds };
}

/*
 * A job's detail is JSON written for the agent, or a sentence when a restart cut the job off.
 * The watch outlives the service record by days and across restarts, so the exit code is read
 * from here rather than from the record.
 */
function jobOutcome(detail: string | undefined): { reason?: string; cutOff?: boolean } {
	if (!detail) return {};
	try {
		const { exitCode, error } = JSON.parse(detail) as { exitCode: number | null; error?: string };
		return { reason: exitCode === null ? error : `Exit ${exitCode}` };
	} catch {
		return { reason: "Cut off by a restart", cutOff: true };
	}
}

/** What a watch is doing, and whether it can still be called off. */
export function describeWatch(
	watch: GitHubWatch,
	now: number,
): { live: boolean; activity?: string; elapsedMs?: number } {
	const live =
		watch.status !== "stopped" &&
		watch.delivery !== "started" &&
		(watch.status === "pending" || (!watch.job && watch.delivery === "queued"));
	const job = watch.job ? jobOutcome(watch.detail) : undefined;
	const activity =
		watch.delivery === "stopping"
			? "Stop requested"
			: watch.delivery === "queued" && !watch.job
				? "Follow-up queued"
				: watch.status === "stopped"
					? undefined
					: job
						? watch.status === "failed"
							? job.reason
							: undefined
						: (watch.detail ??
							(watch.url && watch.status === "pending" ? "Waiting for CI" : undefined));
	// A cut-off job is only found at the next start, so its end is not when it stopped running.
	const timed = watch.command !== undefined && !job?.cutOff;
	return {
		live,
		...(activity ? { activity } : {}),
		...(timed ? { elapsedMs: Math.max(0, (watch.finishedAt ?? now) - watch.createdAt) } : {}),
	};
}

/**
 * What is running, what is waiting its turn, and what waits on the user, which comes first.
 * Helpers of a workflow are counted by the workflow.
 */
export function liveWork(
	{ workflows, helpers, holds }: ActiveWorkModel,
	watches: readonly GitHubWatch[],
	now: number,
): LiveWork[] {
	const work: LiveWork[] = [];
	for (const { run, live, phase, elapsedMs } of workflows) {
		if (live) work.push({ name: run.name, state: "running", activity: phase, elapsedMs });
		else if (isRecoverableWorkflow(run))
			work.push({ name: run.name, state: "waiting", activity: "Interrupted" });
	}
	const inWorkflow = new Set(workflows.flatMap((workflow) => workflow.helpers));
	for (const helper of helpers) {
		if (inWorkflow.has(helper) || helper.state === "unavailable" || settled(helper.state)) continue;
		const { name, activity, elapsedMs } = helper;
		const state = helper.state === "queued" ? "queued" : "running";
		work.push({ name, state, activity, elapsedMs });
	}
	for (const watch of watches) {
		const { live, activity, elapsedMs } = describeWatch(watch, now);
		if (live) work.push({ name: watch.label, state: "running", activity, elapsedMs });
	}
	for (const hold of holds)
		work.push({ name: hold.reason, state: hold.status === "blocked" ? "waiting" : "queued" });
	const rank = { waiting: 0, running: 1, queued: 2 };
	return work.sort((left, right) => rank[left.state] - rank[right.state]);
}

/** How many helpers failed beside the ones still at work. An earlier failure is history. */
export function failedBeside(helpers: readonly ActiveWorkHelper[]): number {
	const since = Math.min(
		...helpers.flatMap(({ state, run }) =>
			state === "running" || state === "background" ? [run.startedAt ?? Infinity] : [],
		),
	);
	return helpers.filter(
		({ state, run }) =>
			(state === "error" || state === "interrupted") && (run.completedAt ?? 0) >= since,
	).length;
}
