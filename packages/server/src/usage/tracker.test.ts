import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRef, SessionEvent, SessionState, SessionStats } from "@mica/protocol";
import { TurnUsageLedger } from "./ledger.ts";
import { type TurnUsageAgent, TurnUsageTracker } from "./tracker.ts";

function stateOf(sessionId: string, model?: ModelRef, activeModel?: ModelRef): SessionState {
	return {
		sessionId,
		...(model ? { model } : {}),
		...(activeModel ? { activeModel } : {}),
		isStreaming: false,
		isCompacting: false,
		steeringMode: "all",
		followUpMode: "all",
		interruptMode: "immediate",
		autoCompactionEnabled: true,
		fastModeEnabled: false,
		fastModeActive: false,
		tokensPerSecond: null,
		messageCount: 0,
		queuedMessageCount: 0,
	};
}

function statsOf(sessionId: string, total: number, cost: number): SessionStats {
	return {
		sessionId,
		userMessages: 0,
		assistantMessages: 0,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 0,
		tokens: { input: total, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total },
		cost,
		premiumRequests: 0,
	};
}

type FakeAgent = TurnUsageAgent & { state: SessionState; stats: SessionStats };

function agentOf(state: SessionState, stats: SessionStats): FakeAgent {
	const agent: FakeAgent = {
		state,
		stats,
		getState: async () => agent.state,
		getStats: async () => agent.stats,
	};
	return agent;
}

type Harness = {
	tracker: TurnUsageTracker;
	ledger: TurnUsageLedger;
};

async function withTracker(run: (harness: Harness) => Promise<void>): Promise<void> {
	const root = await mkdtemp(join(tmpdir(), "mica-turn-tracker-"));
	try {
		const ledger = new TurnUsageLedger({ agentDir: root });
		let now = 1_000;
		let turns = 0;
		const tracker = new TurnUsageTracker({
			ledger,
			clock: () => {
				now += 10;
				return now;
			},
			newTurnId: () => {
				turns += 1;
				return `turn-${turns}`;
			},
		});
		await run({ tracker, ledger });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

describe("TurnUsageTracker", () => {
	test("records what the turn added to the running totals", async () => {
		await withTracker(async ({ tracker, ledger }) => {
			const agent = agentOf(stateOf("s1"), statsOf("s1", 100, 1));
			tracker.noteAttached("s1", agent);
			await tracker.drain();

			tracker.noteTurnStart("s1", "/repo");
			agent.stats = statsOf("s1", 180, 1.5);
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();

			const [entry] = await ledger.read();
			expect(entry?.sessionId).toBe("s1");
			expect(entry?.turnId).toBe("turn-1");
			expect(entry?.tokens?.total).toBe(80);
			expect(entry?.cost).toBeCloseTo(0.5, 10);
			expect(entry?.startedAt).toBeLessThan(entry?.endedAt ?? 0);
		});
	});

	test("names the model that served the turn, not only the configured one", async () => {
		// An automatic fallback spends from a different model than the configured one,
		// so the record carries both without any provider quota metadata.
		await withTracker(async ({ tracker, ledger }) => {
			const configured: ModelRef = { provider: "anthropic", id: "claude-opus-5" };
			const active: ModelRef = { provider: "openai", id: "gpt-5.6" };
			const agent = agentOf(stateOf("s1", configured, active), statsOf("s1", 0, 0));

			tracker.noteTurnStart("s1", "/repo");
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();

			const [entry] = await ledger.read();
			expect(entry?.activeModel).toEqual(active);
			expect(entry?.configuredModel).toEqual(configured);
		});
	});

	test("leaves the token counts out until there is an earlier reading", async () => {
		// Guessing a delta from a resumed session's running totals would report a whole
		// conversation as one turn.
		await withTracker(async ({ tracker, ledger }) => {
			const agent = agentOf(stateOf("s1"), statsOf("s1", 500, 4));

			tracker.noteTurnStart("s1", "/repo");
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();

			tracker.noteTurnStart("s1", "/repo");
			agent.stats = statsOf("s1", 560, 4.25);
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();

			const [second, first] = await ledger.read();
			expect(first?.tokens).toBeUndefined();
			expect(first?.cost).toBeUndefined();
			expect(second?.tokens?.total).toBe(60);
			expect(second?.cost).toBeCloseTo(0.25, 10);
		});
	});

	test("drops an unfinished turn when the same session starts again", async () => {
		await withTracker(async ({ tracker, ledger }) => {
			const agent = agentOf(stateOf("s1"), statsOf("s1", 0, 0));
			tracker.noteTurnStart("s1", "/repo");
			tracker.noteTurnStart("s1", "/repo");
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();

			const entries = await ledger.read();
			expect(entries).toHaveLength(1);
			expect(entries[0]?.turnId).toBe("turn-2");
		});
	});

	test("an agent that stops answering still leaves a record", async () => {
		const messages: string[] = [];
		await withTracker(async ({ tracker, ledger }) => {
			const dead: TurnUsageAgent = {
				getState: async () => {
					throw new Error("agent is gone");
				},
				getStats: async () => {
					throw new Error("agent is gone");
				},
			};

			tracker.noteTurnStart("s1", "/repo");
			tracker.noteTurnEnd("s1", "/repo", dead);
			await tracker.drain();

			const [entry] = await ledger.read();
			expect(entry?.sessionId).toBe("s1");
			expect(entry?.activeModel).toBeUndefined();
			expect(entry?.tokens).toBeUndefined();
			expect(messages).toEqual([]);
		});
	});

	test("an end with no start on record writes nothing", async () => {
		await withTracker(async ({ tracker, ledger }) => {
			const agent = agentOf(stateOf("s1"), statsOf("s1", 0, 0));
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();
			expect(await ledger.read()).toEqual([]);
		});
	});

	/*
	 * A helper spends in a session of its own, so none of it reaches the running
	 * totals above. What it reports is the only way a turn's cost can include it.
	 */
	describe("what helpers reported", () => {
		function foreground(agentId: string, cost: number): SessionEvent {
			return {
				type: "tool.end",
				toolCallId: `call-${agentId}`,
				toolName: "Agent",
				isError: false,
				output: `Agent completed in 6.0s (2 tool uses, 7.3k token).`,
				// Tokens are wording in this shape, so only the cost is a number.
				details: { agentId, status: "completed", cost, tokens: "7.3k token" },
			};
		}

		function notice(
			entries: { id: string; totalCost: number; totalTokens?: number }[],
		): SessionEvent {
			const [first, ...others] = entries;
			return {
				type: "message.end",
				message: {
					id: "msg:9",
					index: 9,
					timestamp: 9_000,
					role: "custom",
					customType: "subagent-notification",
					display: true,
					content: [],
					details: { ...first, ...(others.length > 0 ? { others } : {}) },
				},
			};
		}

		test("a foreground helper adds its cost, and says its tokens were not counted", async () => {
			await withTracker(async ({ tracker, ledger }) => {
				const agent = agentOf(stateOf("s1"), statsOf("s1", 100, 1));
				tracker.noteAttached("s1", agent);
				await tracker.drain();

				tracker.noteTurnStart("s1", "/repo");
				tracker.noteHelperSpend("s1", foreground("agent-1", 0.0469));
				agent.stats = statsOf("s1", 180, 1.5);
				tracker.noteTurnEnd("s1", "/repo", agent);
				await tracker.drain();

				const [entry] = await ledger.read();
				// The turn's own figures are untouched by what the helper spent.
				expect(entry?.tokens?.total).toBe(80);
				expect(entry?.cost).toBeCloseTo(0.5, 10);
				expect(entry?.delegated).toEqual({
					helpers: 1,
					cost: 0.0469,
					unmeasuredHelpers: 1,
				});
			});
		});

		test("a grouped notice counts every helper it settles", async () => {
			await withTracker(async ({ tracker, ledger }) => {
				const agent = agentOf(stateOf("s1"), statsOf("s1", 0, 0));
				tracker.noteAttached("s1", agent);
				await tracker.drain();

				tracker.noteTurnStart("s1", "/repo");
				tracker.noteHelperSpend(
					"s1",
					notice([
						{ id: "agent-1", totalCost: 0.01, totalTokens: 1_000 },
						{ id: "agent-2", totalCost: 0.02, totalTokens: 2_000 },
					]),
				);
				tracker.noteTurnEnd("s1", "/repo", agent);
				await tracker.drain();

				const [entry] = await ledger.read();
				expect(entry?.delegated).toEqual({ helpers: 2, cost: 0.03, tokens: 3_000 });
			});
		});

		test("one helper reporting twice is counted once, keeping the fuller report", async () => {
			await withTracker(async ({ tracker, ledger }) => {
				const agent = agentOf(stateOf("s1"), statsOf("s1", 0, 0));
				tracker.noteAttached("s1", agent);
				await tracker.drain();

				tracker.noteTurnStart("s1", "/repo");
				tracker.noteHelperSpend("s1", foreground("agent-1", 0.05));
				tracker.noteHelperSpend(
					"s1",
					notice([{ id: "agent-1", totalCost: 0.05, totalTokens: 900 }]),
				);
				tracker.noteTurnEnd("s1", "/repo", agent);
				await tracker.drain();

				const [entry] = await ledger.read();
				expect(entry?.delegated).toEqual({ helpers: 1, cost: 0.05, tokens: 900 });
			});
		});

		test("a helper still running adds nothing, and a report between turns is dropped", async () => {
			await withTracker(async ({ tracker, ledger }) => {
				const agent = agentOf(stateOf("s1"), statsOf("s1", 0, 0));
				tracker.noteAttached("s1", agent);
				await tracker.drain();

				// Before any turn: nothing is open to charge.
				tracker.noteHelperSpend("s1", foreground("agent-0", 1));

				tracker.noteTurnStart("s1", "/repo");
				tracker.noteHelperSpend("s1", {
					type: "tool.end",
					toolCallId: "call-bg",
					toolName: "Agent",
					isError: false,
					output: "Agent started in background.",
					details: { agentId: "agent-bg", status: "background", cost: 0 },
				});
				tracker.noteTurnEnd("s1", "/repo", agent);
				await tracker.drain();

				const [entry] = await ledger.read();
				expect(entry?.delegated).toBeUndefined();
			});
		});
	});
});

describe("two reports about one helper", () => {
	/*
	 * A settled call carries a cost and no tokens; the notice that follows carries
	 * tokens and sometimes a cost. Replacing on the later report let a notice with no
	 * cost erase the cost the call had already given, and the helper still counted as
	 * measured, so nothing said a figure had gone missing.
	 */
	test("keeps the cost from the call and the tokens from the notice", async () => {
		await withTracker(async ({ tracker, ledger }) => {
			const agent = agentOf(stateOf("s1"), statsOf("s1", 0, 0));
			tracker.noteAttached("s1", agent);
			tracker.noteTurnStart("s1", "/repo");
			tracker.noteHelperSpend("s1", {
				type: "tool.end",
				toolCallId: "c1",
				toolName: "Agent",
				isError: false,
				details: { agentId: "a1", status: "completed", cost: 0.05 },
			});
			tracker.noteHelperSpend("s1", {
				type: "message.end",
				message: {
					id: "msg:1",
					index: 1,
					timestamp: 0,
					role: "custom",
					customType: "subagent-notification",
					content: [],
					details: { id: "a1", status: "completed", totalTokens: 900 },
				},
			});
			tracker.noteTurnEnd("s1", "/repo", agent);
			await tracker.drain();
			const [entry] = await ledger.read();
			expect(entry?.delegated).toMatchObject({ helpers: 1, cost: 0.05, tokens: 900 });
		});
	});
});
