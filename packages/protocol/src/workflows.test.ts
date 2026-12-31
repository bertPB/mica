import { expect, test } from "bun:test";
import { ClientCommandSchema } from "./commands.ts";
import { WorkflowRecoveryPreviewSchema, WorkflowRunSchema } from "./workflows.ts";

test("workflow recovery commands require an explicit reconciliation mode", () => {
	expect(
		ClientCommandSchema.safeParse({
			command: "previewWorkflowRecovery",
			sessionId: "root",
			runId: "wf_one",
		}).success,
	).toBe(true);
	for (const mode of ["continue", "discard"])
		expect(
			ClientCommandSchema.safeParse({
				command: "resumeWorkflow",
				sessionId: "root",
				runId: "wf_one",
				mode,
			}).success,
		).toBe(true);
	expect(
		ClientCommandSchema.safeParse({ command: "resumeWorkflow", sessionId: "root", runId: "wf_one" })
			.success,
	).toBe(false);
});

test("recovery previews carry ordered steps, invalidation and interruption reasons", () => {
	expect(
		WorkflowRecoveryPreviewSchema.parse({
			reusableSteps: [0],
			invalidated: [{ step: 1, reason: "policy changed" }],
			interrupted: [{ step: 1, kind: "gate", note: "acknowledge side effects" }],
			legacy: false,
		}).interrupted[0]?.kind,
	).toBe("gate");
	expect(
		WorkflowRunSchema.safeParse({
			id: "wf_one",
			name: "discarded",
			status: "discarded",
			recovery: "recorded",
			childAgentIds: [],
			startedAt: 0,
		}).success,
	).toBe(true);
});
