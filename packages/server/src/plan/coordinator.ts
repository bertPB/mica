import type { HostToolSpec } from "@mica/agent-host";
import type {
	PendingPlanApproval,
	PlanDecision,
	PlanMode,
	PlanState,
	PlanWorkflow,
	SessionEvent,
} from "@mica/protocol";

export const PLAN_TOOL_NAME = "propose_plan";

export type PlanEntry = {
	mode: PlanMode;
	awaiting?: PendingPlanApproval;
};

type Entry = PlanEntry & {
	workflow?: PlanWorkflow;
	content?: string;
};

export type PlanCoordinatorOptions = {
	onSessionEvent: (sessionId: string, event: SessionEvent) => void;
	clock?: () => number;
};

export class PlanCoordinator {
	#entries = new Map<string, Entry>();
	#options: PlanCoordinatorOptions;
	#clock: () => number;
	#counter = 0;

	constructor(options: PlanCoordinatorOptions) {
		this.#options = options;
		this.#clock = options.clock ?? (() => Date.now());
	}

	setMode(sessionId: string, mode: PlanMode, options: { workflow?: PlanWorkflow } = {}): PlanState {
		const entry = this.#entryFor(sessionId);
		entry.mode = mode;
		if (options.workflow) entry.workflow = options.workflow;
		const state = this.stateFor(sessionId);
		this.#options.onSessionEvent(sessionId, { type: "plan.state", state });
		return state;
	}

	stateFor(sessionId: string, full = false): PlanState {
		const entry = this.#entries.get(sessionId);
		if (!entry) return { mode: "none" };
		const awaiting = entry.awaiting;
		return {
			mode: entry.mode,
			...(entry.workflow ? { workflow: entry.workflow } : {}),
			...(awaiting
				? { awaitingApproval: { approvalId: awaiting.approvalId, title: awaiting.title } }
				: {}),
			...(full && entry.content !== undefined ? { content: entry.content } : {}),
		};
	}

	isPlanning(sessionId: string): boolean {
		return this.#entries.get(sessionId)?.mode === "plan";
	}

	publishDraft(input: {
		sessionId: string;
		title: string;
		planContent: string;
		signal?: AbortSignal;
	}): PendingPlanApproval | undefined {
		if (input.signal?.aborted || !input.planContent.trim()) return undefined;
		const entry = this.#entryFor(input.sessionId);
		this.#counter += 1;
		const approval: PendingPlanApproval = {
			approvalId: `plan_${this.#clock().toString(36)}_${this.#counter}`,
			title: input.title,
			planContent: input.planContent,
		};
		entry.awaiting = approval;
		entry.content = approval.planContent;
		this.#announce(input.sessionId, approval);
		return { ...approval };
	}

	getPendingApproval(sessionId: string): PendingPlanApproval | undefined {
		const approval = this.#entries.get(sessionId)?.awaiting;
		return approval ? { ...approval } : undefined;
	}

	/** Roll back a consumed draft only when no newer publication has replaced it. */
	restoreApproval(sessionId: string, approval: PendingPlanApproval): void {
		const entry = this.#entryFor(sessionId);
		if (entry.awaiting) return;
		entry.awaiting = { ...approval };
		entry.content = approval.planContent;
		this.#announce(sessionId, approval);
	}

	resolve(sessionId: string, approvalId: string, decision: PlanDecision): boolean {
		const entry = this.#entries.get(sessionId);
		const awaiting = entry?.awaiting;
		if (!entry || !awaiting || awaiting.approvalId !== approvalId) return false;
		if (decision.decision === "approve") {
			entry.content = decision.editedContent ?? awaiting.planContent;
			delete entry.awaiting;
		} else if (decision.decision === "reject") {
			delete entry.awaiting;
			delete entry.content;
		}
		this.#options.onSessionEvent(sessionId, {
			type: "plan.approval.settled",
			result: {
				approvalId,
				decision: decision.decision,
				executionDispatched: decision.decision === "approve",
			},
		});
		this.#options.onSessionEvent(sessionId, {
			type: "plan.state",
			state: this.stateFor(sessionId),
		});
		return true;
	}

	/** Explicit session deletion, not routine host detach. */
	forget(sessionId: string): void {
		this.#entries.delete(sessionId);
	}

	hostToolFor(sessionId: string): HostToolSpec & {
		execute: (params: unknown, signal: AbortSignal) => Promise<{ output: string }>;
	} {
		return {
			name: PLAN_TOOL_NAME,
			label: "Propose plan",
			description:
				"Publish or update a draft for user review. Returns immediately without authorizing implementation. Conversation and research can continue.",
			promptSnippet:
				"Use mica-writing-plans when publishing a useful draft. Include agreed direction, alternatives or open questions, and detail proportional to the task. Publication does not authorize implementation.",
			parameters: {
				type: "object",
				properties: {
					title: { type: "string", description: "A short title for the plan" },
					plan: { type: "string", description: "The plan itself, as markdown" },
				},
				required: ["title", "plan"],
			},
			execute: async (params, signal) => ({
				output: await this.executeHostTool(sessionId, params, signal),
			}),
		};
	}

	async executeHostTool(sessionId: string, input: unknown, signal: AbortSignal): Promise<string> {
		let title = "";
		let planContent = "";
		if (input && typeof input === "object") {
			if ("title" in input && typeof input.title === "string") title = input.title;
			if ("plan" in input && typeof input.plan === "string") planContent = input.plan;
		}
		if (!planContent.trim()) {
			return "The plan was empty. Write the plan out in full and call this again.";
		}
		if (signal.aborted) return "Draft publication was cancelled. The existing draft is unchanged.";
		if (!this.isPlanning(sessionId))
			return "Planning is not enabled. The existing draft is unchanged.";
		this.publishDraft({ sessionId, title, planContent, signal });
		return "Draft published for review. Continue discussion or research as needed; publication does not authorize implementation.";
	}

	#announce(sessionId: string, approval: PendingPlanApproval): void {
		this.#options.onSessionEvent(sessionId, {
			type: "plan.approval.requested",
			approval: { ...approval },
		});
		this.#options.onSessionEvent(sessionId, {
			type: "plan.state",
			state: this.stateFor(sessionId),
		});
	}

	#entryFor(sessionId: string): Entry {
		const existing = this.#entries.get(sessionId);
		if (existing) return existing;
		const entry: Entry = { mode: "none" };
		this.#entries.set(sessionId, entry);
		return entry;
	}
}
