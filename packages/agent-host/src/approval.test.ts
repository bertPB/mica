import { expect, test } from "bun:test";
import type {
	ExtensionAPI,
	ExtensionContext,
	ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { type ApprovalTarget, createApprovalExtension } from "./approval.ts";
import { scopedHostToolCallId } from "./host-tools.ts";

async function gate(target: ApprovalTarget) {
	let handler: (event: ToolCallEvent, context: ExtensionContext) => Promise<unknown>;
	const extension = createApprovalExtension(() => target);
	const factory = typeof extension === "function" ? extension : extension.factory;
	await factory({
		on: (_name: string, listener: typeof handler) => {
			handler = listener;
		},
	} as unknown as ExtensionAPI);
	return () =>
		handler(
			{
				type: "tool_call",
				toolName: "bash",
				toolCallId: "call",
				input: { command: "git status" },
			} as ToolCallEvent,
			{ sessionManager: { getSessionId: () => "session" } } as unknown as ExtensionContext,
		);
}

test("normalization precedes approval and keeps original and effective commands", async () => {
	const order: string[] = [];
	const run = await gate({
		isEnabled: () => true,
		prepare: async (request) => {
			order.push("rewrite");
			return {
				...(request.input as object),
				originalCommand: "git status",
				effectiveCommand: "rtk git status",
			};
		},
		request: async (request) => {
			order.push("approval");
			expect(request.input).toEqual({
				command: "git status",
				originalCommand: "git status",
				effectiveCommand: "rtk git status",
			});
			return { allow: true };
		},
	});
	expect(await run()).toEqual({});
	expect(order).toEqual(["rewrite", "approval"]);
});

test("normalization also runs when approvals are off", async () => {
	let prepared = false;
	const run = await gate({
		isEnabled: () => false,
		prepare: async () => {
			prepared = true;
		},
		request: async () => {
			throw new Error("unexpected approval");
		},
	});
	expect(await run()).toEqual({});
	expect(prepared).toBe(true);
});

test("rewrite denial blocks before approval or execution", async () => {
	const run = await gate({
		isEnabled: () => true,
		prepare: async () => {
			throw new Error("RTK rewrite denied this command");
		},
		request: async () => {
			throw new Error("unexpected approval");
		},
	});
	expect(await run()).toEqual({ block: true, reason: "RTK rewrite denied this command" });
});

test("child approvals with reused tool ids remain distinct", () => {
	const pending = new Map<string, string>();
	for (const agentId of ["first", "second"]) {
		pending.set(`${scopedHostToolCallId(agentId, "call")}:approval`, agentId);
	}
	expect(pending.size).toBe(2);
	expect(pending.get(`${scopedHostToolCallId("first", "call")}:approval`)).toBe("first");
	expect(pending.get(`${scopedHostToolCallId("second", "call")}:approval`)).toBe("second");
});
