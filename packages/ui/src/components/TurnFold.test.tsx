import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { resultsByCall, type ToolActivity } from "../lib/timeline.ts";
import { nextDisclosureChoice, TurnFold } from "./TurnFold.tsx";

let next = 0;

function call(
	name: string,
	at: number,
	args: Record<string, unknown> = {},
	intent?: string,
): ChatMessage {
	next += 1;
	return {
		role: "assistant",
		id: `msg:${next}`,
		index: next,
		timestamp: at,
		model: "gpt-5.6-sol",
		content: [
			{
				type: "toolCall",
				id: `call_${next}`,
				name,
				arguments: args,
				...(intent !== undefined ? { intent } : {}),
			},
		],
	};
}

function result(issuer: ChatMessage, at: number): ChatMessage {
	const part = issuer.content[0];
	next += 1;
	return {
		role: "toolResult",
		id: `msg:${next}`,
		index: next,
		timestamp: at,
		toolCallId: part?.type === "toolCall" ? part.id : "",
		toolName: part?.type === "toolCall" ? part.name : "",
		isError: false,
		content: [{ type: "text", text: "done" }],
	};
}

function callId(message: ChatMessage): string {
	const part = message.content[0];
	return part?.type === "toolCall" ? part.id : "";
}

function render(
	steps: readonly ChatMessage[],
	results: readonly ChatMessage[],
	options: {
		tools?: Record<string, ToolActivity>;
		live?: boolean;
		now?: number;
		revealCallId?: string | null;
		openState?: boolean;
	} = {},
): string {
	return renderToStaticMarkup(
		<TurnFold
			calls={steps.flatMap((message) =>
				message.content
					.filter((part) => part.type === "toolCall")
					.map((part) => ({ message, part })),
			)}
			results={resultsByCall(results)}
			tools={options.tools ?? {}}
			live={options.live ?? false}
			now={options.now ?? 0}
			{...(options.revealCallId !== undefined ? { revealCallId: options.revealCallId } : {})}
			{...(options.openState !== undefined ? { openState: options.openState } : {})}
		/>,
	);
}

describe("the turn fold", () => {
	test("does not save a fold choice while expand-all temporarily forces it open", () => {
		expect(nextDisclosureChoice(true, true)).toBeUndefined();
		expect(nextDisclosureChoice(false, true)).toBe(false);
		expect(nextDisclosureChoice(false, false)).toBe(true);
	});

	test("draws one row for a multi-step run, closed, as history and a clock", () => {
		const steps = [call("read", 1_000), call("edit", 2_000)];
		const html = render(steps, [
			result(steps[0] as ChatMessage, 1_400),
			result(steps[1] as ChatMessage, 2_400),
		]);

		// The row is the transcript's own row, so a fold is not a second kind of card.
		expect(html).toContain('class="turn-fold__row work-row"');
		expect(html).toContain('aria-expanded="false"');
		// Settled work is named after what it did, with the total at the trailing edge.
		expect(html).toContain("Edited");
		expect(html).toContain('class="work-row__time">');
		// Closed, so no ledger and none of the cards behind it.
		expect(html).not.toContain("turn-fold__ledger");
		expect(html).not.toContain("machinery-row__details");
	});

	test("says which tool is in flight while the turn works", () => {
		const bash = call("bash", 1_000);
		const id = callId(bash);
		const tools: Record<string, ToolActivity> = {
			[id]: {
				toolCallId: id,
				toolName: "bash",
				arguments: {},
				intent: "Type checking and linting",
				status: "running",
			},
		};
		const html = render([bash], [], { tools, live: true, now: 5_000 });

		expect(html).toContain('class="turn-fold__row live-row"');
		expect(html).toContain("Running");
		expect(html).toContain("Type checking and linting");
		expect(html).toContain('class="live-row__time">4s<');
		// No progress bar in any state: how many calls are left is unknowable.
		expect(html).not.toContain("progress");
	});
	test("keeps the latest action visible while a newer call runs", () => {
		const read = call("read", 1_000, { path: "src/a.ts" });
		const bash = call("bash", 2_000, { command: "bun test" });
		const html = render([read, bash], [result(read, 1_400)], {
			live: true,
			now: 3_000,
		});

		expect(html).toContain("Running");
		expect(html).toContain("bun test");
		expect(html).toContain('class="live-row__time">2s<');
	});

	test("keeps the live row running after a call completes", () => {
		const read = call("read", 1_000, { path: "src/a.ts" });
		const html = render([read], [result(read, 1_400)], { live: true, now: 2_000 });

		expect(html).toContain('class="turn-fold__row live-row"');
		expect(html).toContain("Reading");
		expect(html).toContain("a.ts");
		expect(html).not.toContain("src/a.ts");
		expect(html).toContain('class="live-row__time">1s<');
	});

	test("drops the leading cd from the command in flight", () => {
		const bash = call("bash", 1_000, { command: "cd /home/me/project && bun run check" });
		const html = render([bash], [], { live: true, now: 2_000 });

		expect(html).toContain("bun run check");
		expect(html).not.toContain("/home/me/project");
	});

	test("names a run whose steps carry nothing by the tools it used, once each", () => {
		const names = ["hub", "hub", "mcp", "hub"];
		const steps = names.map((name, index) => call(name, (index + 1) * 1_000));
		const html = render(
			steps,
			steps.map((step, index) => result(step, (index + 1) * 1_000 + 100)),
		);

		expect(html).toContain("hub, mcp");
	});

	test("keeps a settled unresolved run neutral", () => {
		const html = render([call("bash", 1_000)], []);

		expect(html).toContain('class="turn-fold__row work-row"');
		expect(html).not.toContain("work-row--failed");
	});

	test("marks a settled run that ended on a failure", () => {
		const first = call("read", 1_000, { path: "src/a.ts" });
		const second = call("read", 1_500, { path: "src/b.ts" });
		const bash = call("bash", 2_000, { command: "cd /repo && bun test" });
		const id = callId(bash);
		const tools: Record<string, ToolActivity> = {
			[id]: { toolCallId: id, toolName: "bash", arguments: {}, status: "error" },
		};
		const html = render(
			[first, second, bash],
			[result(first, 1_100), result(second, 1_600), result(bash, 42_000)],
			{ tools },
		);

		expect(html).toContain("work-row--failed");
		expect(html).toContain("2 files");
		expect(html).toContain('turn-fold__failed-target">bun test<');
		expect(html).toContain('class="work-row__time">41s<');
	});

	test("does not repeat a failed command the label already names", () => {
		const bash = call("bash", 1_000, { command: "bun test" });
		const id = callId(bash);
		const tools: Record<string, ToolActivity> = {
			[id]: { toolCallId: id, toolName: "bash", arguments: {}, status: "error" },
		};
		const html = render([bash], [result(bash, 2_000)], { tools });

		expect(html).toContain('work-row__label">Ran bun test<');
		expect(html).toContain("<span>failed</span>");
		expect(html).not.toContain("turn-fold__failed-target");
	});

	test("keeps the settled dot neutral after an earlier failure is recovered", () => {
		const bash = call("bash", 1_000);
		const read = call("read", 2_000);
		const failedId = callId(bash);
		const tools: Record<string, ToolActivity> = {
			[failedId]: { toolCallId: failedId, toolName: "bash", arguments: {}, status: "error" },
		};
		const html = render([bash, read], [result(bash, 1_100), result(read, 2_400)], { tools });

		expect(html).not.toContain("work-row--failed");
		expect(html).not.toContain("failed</span>");
	});

	describe.each(["bash", "powershell"])("a %s command", (tool) => {
		const command = "$R='a/b'; gh pr checks 8194 -R $R";
		const words = "Waiting for the CI checks of #8194";
		const running = (id: string, activity: Partial<ToolActivity>) => ({
			[id]: {
				toolCallId: id,
				toolName: tool,
				arguments: {},
				status: "running" as const,
				startedAt: 10_000,
				...activity,
			},
		});
		const printed = (text: string) => ({ partialResult: { content: [{ type: "text", text }] } });

		test("is named by its description, running, settled and in the open list", () => {
			const step = call(tool, 1_000, { description: words, command });
			const live = render([step], [], { live: true, now: 2_000 });
			expect(live).toContain(
				`live-row__verb">Running</span><span class="live-row__intent">${words}<`,
			);
			expect(live).not.toContain("gh pr checks");

			const settled = render([step], [result(step, 2_000)]);
			expect(settled).toContain(`work-row__label">${words}<`);
			expect(settled).not.toContain("gh pr checks");

			const open = render([step], [result(step, 2_000)], { openState: true });
			expect(open).toContain(`turn-fold__step-purpose">${words}<`);
			expect(open).toContain("gh pr checks");
		});

		test("falls back to the command without one", () => {
			for (const args of [
				{ command: "gh pr checks" },
				{ command: "gh pr checks", description: " " },
			]) {
				const step = call(tool, 1_000, args);
				expect(render([step], [], { live: true, now: 2_000 })).toContain(
					'live-row__target">gh pr checks<',
				);
				const open = render([step], [result(step, 2_000)], { openState: true });
				expect(open).toContain('work-row__label">Ran gh pr checks<');
				expect(open).toContain('turn-fold__step-target">gh pr checks<');
			}
		});

		test("shows its newest lines after three seconds, until it ends", () => {
			const step = call(tool, 1_000, { description: words, command });
			const id = callId(step);
			const tools = running(id, printed("one\ntwo\n\n\u001b[32mthree\u001b[0m\r\n1%\r50%\r99%"));
			const at = (now: number, activity = tools) =>
				render([step], [], { tools: activity, live: true, now });

			// The model took nine seconds to write the call, which is not time it ran.
			expect(at(12_900)).not.toContain("turn-fold__peek");
			expect(at(13_000)).toContain('turn-fold__peek-lines">two\nthree\n99%</pre>');
			expect(at(60_000, running(id, {}))).not.toContain("turn-fold__peek");
			expect(at(60_000, running(id, printed("\n \n")))).not.toContain("turn-fold__peek");
			expect(at(60_000, running(id, { ...printed("x"), status: "ok", output: "x" }))).not.toContain(
				"turn-fold__peek",
			);
			expect(render([step], [result(step, 20_000)], { tools })).not.toContain("turn-fold__peek");
		});
	});

	test("does not say running twice", () => {
		const step = call("bash", 1_000, { command: "bun test", description: "Running the tests" });
		expect(render([step], [], { live: true, now: 2_000 })).toContain(
			'live-row__intent">the tests<',
		);
		expect(render([step], [result(step, 2_000)])).toContain('work-row__label">Running the tests<');
	});

	test("names a failed command by its description", () => {
		const reads = [1, 2].map((at) => call("read", at * 1_000, { path: `${at}.ts` }));
		const bash = call("bash", 3_000, { command: "bun test", description: "Running the tests" });
		const id = callId(bash);
		const html = render(
			[...reads, bash],
			[...reads, bash].map((step, index) => result(step, 4_000 + index)),
			{ tools: { [id]: { toolCallId: id, toolName: "bash", arguments: {}, status: "error" } } },
		);
		expect(html).toContain('turn-fold__failed-purpose">Running the tests<');
	});

	test("draws nothing for a turn that made no calls", () => {
		const spoke: ChatMessage = {
			role: "assistant",
			id: "msg:spoke",
			index: 1,
			timestamp: 1_000,
			model: "gpt-5.6-sol",
			content: [{ type: "text", text: "Done." }],
		};

		expect(render([spoke], [])).toBe("");
	});

	test("opens on the call the reader was sent back to, and holds the older ones back", () => {
		const steps = Array.from({ length: 9 }, (_, index) => call("read", (index + 1) * 1_000));
		const results = steps.map((step, index) => result(step, (index + 1) * 1_000 + 300));
		const newest = callId(steps[8] as ChatMessage);
		const html = render(steps, results, { revealCallId: newest });

		expect(html).toContain('aria-expanded="true"');
		expect(html).toContain("turn-fold__ledger");
		// Six rows inline, the other three named at the top rather than dropped.
		expect(html).toContain("3 more");
		expect(html.match(/class="turn-fold__step[ "]/g) ?? []).toHaveLength(6);
		expect(html).toContain(`data-tool-call-id="${newest}"`);
		expect(html).not.toContain(`data-tool-call-id="${callId(steps[0] as ChatMessage)}"`);
	});

	test("opens from a saved choice, with the ledger under its row", () => {
		const step = call("read", 1_000);
		const html = render([step], [], { openState: true });
		const row = html.indexOf("turn-fold__row");
		const disclosure = html.indexOf('class="turn-fold__disclosure"');

		expect(html).toContain('aria-expanded="true"');
		expect(row).toBeGreaterThan(-1);
		expect(disclosure).toBeGreaterThan(row);
		expect(html).toContain("turn-fold__ledger");
	});

	test("reaches a held-back call by showing the calls before it too", () => {
		const steps = Array.from({ length: 9 }, (_, index) => call("read", (index + 1) * 1_000));
		const results = steps.map((step, index) => result(step, (index + 1) * 1_000 + 300));
		const oldest = callId(steps[0] as ChatMessage);
		const html = render(steps, results, { revealCallId: oldest });

		expect(html).toContain(`data-tool-call-id="${oldest}"`);
		expect(html).not.toContain("3 more");
		expect(html.match(/class="turn-fold__step[ "]/g) ?? []).toHaveLength(9);
	});

	test("prints each step's duration to a tenth of a second", () => {
		const read = call("read", 1_000, { path: "src/a.ts" });
		const html = render([read], [result(read, 1_300)], { revealCallId: callId(read) });

		expect(html).toContain("0.3s");
		expect(html).toContain('turn-fold__step-file">a.ts<');
		expect(html).toContain('turn-fold__step-directory">src<');
	});
	test("shows a target when an older tool call has no name", () => {
		const unknown = call("", 1_000, { command: "printf hello" });
		const html = render([unknown], [result(unknown, 1_300)], {
			revealCallId: callId(unknown),
		});

		expect(html).toContain("tool call");
		expect(html).toContain("printf hello");
	});
});
