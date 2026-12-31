import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { EffortMark } from "./EffortMark.tsx";
import { RunLine } from "./RunLine.tsx";

describe("EffortMark", () => {
	const squares = (fill: number, attribute: string): boolean[] =>
		[
			...renderToStaticMarkup(<EffortMark fill={fill} />).matchAll(
				new RegExp(`${attribute}="(true|false)"`, "g"),
			),
		].map((match) => match[1] === "true");

	test("always draws four squares, filled from the left", () => {
		expect(squares(0, "data-filled")).toEqual([false, false, false, false]);
		expect(squares(2, "data-filled")).toEqual([true, true, false, false]);
		expect(squares(4, "data-filled")).toEqual([true, true, true, true]);
	});

	test("tints the step just reached", () => {
		expect(squares(3, "data-lead")).toEqual([false, false, true, false]);
		expect(squares(0, "data-lead")).toEqual([false, false, false, false]);
	});
});

describe("RunLine", () => {
	const base = {
		name: "Claude Sonnet 5",
		fullId: "anthropic/claude-sonnet-5",
		effort: "medium" as const,
		onOpen: () => {},
	};

	test("names the model and its effort, and keeps the full id within reach", () => {
		const html = renderToStaticMarkup(<RunLine {...base} />);
		expect(html).toContain("<span>Claude Sonnet 5</span><em>medium</em>");
		expect(html).toContain('title="anthropic/claude-sonnet-5"');
	});

	test("says nothing about effort for a model with no scale", () => {
		const html = renderToStaticMarkup(<RunLine {...base} effort={undefined} />);
		expect(html).not.toContain("<em>");
		expect(html).toContain('aria-label="Model Claude Sonnet 5"');
	});

	test("disables while the model is switching", () => {
		expect(renderToStaticMarkup(<RunLine {...base} disabled />)).toContain("disabled");
	});
});
