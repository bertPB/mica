import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@mica/protocol";
import { PLAN_TOOL_NAME, PlanCoordinator } from "./coordinator.ts";

function makePlan() {
	const events: SessionEvent[] = [];
	const plan = new PlanCoordinator({
		onSessionEvent: (_sessionId, event) => events.push(event),
		clock: () => 1_000,
	});
	return { plan, events };
}

const PLAN_TEXT = "## Goal\nWiden the event type";
const input = { sessionId: "s1", title: "Events", planContent: PLAN_TEXT };

describe("draft publication", () => {
	test("publishes synchronously with full text followed by compact state", () => {
		const { plan, events } = makePlan();
		plan.setMode("s1", "plan", { workflow: "iterative" });
		const draft = plan.publishDraft(input);
		if (!draft) throw new Error("draft was not published");
		expect(draft).toEqual({
			approvalId: expect.any(String),
			title: "Events",
			planContent: PLAN_TEXT,
		});
		expect(events.map((event) => event.type)).toEqual([
			"plan.state",
			"plan.approval.requested",
			"plan.state",
		]);
		expect(events[1]).toEqual({ type: "plan.approval.requested", approval: draft });
		expect(plan.stateFor("s1")).toEqual({
			mode: "plan",
			workflow: "iterative",
			awaitingApproval: { approvalId: draft.approvalId, title: "Events" },
		});
		expect(plan.stateFor("s1", true).content).toBe(PLAN_TEXT);
	});

	test("replaces a draft with a fresh ID and refuses stale or cross-session decisions", () => {
		const { plan, events } = makePlan();
		const first = plan.publishDraft(input);
		const second = plan.publishDraft({ ...input, planContent: "New draft" });
		if (!first || !second) throw new Error("draft was not published");
		expect(second.approvalId).not.toBe(first.approvalId);
		for (const decision of ["approve", "reject", "refine"] as const) {
			expect(plan.resolve("s1", first.approvalId, { decision })).toBe(false);
			expect(plan.resolve("s2", second.approvalId, { decision })).toBe(false);
			expect(plan.resolve("s1", "", { decision })).toBe(false);
		}
		expect(plan.getPendingApproval("s1")).toEqual(second);
		expect(events).toHaveLength(4);
	});

	test("empty and already cancelled publications leave the existing draft untouched", () => {
		const { plan, events } = makePlan();
		const draft = plan.publishDraft(input);
		const controller = new AbortController();
		controller.abort();
		expect(plan.publishDraft({ ...input, planContent: " \n\t" })).toBeUndefined();
		expect(plan.publishDraft({ ...input, signal: controller.signal })).toBeUndefined();
		expect(plan.getPendingApproval("s1")).toEqual(draft);
		expect(events).toHaveLength(2);
	});

	test("later cancellation cannot discard an already published draft", () => {
		const { plan, events } = makePlan();
		const controller = new AbortController();
		const draft = plan.publishDraft({ ...input, signal: controller.signal });
		controller.abort();
		expect(plan.getPendingApproval("s1")).toEqual(draft);
		expect(events).toHaveLength(2);
	});

	test("host tool returns before review, never terminates, and permits successive updates", async () => {
		const { plan } = makePlan();
		plan.setMode("s1", "plan");
		const tool = plan.hostToolFor("s1");
		expect(tool.name).toBe(PLAN_TOOL_NAME);
		expect(tool.parameters).toMatchObject({ required: ["title", "plan"] });
		const signal = new AbortController().signal;
		const result = await tool.execute({ title: "Events", plan: PLAN_TEXT }, signal);
		expect(result).toEqual({ output: expect.stringContaining("Draft published") });
		const first = plan.getPendingApproval("s1");
		if (!first) throw new Error("draft was not published");
		await tool.execute({ title: 42, plan: "New draft" }, signal);
		expect(plan.getPendingApproval("s1")).toEqual({
			approvalId: expect.not.stringMatching(first.approvalId),
			title: "",
			planContent: "New draft",
		});
	});

	test("invalid host calls and calls outside planning preserve the current draft", async () => {
		const { plan, events } = makePlan();
		plan.setMode("s1", "plan");
		const draft = plan.publishDraft(input);
		const tool = plan.hostToolFor("s1");
		const signal = new AbortController().signal;
		for (const params of [null, {}, { plan: 42 }, { plan: " \n" }]) {
			expect((await tool.execute(params, signal)).output).toContain("empty");
		}
		const controller = new AbortController();
		controller.abort();
		expect((await tool.execute({ plan: "Cancelled" }, controller.signal)).output).toContain(
			"cancelled",
		);
		plan.setMode("s1", "none");
		expect((await tool.execute({ plan: "Disabled" }, signal)).output).toContain("not enabled");
		expect(plan.getPendingApproval("s1")).toEqual(draft);
		expect(events.filter((event) => event.type === "plan.approval.requested")).toHaveLength(1);
	});
});

describe("draft lifecycle", () => {
	test("mode controls intent only and retains draft content and workflow", () => {
		const { plan, events } = makePlan();
		expect(plan.stateFor("s1")).toEqual({ mode: "none" });
		expect(plan.isPlanning("s1")).toBe(false);
		plan.setMode("s1", "plan", { workflow: "parallel" });
		const draft = plan.publishDraft(input);
		for (const mode of ["none", "plan_paused", "plan"] as const) {
			plan.setMode("s1", mode);
			expect(plan.isPlanning("s1")).toBe(mode === "plan");
			expect(plan.getPendingApproval("s1")).toEqual(draft);
			expect(plan.stateFor("s1", true).content).toBe(PLAN_TEXT);
			expect(plan.stateFor("s1").workflow).toBe("parallel");
		}
		expect(events.some((event) => event.type === "plan.approval.settled")).toBe(false);
	});

	test("refine retains the review handle and leaves feedback to normal conversation", () => {
		const { plan, events } = makePlan();
		plan.setMode("s1", "plan");
		const draft = plan.publishDraft(input);
		if (!draft) throw new Error("draft was not published");
		expect(
			plan.resolve("s1", draft.approvalId, { decision: "refine", feedback: "More detail" }),
		).toBe(true);
		expect(plan.getPendingApproval("s1")).toEqual(draft);
		expect(plan.stateFor("s1", true).content).toBe(PLAN_TEXT);
		expect(events.at(-2)).toEqual({
			type: "plan.approval.settled",
			result: {
				approvalId: draft.approvalId,
				decision: "refine",
				executionDispatched: false,
			},
		});
	});

	test("reject discards draft and content without changing intent", () => {
		const { plan } = makePlan();
		plan.setMode("s1", "plan");
		const draft = plan.publishDraft(input);
		if (!draft) throw new Error("draft was not published");
		expect(plan.resolve("s1", draft.approvalId, { decision: "reject" })).toBe(true);
		expect(plan.getPendingApproval("s1")).toBeUndefined();
		expect(plan.stateFor("s1", true)).toEqual({ mode: "plan" });
		expect(plan.resolve("s1", draft.approvalId, { decision: "reject" })).toBe(false);
	});

	test("approve consumes only the matching draft and preserves chosen content", () => {
		for (const editedContent of [undefined, "Edited draft", ""]) {
			const { plan, events } = makePlan();
			const draft = plan.publishDraft(input);
			if (!draft) throw new Error("draft was not published");
			expect(plan.resolve("s1", draft.approvalId, { decision: "approve", editedContent })).toBe(
				true,
			);
			expect(plan.getPendingApproval("s1")).toBeUndefined();
			expect(plan.stateFor("s1", true).content).toBe(editedContent ?? PLAN_TEXT);
			expect(plan.resolve("s1", draft.approvalId, { decision: "approve" })).toBe(false);
			expect(events.at(-2)).toEqual({
				type: "plan.approval.settled",
				result: {
					approvalId: draft.approvalId,
					decision: "approve",
					executionDispatched: true,
				},
			});
		}
	});

	test("transaction snapshots are isolated and restoration does not overwrite a newer draft", () => {
		const { plan } = makePlan();
		const draft = plan.publishDraft(input);
		const snapshot = plan.getPendingApproval("s1");
		if (!draft || !snapshot) throw new Error("draft was not published");
		snapshot.title = "Mutation";
		expect(plan.getPendingApproval("s1")?.title).toBe("Events");
		plan.resolve("s1", draft.approvalId, { decision: "approve", editedContent: "Edited" });
		plan.restoreApproval("s1", draft);
		expect(plan.getPendingApproval("s1")).toEqual(draft);
		expect(plan.stateFor("s1", true).content).toBe(PLAN_TEXT);
		const newer = plan.publishDraft({ ...input, planContent: "New" });
		plan.restoreApproval("s1", draft);
		expect(plan.getPendingApproval("s1")).toEqual(newer);
	});

	test("explicit deletion clears all session state", () => {
		const { plan } = makePlan();
		plan.setMode("s1", "plan");
		plan.publishDraft(input);
		plan.forget("s1");
		expect(plan.stateFor("s1", true)).toEqual({ mode: "none" });
		expect(plan.getPendingApproval("s1")).toBeUndefined();
	});
});
