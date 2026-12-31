import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export type ApprovalDecision = {
	allow: boolean;
	reason?: string;
};

export type ApprovalRequest = {
	requestId: string;
	toolCallId: string;
	toolName: string;
	input: unknown;
	signal?: AbortSignal;
};

export interface ApprovalTarget {
	prepare?(request: ApprovalRequest): Promise<unknown>;
	isEnabled(): boolean;
	request(request: ApprovalRequest): Promise<ApprovalDecision>;
}

export type ApprovalTargetLookup = (sessionManager: {
	getSessionId(): string;
}) => ApprovalTarget | undefined;

/** Installs one shared hook. The lookup keeps decisions scoped to each AgentSession. */
export function createApprovalExtension(lookup: ApprovalTargetLookup): InlineExtension {
	return {
		name: "mica-approval-gate",
		hidden: true,
		factory: (pi) => {
			pi.on("tool_call", async (event, context) => {
				let target: ApprovalTarget | undefined;
				try {
					target = lookup(context.sessionManager);
					if (!target) return {};
					const input = target.prepare
						? await target.prepare({
								requestId: `${event.toolCallId}:approval`,
								toolCallId: event.toolCallId,
								toolName: event.toolName,
								input: event.input,
								signal: context.signal,
							})
						: event.input;
					if (!target.isEnabled()) return {};
					const decision = await target.request({
						requestId: `${event.toolCallId}:approval`,
						toolCallId: event.toolCallId,
						toolName: event.toolName,
						input,
						signal: context.signal,
					});
					if (decision.allow) return {};
					return { block: true, reason: decision.reason ?? `tool call denied: ${event.toolName}` };
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					return { block: true, reason: reason || `tool call denied: ${event.toolName}` };
				}
			});
		},
	};
}
