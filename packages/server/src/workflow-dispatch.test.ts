import { expect, test } from "bun:test";
import { type DispatchContext, dispatch } from "./dispatch.ts";

function contextFor(options: { subscribed: boolean }) {
	const calls: Array<[string, string, number | undefined]> = [];
	const socket = {};
	const runner = {
		stopWorkflow: async (workflowId: string, workerIndex?: number) => {
			calls.push(["s1", workflowId, workerIndex]);
		},
	};
	const context = {
		socket,
		hub: {
			isSubscribed: (_socket: unknown, sessionId: string) =>
				options.subscribed && sessionId === "s1",
		},
		supervisor: {
			get: (sessionId: string) => (sessionId === "s1" ? runner : undefined),
			assertCommandAllowed: (sessionId: string, owner: unknown) => {
				if (sessionId !== "s1" || owner !== runner) throw new Error("owner mismatch");
			},
			touch: () => undefined,
		},
	} as unknown as DispatchContext;
	return { calls, context };
}

test("workflow stop requires an authenticated session subscription", async () => {
	const { calls, context } = contextFor({ subscribed: false });
	await expect(
		dispatch(
			{
				command: "stopWorkflow",
				sessionId: "s1",
				workflowId: "wf_123abc",
			},
			context,
		),
	).rejects.toMatchObject({ code: "invalid_request" });
	expect(calls).toEqual([]);
});

test("workflow and worker stops stay scoped to the subscribed session and stable index", async () => {
	const { calls, context } = contextFor({ subscribed: true });
	await expect(
		dispatch(
			{
				command: "stopWorkflow",
				sessionId: "s1",
				workflowId: "wf_123abc",
			},
			context,
		),
	).resolves.toEqual({ requested: true });
	await expect(
		dispatch(
			{
				command: "stopWorkflowWorker",
				sessionId: "s1",
				workflowId: "wf_123abc",
				workerIndex: 4,
			},
			context,
		),
	).resolves.toEqual({ requested: true });
	expect(calls).toEqual([
		["s1", "wf_123abc", undefined],
		["s1", "wf_123abc", 4],
	]);
	await expect(
		dispatch(
			{
				command: "stopWorkflow",
				sessionId: "other",
				workflowId: "wf_123abc",
			},
			context,
		),
	).rejects.toMatchObject({ code: "invalid_request" });
});
