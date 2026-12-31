import { expect, test } from "bun:test";
import type { AgentRun } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentRun } from "../lib/subagent-runs.ts";
import { SubagentTranscript } from "./SubagentTranscript.tsx";

const renderers = {
	transcript: (run: SubagentRun) =>
		renderToStaticMarkup(
			<SubagentTranscript
				run={run}
				onFetch={async () => ({ sessionFile: "", nextByte: 0, reset: false, messages: [] })}
				onClose={() => undefined}
				depth={0}
				onOpenSubagent={() => undefined}
				onRevealToolCall={() => undefined}
			/>,
		),
};
for (const [surface, render] of Object.entries(renderers)) {
	for (const source of ["pin", "explicit", "role", "parent", "default"] as const) {
		test(`${surface} shows ${source} routing before output`, () => {
			const html = render({
				id: "routing-run",
				state: "running",
				background: false,
				routing: {
					requested: { role: "economy" },
					effective: { model: "provider/model", effort: "low" },
					source,
					escalated: "economy unavailable",
					context: { mode: "brief", estimatedTokens: 1234 },
				},
			});
			expect(html).toContain("<dt>Model</dt><dd>model</dd>");
			expect(html).toContain("<dt>Effort</dt><dd>low</dd>");
			expect(html).not.toContain("1,234 tokens");
		});
	}
	test(`${surface} omits missing and unknown legacy routing`, () => {
		for (const routing of [undefined, { source: "unknown" } as unknown as AgentRun["routing"]]) {
			const html = render({ id: "legacy", state: "running", background: false, routing });
			for (const text of [
				"effort:",
				"context:",
				"estimated handoff:",
				"inherited from parent",
				"role:",
			])
				expect(html).not.toContain(text);
		}
	});
}
test("helper record exposes routing without truncation and removes superseded invocation tags", () => {
	const html = renderers.transcript({
		id: "resumed",
		state: "completed",
		background: false,
		tags: ["thinking: high", "inherit context", "worktree", "background"],
		routing: {
			requested: {},
			effective: { model: "provider/model", effort: "low" },
			source: "parent",
			context: { mode: "resume", estimatedTokens: 1234 },
		},
	});
	expect(html).toContain("<dt>Model</dt><dd>model</dd>");
	expect(html).toContain("<dt>Effort</dt><dd>low</dd>");
	expect(html).not.toContain("1,234 tokens");
	expect(html).not.toContain("thinking: high");
	expect(html).not.toContain("inherit context");
	expect(html).not.toContain("worktree · background");
});

test("legacy helper records use invocation thinking for effort", () => {
	const html = renderers.transcript({
		id: "legacy-tags",
		state: "completed",
		background: false,
		tags: ["thinking: high", "inherit context"],
	});
	expect(html).toContain("<dt>Effort</dt><dd>high</dd>");
});

test("nested helper projection receives the owning session live or historical agent table", async () => {
	const source = await Bun.file(new URL("./SubagentTranscript.tsx", import.meta.url)).text();
	expect(source).toContain("state.states[state.selectedSessionId]?.agentRuns ??");
	expect(source).toContain("state.historyAgentRuns[state.selectedSessionId]");
	expect(source).toContain("...(table ? { table } : {})");
});
