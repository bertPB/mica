import { expect, test } from "bun:test";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

// Keep the runtime patch test from typechecking unrelated upstream pi-subagents internals.
const { limitSubagentResponses, resumeAgent, subagentTimeoutFailure } = (await import(
	["@tintinweb/pi-subagents", "src/agent-runner.ts"].join("/")
)) as {
	limitSubagentResponses: (session: AgentSession, timeoutMs?: number) => void;
	subagentTimeoutFailure: (session: AgentSession) => string | undefined;
	resumeAgent: (
		session: AgentSession,
		prompt: string,
	) => Promise<{ text: string; failure?: string }>;
};

const partial = {
	role: "assistant",
	content: [{ type: "text", text: "partial answer" }],
	stopReason: "aborted",
} as AssistantMessage;

test("passes through the model and explicit output limit and clears the response deadline", async () => {
	let received: { maxTokens?: number; signal?: AbortSignal } | undefined;
	let modelSeen: { maxTokens: number } | undefined;
	const model = { maxTokens: 128_000 };
	const sessionModel = { maxTokens: 128_000 };
	const session = {
		agent: {
			state: { model: sessionModel },
			streamFunction: (
				model: { maxTokens: number },
				_context: unknown,
				options: typeof received,
			) => {
				modelSeen = model;
				received = options;
				const stream = createAssistantMessageEventStream();
				stream.end(partial);
				return stream;
			},
		},
	} as unknown as AgentSession;
	limitSubagentResponses(session, 10);
	const stream = await session.agent.streamFunction(model as never, {} as never, {
		maxTokens: 8_000,
	});
	await stream.result();
	await Bun.sleep(25);
	expect(received?.maxTokens).toBe(8_000);
	expect(modelSeen).toBe(model);
	expect(modelSeen?.maxTokens).toBe(128_000);
	expect(session.agent.state.model).toBe(sessionModel as never);
	expect(received?.signal?.aborted).toBe(false);
	expect(subagentTimeoutFailure(session)).toBeUndefined();
});

test("reports a timed-out resumed response as failure, not a completed partial answer", async () => {
	const messages: AssistantMessage[] = [];
	let received: { signal?: AbortSignal; maxTokens?: number } | undefined;
	const session = {
		messages,
		agent: {
			state: { model: { maxTokens: 128_000 } },
			streamFunction: (_model: unknown, _context: unknown, options: typeof received) => {
				received = options;
				const stream = createAssistantMessageEventStream();
				options?.signal?.addEventListener("abort", () => stream.end(partial), { once: true });
				return stream;
			},
		},
		subscribe: () => () => {},
		prompt: async () => {
			const stream = await session.agent.streamFunction(
				{ maxTokens: 128_000 } as never,
				{} as never,
			);
			messages.push(await stream.result());
		},
	} as unknown as AgentSession;
	limitSubagentResponses(session, 10);
	const resumed = resumeAgent(session, "continue");
	await Bun.sleep(25);
	const result = await resumed;
	expect(received).not.toHaveProperty("maxTokens");
	expect(session.agent.state.model?.maxTokens).toBe(128_000);
	expect(received?.signal?.aborted).toBe(true);
	expect(subagentTimeoutFailure(session)).toBe(
		"Agent model response timed out after eight minutes.",
	);
	expect(result).toEqual({
		text: "partial answer",
		failure: "Agent model response timed out after eight minutes.",
	});
});
