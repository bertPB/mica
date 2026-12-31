import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
	AgentRoutingSchema,
	type AgentRun,
	AgentRunSchema,
	agentRunState,
	agentRunsFromEntries,
	capPreview,
	type WorkflowRun,
	WorkflowRunSchema,
} from "@mica/protocol";

/**
 * What the watchdog says about one helper it looked at.
 *
 * Emitted by `subagentWatchdogExtension` on the same session bus, because the two
 * extensions are separate activations and this is the channel they already share
 * with pi-subagents. Every verdict travels, not only the alarming ones: a quiet
 * "OK: reading the failing test" is the only progress a backgrounded helper ever
 * reports, and it was being thrown away.
 */
export const AGENT_CHECKIN_EVENT = "mica:agent-checkin";

export type BackgroundWork = {
	/** Helpers and workflows still working, which keeps a quiet host alive. */
	ids: string[];
	/** Results of finished helpers that the agent has not been told of yet. */
	heldNotices: number;
	runs: Record<string, AgentRun>;
	workflowRuns: Record<string, WorkflowRun>;
	usage?: unknown;
	controlWorkflow: (workflowId: string, workerIndex?: number) => Promise<WorkflowControlResult>;
	recoverWorkflow: (runId: string, mode?: "continue" | "discard") => Promise<unknown>;
};

export type WorkflowControlResult = { found: boolean; accepted: boolean; alreadySettled?: boolean };

export const WORKFLOW_STATE_TYPE = "mica:workflow-state";
export const WORKFLOW_STATE_EVENT = "mica:workflow-change";
export const WORKFLOW_SNAPSHOT_REQUEST_EVENT = "mica:workflow-snapshot-request";
export const WORKFLOW_SNAPSHOT_EVENT = "mica:workflow-snapshot";
export const WORKFLOW_CONTROL_EVENT = "mica:workflow-control";
export const WORKFLOW_CONTROL_RESULT_EVENT = "mica:workflow-control-result";

type Fields = Record<string, unknown>;

const fieldsOf = (event: unknown): Fields =>
	typeof event === "object" && event !== null ? (event as Fields) : {};
const text = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() !== "" ? value : undefined;
const count = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const isLive = (run: AgentRun): boolean => run.state === "queued" || run.state === "running";
const isWorkflowLive = (run: WorkflowRun): boolean =>
	run.recovery === "live" && (run.status === "running" || run.status === "paused");

function workflowSnapshotsFromEntries(
	entries: readonly unknown[],
): Array<{ run: WorkflowRun; agents: AgentRun[] }> {
	const snapshots: Array<{ run: WorkflowRun; agents: AgentRun[] }> = [];
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const fields = entry as { type?: unknown; customType?: unknown; data?: unknown };
		if (fields.type !== "custom" || fields.customType !== WORKFLOW_STATE_TYPE) continue;
		if (typeof fields.data !== "object" || fields.data === null) continue;
		const data = fields.data as { run?: unknown; agents?: unknown };
		const parsedRun = WorkflowRunSchema.safeParse(data.run);
		if (!parsedRun.success) continue;
		const value = parsedRun.data;
		const interrupted =
			value.recovery === "live" && (value.status === "running" || value.status === "paused");
		const run = interrupted
			? { ...value, status: "interrupted" as const, recovery: "interrupted" as const }
			: value;
		const agents = Array.isArray(data.agents)
			? data.agents.flatMap((agent) => {
					const parsed = AgentRunSchema.safeParse(agent);
					if (!parsed.success) return [];
					const current = parsed.data;
					return interrupted && isLive(current)
						? [
								{
									...current,
									state: "aborted" as const,
									error: "Interrupted when the agent host restarted.",
								},
							]
						: [current];
				})
			: [];
		snapshots.push({ run, agents });
	}
	return snapshots;
}

/** A run about to go again: resume reuses the id, and how it ended last time is stale. */
function withoutOutcome(run: AgentRun): AgentRun {
	const {
		startedAt: _startedAt,
		completedAt: _completedAt,
		durationMs: _durationMs,
		toolUses: _toolUses,
		totalTokens: _totalTokens,
		resultPreview: _resultPreview,
		error: _error,
		checkin: _checkin,
		...rest
	} = run;
	return rest;
}

/**
 * The extension's current status for an agent, from the registry it publishes on
 * `globalThis` for other extensions (the watchdog reads it the same way). Undefined
 * when the extension is absent or no longer holds the record.
 */
function liveStatus(id: string): string | undefined {
	const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagents:manager")];
	if (typeof registry !== "object" || registry === null || !("getRecord" in registry))
		return undefined;
	const getRecord = (registry as { getRecord: (id: string) => { status?: unknown } | undefined })
		.getRecord;
	const status = getRecord(id)?.status;
	return typeof status === "string" ? status : undefined;
}

/**
 * Every helper this session has run, kept by the host and reported whole.
 *
 * The one owner of a helper's state. The conversation's account can be withheld or
 * lost: a collect suppresses the notice, a late collect after eviction says only
 * "Agent not found", and a branch can strand a notice on the abandoned side. The
 * lifecycle events fire regardless, and every settled helper leaves a
 * `subagents:record` in the session file, which seeds this table after a restart.
 *
 * One activation belongs to one resource loader/session, never to the whole host.
 */
export function backgroundWorkExtension(report: (work: BackgroundWork) => void): ExtensionFactory {
	return (pi) => {
		const runs = new Map<string, AgentRun>();
		const workflows = new Map<string, WorkflowRun>();
		const pendingControls = new Map<string, (result: WorkflowControlResult) => void>();
		let requestSequence = 0;
		let heldNotices = 0;
		const setWorkflowAgent = (workflowId: string, run: AgentRun, preserveSettled = false) => {
			const current = runs.get(run.id);
			const next =
				preserveSettled && current && !isLive(current)
					? {
							...run,
							...current,
							...(run.workflowId === undefined ? {} : { workflowId: run.workflowId }),
							...(run.workflowIndex === undefined ? {} : { workflowIndex: run.workflowIndex }),
						}
					: {
							...run,
							...(current?.routing !== undefined && run.routing === undefined
								? { routing: current.routing }
								: {}),
						};
			if (next.workflowIndex !== undefined) {
				for (const [id, previous] of runs) {
					if (
						id !== next.id &&
						previous.workflowId === workflowId &&
						previous.workflowIndex === next.workflowIndex
					) {
						runs.delete(id);
					}
				}
			}
			runs.set(next.id, next);
		};
		const controlWorkflow = (
			workflowId: string,
			workerIndex?: number,
		): Promise<WorkflowControlResult> => {
			const requestId = `workflow-control-${++requestSequence}`;
			return new Promise<WorkflowControlResult>((resolve) => {
				const timer = setTimeout(() => {
					pendingControls.delete(requestId);
					resolve({ found: false, accepted: false });
				}, 2_000);
				pendingControls.set(requestId, (result) => {
					clearTimeout(timer);
					resolve(result);
				});
				pi.events.emit(WORKFLOW_CONTROL_EVENT, {
					requestId,
					workflowId,
					...(workerIndex === undefined ? {} : { workerIndex }),
				});
			});
		};
		const recoverWorkflow = (runId: string, mode?: "continue" | "discard"): Promise<unknown> =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error("Workflow recovery request timed out")),
					10_000,
				);
				pi.events.emit("mica:workflow-recovery", {
					runId,
					mode,
					resolve: (value: unknown) => {
						clearTimeout(timer);
						resolve(value);
					},
					reject: (error: Error) => {
						clearTimeout(timer);
						reject(error);
					},
				});
			});
		const publish = (usage?: unknown) =>
			report({
				ids: [
					...[...runs.values()].filter(isLive).map((run) => run.id),
					...[...workflows.values()].filter(isWorkflowLive).map((run) => run.id),
				],
				heldNotices,
				runs: Object.fromEntries(runs),
				workflowRuns: Object.fromEntries(workflows),
				controlWorkflow,
				recoverWorkflow,
				...(usage === undefined ? {} : { usage }),
			});
		const applyWorkflowSnapshot = (value: unknown, notify = true, preserveSettled = false) => {
			if (typeof value !== "object" || value === null) return;
			const snapshot = value as { run?: unknown; agents?: unknown };
			const parsedRun = WorkflowRunSchema.safeParse(snapshot.run);
			if (!parsedRun.success) return;
			workflows.set(parsedRun.data.id, parsedRun.data);
			if (Array.isArray(snapshot.agents)) {
				for (const agent of snapshot.agents) {
					const parsed = AgentRunSchema.safeParse(agent);
					if (parsed.success && parsed.data.workflowId === parsedRun.data.id) {
						setWorkflowAgent(parsedRun.data.id, parsed.data, preserveSettled);
					}
				}
			}
			if (notify) publish();
		};
		const update = (
			event: unknown,
			change: (run: AgentRun, fields: Fields) => AgentRun | undefined,
		) => {
			const fields = fieldsOf(event);
			const id = text(fields.id);
			if (!id) return;
			const next = change(runs.get(id) ?? { id, state: "queued" }, fields);
			if (!next) return;
			const type = text(fields.type);
			const description = text(fields.description);
			runs.set(id, {
				...next,
				...(type ? { type } : {}),
				...(description ? { description } : {}),
			});
			publish();
		};

		pi.on("session_start", (_event, context) => {
			let seeded = false;
			for (const run of Object.values(agentRunsFromEntries(context.sessionManager.getEntries()))) {
				const current = runs.get(run.id);
				// A helper this process already saw start is newer than any record of it.
				if (current && isLive(current)) continue;
				runs.set(run.id, run);
				seeded = true;
			}
			for (const { run, agents } of workflowSnapshotsFromEntries(
				context.sessionManager.getEntries(),
			)) {
				workflows.set(run.id, run);
				for (const agent of agents) setWorkflowAgent(run.id, agent, true);
				seeded = true;
			}
			if (seeded) publish();
			pi.events.emit(WORKFLOW_SNAPSHOT_REQUEST_EVENT, {
				requestId: `workflow-snapshot-${++requestSequence}`,
			});
		});

		const unsubscribers = [
			pi.events.on("subagents:usage", (usage) => publish(usage)),
			pi.events.on("mica:held-notices", (held) => {
				heldNotices = Number(held);
				publish();
			}),
			pi.events.on("subagents:routing", (event) =>
				update(event, (run, fields) => {
					const routing = AgentRoutingSchema.safeParse(fields.routing);
					return routing.success ? { ...run, routing: routing.data } : undefined;
				}),
			),
			pi.events.on(WORKFLOW_STATE_EVENT, applyWorkflowSnapshot),
			pi.events.on(WORKFLOW_SNAPSHOT_EVENT, (event) => {
				const fields = fieldsOf(event);
				if (Array.isArray(fields.workflows)) {
					for (const snapshot of fields.workflows) applyWorkflowSnapshot(snapshot, false, true);
					if (fields.workflows.length > 0) publish();
				}
			}),
			pi.events.on(WORKFLOW_CONTROL_RESULT_EVENT, (event) => {
				const fields = fieldsOf(event);
				const requestId = text(fields.requestId);
				if (!requestId) return;
				const resolve = pendingControls.get(requestId);
				if (!resolve) return;
				pendingControls.delete(requestId);
				resolve({
					found: fields.found === true,
					accepted: fields.accepted === true,
					...(fields.alreadySettled === true ? { alreadySettled: true } : {}),
				});
			}),
			pi.events.on("subagents:created", (event) =>
				update(event, (run, fields) => {
					const background = fields.isBackground === true ? { background: true } : {};
					if (!runs.has(run.id) || isLive(run)) {
						return { ...run, state: run.state === "running" ? "running" : "queued", ...background };
					}
					/*
					 * Creation for a helper that already ended is one of two things: a very
					 * fast child whose spawn tool reports after it settled, or a resume. A
					 * resume can sit queued behind the concurrency limit without starting,
					 * so it cannot be told from the late report by what arrives next. The
					 * extension's own record says which: a resumed one is live again.
					 */
					const live = liveStatus(run.id);
					if (live !== "queued" && live !== "running") return undefined;
					return { ...withoutOutcome(run), state: live, ...background };
				}),
			),
			pi.events.on("subagents:started", (event) =>
				update(event, (run) => ({
					...withoutOutcome(run),
					state: "running",
					startedAt: Date.now(),
				})),
			),
			pi.events.on(AGENT_CHECKIN_EVENT, (event) =>
				update(event, (run, fields) => {
					const verdict = text(fields.verdict)?.trim();
					return verdict && isLive(run) ? { ...run, checkin: verdict } : undefined;
				}),
			),
			...(
				[
					["subagents:completed", "completed"],
					["subagents:failed", "error"],
				] as const
			).map(([name, fallback]) =>
				pi.events.on(name, (event) =>
					update(event, (run, fields) => {
						const { checkin: _checkin, ...rest } = run;
						const settled: AgentRun = {
							...rest,
							state: agentRunState(fields.status, fallback),
							completedAt: Date.now(),
						};
						const durationMs = count(fields.durationMs);
						const toolUses = count(fields.toolUses);
						const totalTokens = count(fieldsOf(fields.tokens).total);
						const resultPreview = capPreview(text(fields.result));
						const error = text(fields.error);
						if (durationMs !== undefined) settled.durationMs = durationMs;
						if (toolUses !== undefined) settled.toolUses = toolUses;
						if (totalTokens !== undefined) settled.totalTokens = totalTokens;
						if (resultPreview !== undefined) settled.resultPreview = resultPreview;
						if (error !== undefined) settled.error = error;
						return settled;
					}),
				),
			),
		];
		pi.on("session_shutdown", () => {
			for (const unsubscribe of unsubscribers) unsubscribe();
			for (const resolve of pendingControls.values()) resolve({ found: false, accepted: false });
			pendingControls.clear();
			heldNotices = 0;
			runs.clear();
			workflows.clear();
			publish();
		});
	};
}
