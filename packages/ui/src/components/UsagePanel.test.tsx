import { describe, expect, test } from "bun:test";
import type { QuotaSample, TurnUsageRecord, UsageReport } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { QuotaTrend, UsagePanel } from "./UsagePanel.tsx";

const now = Date.now();

const reports: UsageReport[] = [
	{
		provider: "anthropic",
		fetchedAt: now - 180_000,
		metadata: {
			orgName: "acme-eng",
			planType: "prolite",
			accountId: "acct-secret",
		},
		notes: ["report note"],
		resetCredits: { availableCount: 1, credits: [{ status: "private" }] },
		limits: [
			{
				id: "weekly",
				label: "Weekly",
				scope: { provider: "anthropic", tier: "prolite" },
				window: { id: "week", label: "7 days", resetsAt: now + 4 * 60 * 60 * 1_000 },
				amount: { unit: "percent", usedFraction: 0.88 },
				status: "warning",
				notes: ["limit note"],
			},
			{
				id: "spark",
				label: "5 hours (Spark)",
				scope: { provider: "anthropic" },
				window: { id: "spark", label: "5 hours", resetsAt: now + 5 * 60 * 60 * 1_000 },
				amount: { unit: "percent", usedFraction: 0 },
				status: "ok",
			},
		],
	},
	{
		provider: "OpenAI",
		fetchedAt: now - 60_000,
		metadata: { orgName: "Codex", plan: "Codex" },
		resetCredits: { availableCount: 2 },
		limits: [
			{
				id: "requests",
				label: "Requests",
				scope: { provider: "OpenAI", accountId: "acct-other" },
				amount: { unit: "requests", used: 5, limit: 100 },
				status: "unknown",
			},
		],
	},
];

function renderUsage(overrides: Partial<Parameters<typeof UsagePanel>[0]> = {}): string {
	return renderToStaticMarkup(
		<UsagePanel
			status="open"
			reports={reports}
			loading={false}
			error={undefined}
			onRefresh={() => {}}
			onClose={() => {}}
			{...overrides}
		/>,
	);
}

describe("UsagePanel", () => {
	test("renders one identity and one gauge per provider limit", () => {
		const html = renderUsage({ error: "stale report" });
		expect(html.match(/class="usage-panel__age"/g)).toHaveLength(1);
		expect(html).toContain("<h3>Anthropic</h3><span>acme-eng</span><span>Prolite</span>");
		expect(html).toContain("<span>Saved reset credits</span><b>1</b>");
		expect(html).toContain("<span>Saved reset credits</span><b>2</b>");
		expect(html.match(/Codex/g)).toHaveLength(1);
		expect(html.match(/Spark/g)).toHaveLength(1);
		expect(html.match(/class="meter" data-high="true"/g)).toHaveLength(1);
		expect(html.match(/class="meter" data-high="false"/g)).toHaveLength(2);

		const unwindowed = html.match(/Requests[\s\S]*?<\/li>/)?.[0] ?? "";
		expect(unwindowed).toContain("5%");
		expect(unwindowed).not.toContain("usage-panel__reset");
		expect(html).not.toContain("acct-secret");
		expect(html).not.toContain("acct-other");
		expect(html).not.toContain("used");
		expect(html).not.toContain("remaining");
		expect(html).not.toContain("warning");
		expect(html).not.toContain("report note");
		expect(html).not.toContain("limit note");
		expect(html).not.toContain("read-only");
		expect(html).toContain("stale report");
	});

	test("leaves out a limit nobody measured and shows one that is over", () => {
		const limitReport: UsageReport = {
			provider: "limits",
			fetchedAt: now,
			limits: [
				{
					id: "missing",
					label: "Missing",
					scope: { provider: "limits" },
					amount: { unit: "percent" },
				},
				{
					id: "over",
					label: "Monthly",
					scope: { provider: "limits" },
					window: { id: "month", label: "Monthly" },
					amount: { unit: "percent", usedFraction: 1.25 },
				},
			],
		};
		const html = renderUsage({ reports: [limitReport] });
		expect(html).not.toContain("Missing");
		expect(html).toContain("125%");
		expect(html).toContain("width:100%");
	});

	test("keeps distinct organization and plan labels", () => {
		const html = renderUsage({
			reports: [
				{
					provider: "separator-provider",
					fetchedAt: now,
					metadata: { orgName: "team-one", plan: "team_one" },
					limits: [
						{
							id: "requests",
							label: "Requests",
							scope: { provider: "separator-provider" },
							amount: { unit: "requests", used: 1, limit: 2 },
						},
					],
				},
			],
		});
		expect(html).toContain("<span>team-one</span><span>Team One</span>");
	});

	test("keeps error, loading, and settled empty states explicit", () => {
		const errorOnly = renderUsage({ reports: undefined, error: "fetch failed" });
		expect(errorOnly).toContain("fetch failed");
		expect(errorOnly).not.toContain("loading-mark");
		expect(errorOnly).not.toContain("No provider reports its limits");

		const loading = renderUsage({ reports: undefined, loading: true });
		expect(loading).toContain("loading-mark");
		expect(loading).not.toContain("No provider reports its limits");

		const empty = renderUsage({ reports: [], loading: false });
		expect(empty).toContain("No provider reports its limits");
		expect(empty).not.toContain("loading-mark");
	});
});

/*
 * What the server sends, in the shape the mappers build: `window.label` names the
 * limit and a trailing parenthetical on `label` qualifies it. Two weekly rows that
 * differ only by model must not print as one word twice.
 */
const shaped: UsageReport[] = [
	{
		provider: "anthropic",
		fetchedAt: now,
		limits: [
			{
				id: "session-0",
				label: "Session (5 hours)",
				scope: { provider: "anthropic" },
				window: { id: "session", label: "Session", resetsAt: now + 3_600_000 },
				amount: { unit: "percent", usedFraction: 0.17 },
				status: "ok",
			},
			{
				id: "weekly_all-1",
				label: "Weekly",
				scope: { provider: "anthropic" },
				window: { id: "weekly_all", label: "Weekly", resetsAt: now + 86_400_000 },
				amount: { unit: "percent", usedFraction: 0.12 },
				status: "ok",
			},
			{
				id: "weekly_scoped-2",
				label: "Weekly (Fable)",
				scope: { provider: "anthropic" },
				window: { id: "weekly_scoped", label: "Weekly" },
				amount: { unit: "percent", usedFraction: 0 },
				status: "ok",
			},
		],
	},
];

describe("UsagePanel names", () => {
	test("qualifies a row rather than repeating its name", () => {
		const html = renderUsage({ reports: shaped });
		expect(html).toContain("Session<small>5 hours</small>");
		expect(html).not.toContain("Session (5 hours)");
	});

	test("tells two weekly limits apart by the model one covers", () => {
		const html = renderUsage({ reports: shaped });
		expect(html).toContain("<span>Weekly</span>");
		expect(html).toContain("<span>Weekly<small>Fable</small></span>");
	});
});

/*
 * The trend view renders statically, so the toggle cannot be clicked here. What can be
 * pinned is that it is offered only when a series can be asked for, and that each
 * state says which one it is rather than showing an empty frame.
 */
describe("UsagePanel trend", () => {
	test("offers the trend only when a series can be loaded", () => {
		expect(renderUsage()).not.toContain(">Trend<");
		expect(renderUsage({ onLoadSamples: () => {} })).toContain(">Trend<");
	});

	test("keeps the gauges as the view a panel opens on", () => {
		const html = renderUsage({ onLoadSamples: () => {} });
		expect(html).toContain("<h3>Anthropic</h3>");
		expect(html).toContain(">Trend<");
	});
});

describe("QuotaTrend", () => {
	const sample = (at: number, usedFraction?: number): QuotaSample => ({
		at,
		provider: "anthropic",
		limits: [
			{
				id: "five_hour",
				label: "Session",
				...(usedFraction === undefined ? {} : { usedFraction }),
			},
		],
	});
	const turn = (turnId: string, startedAt: number, endedAt: number): TurnUsageRecord => ({
		turnId,
		sessionId: "s1",
		cwd: "/work",
		startedAt,
		endedAt,
		activeModel: { provider: "anthropic", id: "claude-fable-5-1" },
		tokens: { input: 10, output: 5, reasoning: 0, cacheRead: 2_000, cacheWrite: 0, total: 2_015 },
	});

	function render(props: Partial<Parameters<typeof QuotaTrend>[0]> = {}): string {
		return renderToStaticMarkup(
			<QuotaTrend samples={[]} turns={[]} loading={false} error={undefined} {...props} />,
		);
	}

	test("says what a trend needs, rather than showing an empty frame", () => {
		expect(render()).toContain("a trend needs two");
		expect(render({ samples: [sample(1_000, 0.1)] })).toContain("a trend needs two");
	});

	test("shows that it is loading rather than saying there is nothing", () => {
		expect(render({ loading: true })).toContain("loading-mark");
	});

	test("shows an error instead of an empty series", () => {
		expect(render({ error: "not connected" })).toContain("not connected");
	});

	test("reports a comparable interval with its movement and its tokens", () => {
		const html = render({
			samples: [sample(1_000, 0.1), sample(2_000, 0.12)],
			turns: [turn("t1", 1_100, 1_200)],
		});
		/* The turn's 2k cache reads are not in the figure; its 15 other tokens are. */
		expect(html).toContain("<td>2.00%</td><td>15</td><td>1 of 1</td></tr>");
	});

	/* Marked rather than dropped, so how much of the series was unusable is visible. */
	test("names why an interval could not be compared", () => {
		const html = render({ samples: [sample(1_000, 0.1), sample(2_000, 0.12)], turns: [] });
		expect(html).toContain('Comparable</th><th scope="col">Nothing ran</th></tr>');
		expect(html).toContain("<td>0 of 1</td><td>1</td></tr>");
	});

	test("says that other apps move a reading, where the numbers are", () => {
		const html = render({
			samples: [sample(1_000, 0.1), sample(2_000, 0.12)],
			turns: [turn("t1", 1_100, 1_200)],
		});
		expect(html).toContain("Other apps on the same subscription");
	});
});
