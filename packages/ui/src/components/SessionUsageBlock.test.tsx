import { describe, expect, test } from "bun:test";
import type { UsageReport } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { SessionUsageBlock } from "./SessionUsageBlock.tsx";

const HOUR = 60 * 60 * 1000;

function report(
	provider: string,
	limits: Array<{ id: string; usedFraction?: number; resetsIn?: number }>,
): UsageReport {
	return {
		provider,
		fetchedAt: 0,
		limits: limits.map(({ id, usedFraction, resetsIn = 72 * HOUR }) => ({
			id,
			label: id,
			scope: { provider },
			window: { id, label: id, resetsAt: Date.now() + resetsIn },
			amount: { unit: "percent", ...(usedFraction === undefined ? {} : { usedFraction }) },
			status: "ok",
		})),
	};
}

function render(reports: UsageReport[] | undefined): string {
	return renderToStaticMarkup(<SessionUsageBlock reports={reports} />);
}

describe("SessionUsageBlock", () => {
	test("gives one row per provider, by name, with its percentage", () => {
		const html = render([
			report("openai-codex", [{ id: "week", usedFraction: 0 }]),
			report("anthropic", [{ id: "week", usedFraction: 0.11 }]),
		]);

		expect(html).toContain("<b>OpenAI Codex</b>");
		expect(html).toContain("<b>Anthropic</b>");
		expect(html).toContain(">0%<");
		expect(html).toContain(">11%<");
		expect(html).toContain("width:11%");
	});

	test("shows the fullest limit a provider reports, which stops work first", () => {
		const html = render([
			report("anthropic", [
				{ id: "session", usedFraction: 0.04 },
				{ id: "week", usedFraction: 0.42 },
				{ id: "week-scoped", usedFraction: 0.01 },
			]),
		]);

		expect(html).toContain(">42%<");
		expect(html.match(/usage-row"/g)).toHaveLength(1);
	});

	/* A provider past its limit reports over 100, and a bar cannot show that. */
	test("holds the bar at full when a provider is over", () => {
		expect(render([report("anthropic", [{ id: "week", usedFraction: 1.4 }])])).toContain(
			"width:100%",
		);
	});

	test("renders nothing without a percentage to show", () => {
		expect(render(undefined)).toBe("");
		expect(render([])).toBe("");
		expect(render([report("anthropic", [{ id: "week" }])])).toBe("");
	});

	test("says when a limit resets only once it is close to full", () => {
		const day = new Intl.DateTimeFormat(undefined, { weekday: "long" }).format(
			Date.now() + 72 * HOUR,
		);
		expect(render([report("anthropic", [{ id: "week", usedFraction: 0.79 }])])).not.toContain(
			"resets",
		);
		expect(render([report("anthropic", [{ id: "week", usedFraction: 0.84 }])])).toContain(
			`resets ${day}`,
		);
		expect(
			render([report("anthropic", [{ id: "session", usedFraction: 0.84, resetsIn: 2 * HOUR }])]),
		).toContain("resets at ");
	});
});
