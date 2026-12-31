import { describe, expect, test } from "bun:test";
import type { PendingPlanApproval, PlanDecision, PlanState } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { PlanView } from "./PlanView.tsx";

const PLAN = `Build a small task tracker with a web page and a simple data store.

## Understand
1. Write down the user flows.
2. Define the task fields.

## Build
1. Create the project folders.
2. Add the task data model.
`;

const APPROVAL: PendingPlanApproval = {
	approvalId: "approval-1",
	title: "Example task plan",
	planContent: PLAN,
};

function renderPlan(
	overrides: Partial<{
		approval: PendingPlanApproval | undefined;
		plan: PlanState | undefined;
	}> = {},
) {
	const props = {
		sessionId: "session-1",
		selected: undefined,
		plan: { mode: "plan" as const },
		approval: APPROVAL,
		roles: [
			{
				role: "default",
				model: "gpt-5.6-luna",
				thinking: "medium" as const,
				scope: "global" as const,
			},
		],
		loadPlan: async () => undefined,
		loadPlanModelRoles: async () => [],
		setPlanMode: async () => undefined,
		resolvePlanApproval: async (_approvalId: string, _decision: PlanDecision) => undefined,
		onOpenTranscript: () => undefined,
		...overrides,
	};
	return renderToStaticMarkup(<PlanView {...props} />);
}

describe("plan pane", () => {
	test("renders a conversational draft with same-session and current-model defaults", () => {
		const html = renderPlan();

		expect(html).toContain(">Draft<");
		expect(html).toContain("Example task plan");
		expect(html).not.toContain(">4 steps<");
		expect(html).toContain(">Understand<");
		expect(html).toContain(">Build<");
		expect(html).toContain(">2<");
		expect(html).toContain(">Plan and this session<");
		expect(html).toContain(">Current model<");
		expect(html).toContain(">Discuss<");
		expect(html).toContain("Discard draft");
		expect(html).toContain("Start implementation");
		expect(html).not.toContain("sections unread");
		expect(html).not.toContain("Send back with a note");
		expect(html).not.toContain("keep exploration");
	});

	test("shows exploration without pretending the agent is writing", () => {
		const html = renderPlan({ approval: undefined });
		expect(html).toContain("Exploring");
		expect(html).not.toContain("writing the plan");
		expect(html).not.toContain("plan-view__skeleton");
		expect(html).toContain("No plan yet");
		expect(html).not.toContain("A draft will appear here");
	});

	test("keeps the no-plan state quiet and removes the coaching button", () => {
		const html = renderPlan({ approval: undefined, plan: undefined });

		expect(html).not.toContain("Exploring");
		expect(html).not.toContain("plan-view__skeleton");
		expect(html).toContain("No plan yet");
		expect(html).not.toContain("plan-view__empty-action");
		expect(html).not.toContain("Start planning");
	});
	test("retains a draft when intent is off", () => {
		const html = renderPlan({ plan: { mode: "none", content: PLAN } });
		expect(html).toContain("Example task plan");
		expect(html).toContain("Start implementation");
	});
});
