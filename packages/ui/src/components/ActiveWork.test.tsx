import { describe, expect, test } from "bun:test";
import type { WorkflowRun } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentRun } from "../lib/subagent-runs.ts";
import { useStore } from "../store.ts";
import {
	ActiveWork,
	type ActiveWorkProps,
	filterDismissedSubagentRuns,
	isDismissibleSubagentState,
} from "./ActiveWork.tsx";

function helper(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "agent-1",
		toolCallId: "call-agent-1",
		state: "running",
		background: false,
		type: "general-purpose",
		displayName: "Parser worker",
		description: "Review parser",
		activity: "Inspecting parser",
		startedAt: 1_000,
		...overrides,
	};
}

function workflow(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
	return {
		id: "workflow-1",
		name: "Review batch",
		status: "running",
		recovery: "live",
		childAgentIds: [],
		startedAt: 1_000,
		...overrides,
	};
}

const render = (props: Partial<ActiveWorkProps>) =>
	renderToStaticMarkup(<ActiveWork sessionId="s1" runs={[]} {...props} />);
/** The strip is the last thing drawn, after the panel it opens. */
const strip = (html: string) => html.slice(html.lastIndexOf("<button"));

test("a restart-interrupted run offers recovery review and discard", () => {
	const interrupted = workflow({
		status: "failed",
		recovery: "recorded",
		error: "Workflow interrupted; side effects may have occurred",
	});
	const html = render({ workflowRuns: { [interrupted.id]: interrupted } });
	expect(html).toContain("Review recovery");
	expect(html).toContain("Discard");
	expect(html).not.toContain("Continue from step");
	expect(html).not.toContain('aria-label="Stop workflow"');
	expect(strip(html)).toContain("status-dot--blocked");
	expect(strip(html)).toContain("<b>Review batch</b>");
});

describe("the strip", () => {
	test("is there only while something is live", () => {
		expect(render({})).toBe("");
		expect(render({ runs: [helper({ state: "completed" }), helper({ state: "error" })] })).toBe("");
	});

	test("names one piece of work and what it is doing", () => {
		const html = strip(render({ runs: [helper()] }));
		expect(html).toContain("<b>Review parser</b>");
		expect(html).toContain("Inspecting parser");
		expect(html).toContain('aria-label="Active work: 1 running"');
		expect(html).toContain('aria-expanded="false"');
	});

	test("counts several and names them, with what failed beside them", () => {
		const html = strip(
			render({
				runs: [
					helper(),
					helper({ id: "b", toolCallId: "b", description: "Review printer", state: "queued" }),
					helper({ id: "c", toolCallId: "c", state: "error", completedAt: 2_000 }),
				],
			}),
		);
		expect(html).toContain("<b>1 running, 1 queued</b>");
		expect(html).toContain("Review parser, Review printer");
		expect(html).toContain("1 failed");
	});

	test("puts what waits on the user first", () => {
		const interrupted = workflow({ status: "interrupted", recovery: "interrupted" });
		const html = strip(
			render({ runs: [helper()], workflowRuns: { [interrupted.id]: interrupted } }),
		);
		expect(html).toContain("<b>Review batch</b>");
		expect(html).toContain("1 running");
	});
});

describe("the panel", () => {
	test("offers dismissal only on settled helpers", () => {
		const settled = ["completed", "error", "interrupted", "aborted", "stopped", "steered"] as const;
		const live = ["queued", "running", "background"] as const;
		const html = render({
			runs: [...settled, ...live].map((state) =>
				helper({
					id: state,
					toolCallId: `call-${state}`,
					displayName: `${state} helper`,
					description: undefined,
					state,
				}),
			),
		});
		for (const state of settled) {
			expect(html).toContain(`aria-label="Dismiss ${state} helper"`);
			expect(isDismissibleSubagentState(state)).toBe(true);
		}
		for (const state of live) {
			expect(html).not.toContain(`aria-label="Dismiss ${state} helper"`);
			expect(isDismissibleSubagentState(state)).toBe(false);
		}
	});

	test("a dismissed helper comes back when it runs again", () => {
		const runs = [
			helper({ id: "done", state: "completed" }),
			helper({ id: "failed", state: "error" }),
			helper({ id: "live", state: "running" }),
		];
		expect(
			filterDismissedSubagentRuns(runs, new Set(["done", "failed", "live"])).map((run) => run.id),
		).toEqual(["live"]);
	});

	test("puts finished helpers under Done and failures above it, with their reason", () => {
		const html = render({
			runs: [
				helper(),
				helper({ id: "ok", toolCallId: "ok", description: "Review lexer", state: "completed" }),
				helper({
					id: "cut",
					toolCallId: "cut",
					description: "Review printer",
					state: "interrupted",
					error: "Agent runtime restarted; no completion was recorded.",
				}),
			],
		});
		const done = html.indexOf('class="active-work__done"');
		expect(html.indexOf("Review printer")).toBeLessThan(done);
		expect(html).toContain("Agent runtime restarted; no completion was recorded.");
		expect(html.indexOf("Review lexer")).toBeGreaterThan(done);
	});

	test("shows no usage figures", () => {
		const html = render({
			runs: [helper({ totalTokens: 1_200, cost: 0.0123, toolUses: 4, tokens: "1.2k token" })],
		});
		expect(html).not.toMatch(/token|\$|tools/);
	});

	test("groups workers once under their workflow, each with its own Stop", () => {
		const run = workflow({
			childAgentIds: ["worker-1", "worker-2", "worker-3", "worker-4"],
			agentCount: 4,
			doneCount: 1,
			activePhaseTitle: "Reviewing",
		});
		const workers = run.childAgentIds.map((id, workflowIndex) =>
			helper({
				id,
				agentId: id,
				toolCallId: undefined,
				workflowId: run.id,
				workflowIndex,
				description: `Worker ${workflowIndex + 1}`,
			}),
		);
		const html = render({
			runs: [...workers, workers[0] as SubagentRun],
			workflowRuns: { [run.id]: run },
			onStopWorkflow: () => Promise.resolve(),
			onStopWorkflowWorker: () => Promise.resolve(),
		});

		expect(html.match(/class="active-work__helper"/g) ?? []).toHaveLength(4);
		expect(html.match(/aria-label="Stop worker"/g) ?? []).toHaveLength(4);
		expect(html.match(/aria-label="Stop workflow"/g) ?? []).toHaveLength(1);
		expect(html).toContain("1 of 4");
		expect(strip(html)).toContain("<b>Review batch</b>");
		expect(strip(html)).toContain("Reviewing");
	});

	test("keeps workflow runs of the same name apart", () => {
		const ended = { status: "completed", recovery: "recorded" } as const;
		const html = render({
			runs: [helper()],
			workflowRuns: {
				a: workflow({ id: "workflow-a", ...ended }),
				b: workflow({ id: "workflow-b", ...ended }),
			},
		});
		expect(html.match(/data-workflow-id="workflow-/g) ?? []).toHaveLength(2);
	});

	test("shows a lost workflow as unavailable, with nothing to stop", () => {
		const lost = workflow({ recovery: "unavailable", childAgentIds: ["worker-1"] });
		const html = render({
			runs: [
				helper(),
				helper({ id: "worker-1", agentId: "worker-1", toolCallId: undefined, workflowId: lost.id }),
			],
			workflowRuns: { [lost.id]: lost },
			target: { workflowId: lost.id },
			onStopWorkflow: () => Promise.resolve(),
			onStopWorkflowWorker: () => Promise.resolve(),
		});
		expect(html.match(/>Unavailable</g) ?? []).toHaveLength(2);
		expect(strip(html)).toContain('aria-label="Active work: 1 running"');
		expect(html).not.toContain('aria-label="Stop workflow"');
		expect(html).not.toContain('aria-label="Stop worker"');
	});

	test("shows a held request on its helper, and on its own when it is the chat's", () => {
		const initial = useStore.getInitialState().states;
		const hold = {
			requestId: "wait",
			status: "waiting",
			reason: "Waiting: 4 of 4 requests in flight for anthropic",
		};
		try {
			initial.s1 = { admission: [hold] } as never;
			const own = render({});
			expect(strip(own)).toContain(`<b>${hold.reason}</b>`);
			expect(strip(own)).toContain('aria-label="Active work: 1 queued"');

			initial.s1 = { admission: [{ ...hold, agentId: "agent-1" }] } as never;
			const helpers = render({ runs: [helper()] });
			expect(strip(helpers)).toContain("<b>Review parser</b>");
			expect(strip(helpers)).toContain(hold.reason);
			expect(helpers).not.toContain("Inspecting parser");
		} finally {
			delete initial.s1;
		}
	});
});
