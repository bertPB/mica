import { describe, expect, test } from "bun:test";
import {
	argsWorthShowing,
	chatToolActivity,
	firstLine,
	movedPast,
	spawnRequests,
	terminalLines,
	toolArgumentSummary,
	withoutEchoedCommand,
} from "./tool-output.ts";

const blocked = (command: string) =>
	`Blocked: Use the \`read\` tool instead of cat/head/tail.\n\nOriginal command: ${command}`;

describe("the command a card already shows", () => {
	const command = "pwd && git -C /home/you/Desktop/pi-workflow log --oneline -10";

	test("an echo of the displayed command is dropped", () => {
		// The card prints the command directly above this, so the echo repeats a line
		// already on screen — and for a long pipeline it is most of the block.
		expect(withoutEchoedCommand(blocked(command), command)).toBe(
			"Blocked: Use the `read` tool instead of cat/head/tail.",
		);
	});

	test("an echo of something else is kept", () => {
		/*
		 * The whole point of matching rather than pattern-hunting: if the quoted text is
		 * not what the card is showing, it is information rather than repetition.
		 */
		const output = blocked("rm -rf /something/else");
		expect(withoutEchoedCommand(output, command)).toBe(output);
	});

	test("output with no echo is untouched", () => {
		expect(withoutEchoedCommand("Traceback (most recent call last):", command)).toBe(
			"Traceback (most recent call last):",
		);
	});

	test("nothing is dropped when the card shows no command", () => {
		// Without something on screen to compare against there is no proof of repetition.
		const output = blocked(command);
		expect(withoutEchoedCommand(output, undefined)).toBe(output);
	});

	test("surrounding whitespace does not defeat the match", () => {
		expect(withoutEchoedCommand(`${blocked(command)}\n\n`, `  ${command}  `)).toBe(
			"Blocked: Use the `read` tool instead of cat/head/tail.",
		);
	});
});

describe("summarising a failure", () => {
	test("the first line is what is kept", () => {
		// Tool failures are front-loaded, so one line says whether it needs opening.
		expect(firstLine("Blocked: use the `read` tool.\n\nOriginal command: x")).toBe(
			"Blocked: use the `read` tool.",
		);
	});

	test("a long line is cut with an ellipsis", () => {
		expect(firstLine("x".repeat(200), 20)).toBe(`${"x".repeat(19)}…`);
	});

	test("leading blank lines are skipped", () => {
		expect(firstLine("\n\n  real content here")).toBe("real content here");
	});
});

describe("failures the agent moved past", () => {
	const result = (index: number, toolCallId: string) => ({ index, role: "toolResult", toolCallId });
	const said = (index: number) => ({ index, role: "assistant" });

	test("a result with something after it has been moved past", () => {
		expect(movedPast([said(0), result(1, "call_a"), said(2)]).has("call_a")).toBe(true);
	});

	test("uses transcript order when message indexes come from different views", () => {
		expect(movedPast([result(100, "call_a"), said(0)]).has("call_a")).toBe(true);
	});

	test("a result that is still the last thing is not", () => {
		// This is the one being waited on, so it stays open.
		expect(movedPast([said(0), result(1, "call_a")]).has("call_a")).toBe(false);
	});

	test("an earlier failure folds away once the turn carries on", () => {
		const past = movedPast([said(0), result(1, "call_a"), said(2), result(3, "call_b")]);
		expect(past.has("call_a")).toBe(true);
		// `call_b` is the latest, so it stays open even though `call_a` did not.
		expect(past.has("call_b")).toBe(false);
	});

	test("an empty timeline moves past nothing", () => {
		expect(movedPast([]).size).toBe(0);
	});
});

describe("what a task call asked for", () => {
	test("the helpers are pulled out of the arguments", () => {
		// `i` is already the step's intent and `context` is shared preamble; the list is
		// the part worth reading.
		expect(
			spawnRequests({
				i: "Spawning demo subagent",
				context: "# Goal\nsomething",
				tasks: [{ name: "RandomTask", agent: "scout", task: "count the files" }],
			}),
		).toEqual([{ name: "RandomTask", agent: "scout", task: "count the files" }]);
	});

	test("a batch keeps its order", () => {
		const requests = spawnRequests({ tasks: [{ name: "A" }, { name: "B" }] });
		expect(requests?.map((request) => request.name)).toEqual(["A", "B"]);
	});

	test("an unexpected shape falls back rather than showing less than there is", () => {
		// An omp change must not quietly hide arguments; the raw dump takes over.
		expect(spawnRequests({ tasks: "not a list" })).toBeUndefined();
		expect(spawnRequests({ tasks: [42] })).toBeUndefined();
		expect(spawnRequests({})).toBeUndefined();
	});
});

describe("arguments worth dumping", () => {
	test("the intent is dropped, since the card already shows it", () => {
		expect(argsWorthShowing({ i: "Waiting for it", op: "wait", ids: ["A"] })).toEqual({
			op: "wait",
			ids: ["A"],
		});
	});

	test("its other names are dropped too", () => {
		expect(argsWorthShowing({ intent: "x", description: "y", path: "/tmp" })).toEqual({
			path: "/tmp",
		});
	});

	test("arguments that were only an intent show nothing at all", () => {
		// Better than an empty brace pair under a heading.
		expect(argsWorthShowing({ i: "just this" })).toBeUndefined();
		expect(argsWorthShowing({})).toBeUndefined();
	});
});

describe("folding while a turn is still running", () => {
	const result = (index: number, toolCallId: string) => ({ index, role: "toolResult", toolCallId });
	const said = (index: number) => ({ index, role: "assistant" });

	test("nothing folds mid-turn", () => {
		/*
		 * Without this a failure appears, is read, and collapses under the reader the
		 * instant the agent's next message starts. Content disappearing mid-read is worse
		 * than the clutter folding removes.
		 */
		expect(movedPast([said(0), result(1, "call_a"), said(2)], true).size).toBe(0);
	});

	test("the whole exchange settles once the turn is over", () => {
		expect(movedPast([said(0), result(1, "call_a"), said(2)], false).has("call_a")).toBe(true);
	});
});

describe("what an mcp call says it did", () => {
	/*
	 * The adapter gives the model one tool and asks it to say what it wants in the
	 * arguments. A successful call attaches no structured details, so the arguments
	 * are the only place a reader can learn which server was involved. Without this
	 * every MCP call was a card labelled `mcp` and nothing else.
	 */
	test("names the server tool it called", () => {
		expect(toolArgumentSummary("mcp", { tool: "chrome_devtools_take_screenshot", args: {} })).toBe(
			"chrome_devtools_take_screenshot",
		);
	});

	test("says what it searched for", () => {
		expect(toolArgumentSummary("mcp", { search: "screenshot" })).toBe("search screenshot");
	});

	test("says what it asked about", () => {
		expect(toolArgumentSummary("mcp", { describe: "probe_whoami" })).toBe("describe probe_whoami");
	});

	/* The bare call is how the model finds its bearings, and it is worth naming. */
	test("an empty call is the status call", () => {
		expect(toolArgumentSummary("mcp", {})).toBe("status");
	});
});

describe("Chat activity labels", () => {
	test("browser operations share a brief contextual label", () => {
		for (const name of [
			"browser_run",
			"browser_snapshot",
			"browser_screenshot",
			"web_search",
			"fetch_content",
			"get_search_content",
		]) {
			expect(chatToolActivity(name, {}, [])).toBe("Browsing");
		}
	});
	test("MCP labels use only known server names, including longest underscore prefixes", () => {
		const servers = ["chrome", "chrome_devtools"];
		for (const args of [
			{ server: "chrome_devtools" },
			{ connect: "chrome_devtools" },
			{ tool: "chrome_devtools_navigate" },
			{ describe: "chrome_devtools_navigate" },
		]) {
			expect(chatToolActivity("mcp", args, servers)).toBe("Using chrome_devtools");
		}
		expect(chatToolActivity("chrome_devtools_navigate", {}, servers)).toBe("Using chrome_devtools");
		expect(chatToolActivity("mcp", { server: "/secret/path" }, servers)).toBe("Using integrations");
		expect(chatToolActivity("mcpScript", { code: "chrome_devtools_navigate" }, servers)).toBe(
			"Using integrations",
		);
		expect(chatToolActivity("read", { path: "/secret/path" }, servers)).toBe("Thinking");
	});
});

test("what a terminal would show of a command's output", () => {
	const esc = "\u001b";
	expect(
		terminalLines(
			`${esc}[1;32mok${esc}[0m\r\n${esc}]0;title\u0007plain\n 1%\r 50%\r${esc}[K100%\r\nold${esc}[2K${esc}[1Gnew\n${esc}[3`,
		),
	).toEqual(["ok", "plain", "100%", "new"]);
});

describe("what a powershell call says it did", () => {
	test("is the command it ran on the PC", () => {
		expect(toolArgumentSummary("powershell", { command: "Get-PSDrive C", timeout: 30 })).toBe(
			"Get-PSDrive C",
		);
	});
});
