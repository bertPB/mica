import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentRun } from "../lib/subagent-runs.ts";
import { saveToolCardOpenChoice, ToolCard } from "./ToolCard.tsx";

function run(overrides: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id: "agent-1",
		toolCallId: "call-1",
		state: "running",
		background: false,
		displayName: "Parser review",
		description: "Review parser",
		type: "general-purpose",
		modelName: "faux/faux-1",
		tags: ["foreground", "high"],
		activity: "Reading parser files",
		turnCount: 2,
		maxTurns: 5,
		toolUses: 4,
		tokens: "3.8k token",
		cost: 0.0123,
		durationMs: 2_300,
		...overrides,
	};
}

describe("ToolCard disclosure", () => {
	test("does not save a programmatic native toggle as an explicit choice", () => {
		const changes: boolean[] = [];
		const onOpenChange = (open: boolean) => changes.push(open);

		saveToolCardOpenChoice("native-toggle", true, true, onOpenChange);
		expect(changes).toEqual([]);

		saveToolCardOpenChoice("summary-activation", false, true, onOpenChange);
		expect(changes).toEqual([]);

		saveToolCardOpenChoice("summary-activation", true, false, onOpenChange);
		expect(changes).toEqual([false]);
	});
});

describe("ToolCard output", () => {
	test("shows the first lines of long output rather than a second toggle", () => {
		const output = `${Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
		const html = renderToStaticMarkup(
			<ToolCard
				callId="call-out"
				name="bash"
				args={{ command: "seq 20" }}
				activity={{
					toolCallId: "call-out",
					toolName: "bash",
					arguments: { command: "seq 20" },
					status: "ok",
					output,
				}}
				open
			/>,
		);

		expect(html).toContain("line 8");
		expect(html).not.toContain("line 9");
		expect(html).toContain("Show all 20 lines");
		expect(html).not.toContain("chars)");
	});
});

test("a failed browser call says why beside its card", () => {
	const html = renderToStaticMarkup(
		<ToolCard
			callId="call-browser"
			name="browser_run"
			args={{ code: "x" }}
			activity={{
				toolCallId: "call-browser",
				toolName: "browser_run",
				arguments: { code: "x" },
				status: "error",
				output: "browser_run failed: no button Save",
				details: { url: "https://example.test", title: "Example", steps: [] },
			}}
			open
		/>,
	);
	expect(html).toContain("no button Save");
});

describe("ToolCard Agent helper", () => {
	test("renders a foreground run with its name, type, activity and time", () => {
		const html = renderToStaticMarkup(
			<ToolCard name="Agent" args={{ prompt: "Inspect the parser." }} run={run()} />,
		);

		expect(html).toContain("Review parser");
		expect(html).toContain("general-purpose");
		expect(html).toContain("Reading parser files");
		expect(html).toContain("2s");
		expect(html).not.toContain("3.8k token");
	});

	test("opens a background run's transcript from its line", () => {
		const html = renderToStaticMarkup(
			<ToolCard
				name="Agent"
				args={{ prompt: "Index the project." }}
				run={run({
					id: "agent-background",
					toolCallId: "call-background",
					state: "background",
					background: true,
					displayName: "Project index",
					outputFile: "/tmp/project-index.output",
					durationMs: undefined,
				})}
				onOpenSubagent={() => undefined}
			/>,
		);

		expect(html).toContain("Review parser");
		expect(html).toContain('data-subagent-id="agent-background"');
		expect(html).toContain('<button type="button" class="work-row"');
		expect(html).not.toContain("Reading parser files");
	});

	test("renders a completed answer as markdown", () => {
		const html = renderToStaticMarkup(
			<ToolCard
				name="Agent"
				args={{ prompt: "Inspect the parser." }}
				run={run({
					state: "completed",
					activity: undefined,
					result: "**Parser is sound.**\n\nNo changes needed.",
					durationMs: 4_200,
				})}
			/>,
		);

		expect(html).toContain("completed");
		expect(html).toContain("4s");
		expect(html).toContain("Parser is sound.");
		expect(html).toContain("<strong>Parser is sound.</strong>");
		expect(html).not.toContain("Reading parser files");
	});

	test("keeps the existing card props for another tool", () => {
		const html = renderToStaticMarkup(
			<ToolCard
				name="read"
				args={{ path: "packages/ui/src/components/ToolCard.tsx", i: "Reading the card" }}
				callId="call-read"
				argument="packages/ui/src/components/ToolCard.tsx"
				durationMs={4_200}
			/>,
		);

		expect(html).toContain('data-tool-call-id="call-read"');
		expect(html).toContain("machinery-row__argument");
		expect(html).toContain("machinery-row__duration");
		expect(html).toContain("4.2s");
	});
});

test("bash shows effective execution, raw log, and honest unavailable status", () => {
	const commandOutput = {
		originalCommand: "git status",
		effectiveCommand: "rtk git status",
		rawLogPath: "/sessions/s/local/command-output/raw.log",
		status: "rewritten",
	};
	const html = renderToStaticMarkup(
		<ToolCard
			name="bash"
			args={{ command: "git status" }}
			open
			activity={{
				toolCallId: "bash-1",
				toolName: "bash",
				arguments: { command: "git status" },
				status: "ok",
				output: "clean",
				details: { commandOutput },
			}}
		/>,
	);
	expect(html).toContain("Ran as");
	expect(html).toContain("rtk git status");
	expect(html).toContain("Raw log");
	const missing = renderToStaticMarkup(
		<ToolCard
			name="bash"
			args={{ command: "git status" }}
			open
			activity={{
				toolCallId: "bash-2",
				toolName: "bash",
				arguments: { command: "git status" },
				status: "ok",
				output: "clean",
				details: {
					commandOutput: {
						...commandOutput,
						effectiveCommand: "git status",
						status: "missing",
						reason: "RTK is not installed",
					},
				},
			}}
		/>,
	);
	expect(missing).toContain("RTK is not installed");
	expect(missing).not.toContain("Ran as");
	const timeout = renderToStaticMarkup(
		<ToolCard
			name="bash"
			args={{ command: "git status" }}
			open
			activity={{
				toolCallId: "timeout",
				toolName: "bash",
				arguments: { command: "git status" },
				status: "ok",
				output: "clean",
				details: {
					commandOutput: {
						...commandOutput,
						effectiveCommand: "git status",
						status: "timeout",
						reason: "RTK rewrite timed out",
					},
				},
			}}
		/>,
	);
	expect(timeout).toContain("RTK rewrite timed out");
	expect(timeout).toContain("Raw log");
});
