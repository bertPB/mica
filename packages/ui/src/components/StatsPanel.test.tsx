import { describe, expect, test } from "bun:test";
import type { SessionStats } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { StatsPanelContent, sessionTokenTotal } from "./StatsPanel.tsx";

const stats: SessionStats = {
	sessionId: "session-1",
	userMessages: 20,
	assistantMessages: 12,
	toolCalls: 9,
	toolResults: 9,
	totalMessages: 32,
	tokens: {
		cacheRead: 646_912,
		cacheWrite: 0,
		input: 76_622,
		output: 2_615,
		reasoning: 832,
		total: 726_149,
	},
	cost: 0.03,
	premiumRequests: 0,
	contextUsage: {
		tokens: 30_173,
		contextWindow: 272_000,
		percent: 11.093,
	},
};

function renderStats(
	value: SessionStats | undefined = stats,
	overrides: Partial<Parameters<typeof StatsPanelContent>[0]> = {},
): string {
	return renderToStaticMarkup(
		<StatsPanelContent
			stats={value}
			fetchedAt={undefined}
			refreshing={false}
			rememberedApprovals={0}
			onRefresh={() => {}}
			onForgetApprovals={() => {}}
			{...overrides}
		/>,
	);
}

describe("StatsPanelContent", () => {
	test("renders the measured token and session breakdown", () => {
		const html = renderStats();
		expect(sessionTokenTotal(stats.tokens)).toBe(79_237);
		expect(html).toContain("79,237");
		expect(html).toContain("Tokens read</dt><dd>646,912</dd>");
		expect(html.match(/<span class="stats-panel__part--/g)).toHaveLength(2);
		expect(html).toContain("Reasoning</dt><dd>832</dd>");
		expect(html).toContain("Used</dt><dd>30,173</dd>");
		expect(html).toContain("Window</dt><dd>272,000</dd>");
		expect(html).toContain("$0.03");
		expect(html).toContain("Messages</dt><dd>32</dd>");
		expect(html).toContain("Tool calls</dt><dd>9</dd>");
		expect(html).not.toContain("Close");
		expect(html).not.toContain("Premium requests");
	});

	test("leaves out what is zero or was never recorded", () => {
		const html = renderStats({ ...stats, cost: 0 });
		expect(html).not.toContain("Written to cache");
		expect(html).not.toContain("cost");
		expect(html).not.toContain("Kept for");
		expect(html).not.toMatch(/unknown/i);
	});

	test("uses the measured token counters instead of the protocol total", () => {
		const html = renderStats({ ...stats, tokens: { ...stats.tokens, total: 1 } });
		expect(html).toContain("79,237");
	});

	test("marks a context that is nearly full", () => {
		const html = renderStats({
			...stats,
			contextUsage: { tokens: 30_173, contextWindow: 272_000, percent: 84 },
		});
		expect(html).toContain('<dd data-high="true">84%</dd>');
		expect(html).toContain('class="meter" data-high="true"');
	});

	test("shows the approval reset action only when approvals are remembered", () => {
		expect(renderStats()).not.toMatch(/<button\b[^>]*aria-label="Forget remembered approvals"/);
		const html = renderStats(stats, { rememberedApprovals: 3 });
		expect(html).toContain("3 remembered approvals");
		expect(html).toMatch(/<button\b[^>]*aria-label="Forget remembered approvals"/);
	});

	test("renders explicit loading and unavailable states without stale metrics", () => {
		const loading = renderStats(undefined, { stats: undefined, refreshing: true });
		expect(loading).toContain("loading-mark");
		expect(loading).not.toContain("Messages");
		expect(loading).not.toContain("Tool calls");

		const unavailable = renderStats(undefined, { stats: undefined });
		expect(unavailable).toContain("No session stats yet");
		expect(unavailable).not.toContain("loading-mark");
		expect(unavailable).not.toContain("Messages");
		expect(unavailable).not.toContain("Tool calls");
	});

	test("labels retention, rebuild cost and context estimates", () => {
		const html = renderStats({
			...stats,
			cacheHealth: {
				retention: "known",
				ttlMs: 3_600_000,
				lastRefreshAt: null,
				prefixHash: "hash",
				cacheRead: 1,
				cacheWrite: 2,
				estimatedRebuildCost: 0.123,
				reason: { evidence: "observed", name: "compaction" },
				context: {
					estimated: true,
					instructions: 10,
					tools: 20,
					conversation: 30,
					inheritedHandoff: 40,
				},
			},
		});
		expect(html).toContain("60 minutes");
		expect(html).toContain("$0.123");
		expect(html).toContain("Last lost to</dt><dd>Compaction</dd>");
		expect(html).toContain("In the context, estimated");
		expect(html).toContain("Inherited handoff</dt><dd>40</dd>");
	});
	test("omits the age until a refresh succeeds", () => {
		const pending = renderStats(stats, { fetchedAt: undefined });
		expect(pending).not.toContain('class="stats-panel__age"');

		const fetched = renderStats(stats, { fetchedAt: Date.now() - 180_000 });
		expect(fetched).toContain('class="stats-panel__age"');
	});
});
