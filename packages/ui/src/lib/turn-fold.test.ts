import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "@mica/protocol";
import { formatElapsed, formatStepDuration } from "./active-work.ts";
import { resultsByCall, type ToolActivity } from "./timeline.ts";
import {
	foldOpenStateForCallIds,
	foldRun,
	LEDGER_CAP,
	runLabel,
	stepLocation,
	stepTarget,
} from "./turn-fold.ts";
import type { RunCall } from "./turns.ts";

let next = 0;

/** One assistant message carrying one tool call, issued at `at`. */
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

/** The result of the call `issuer` made, back at `at`. */
function result(issuer: ChatMessage, at: number, isError = false): ChatMessage {
	const part = issuer.content[0];
	const toolCallId = part?.type === "toolCall" ? part.id : "";
	next += 1;
	return {
		role: "toolResult",
		id: `msg:${next}`,
		index: next,
		timestamp: at,
		toolCallId,
		toolName: part?.type === "toolCall" ? part.name : "",
		isError,
		content: [{ type: "text", text: "done" }],
	};
}

function callId(message: ChatMessage): string {
	const part = message.content[0];
	return part?.type === "toolCall" ? part.id : "";
}

/** The messages a run was made of, as the calls the fold is given. */
function callsOf(steps: readonly ChatMessage[]): RunCall[] {
	return steps.flatMap((message) =>
		message.content.filter((part) => part.type === "toolCall").map((part) => ({ message, part })),
	);
}

function fold(
	steps: readonly ChatMessage[],
	results: readonly ChatMessage[],
	options: {
		tools?: Record<string, ToolActivity>;
		live?: boolean;
		now?: number;
		home?: string;
	} = {},
) {
	return foldRun({
		calls: callsOf(steps),
		results: resultsByCall(results),
		tools: options.tools ?? {},
		live: options.live ?? false,
		now: options.now ?? 0,
		home: options.home,
	});
}

test("a step names the machine it ran on, unless that is home", () => {
	const step = (name: string, args: Record<string, unknown>, home?: string) => {
		const issued = call(name, 1, args);
		const run = fold([issued], [result(issued, 2)], home ? { home } : {});
		return { place: run.ledger[0]?.place, label: runLabel(run) };
	};
	const build = { command: "cargo build", description: "Building" };
	expect(step("powershell", { ...build, machine: "VM" }, "DESK")).toEqual({
		place: "VM",
		label: { kind: "ran", verb: "Building", place: "VM" },
	});
	expect(step("powershell", { ...build, machine: "VM" }).place).toBe("VM");
	expect(step("start_job", { command: "x", name: "x", machine: "VM" }, "DESK").place).toBe("VM");
	for (const [args, home] of [
		[build, "DESK"],
		[{ ...build, machine: "desk" }, "DESK"],
		[{ ...build, machine: "server" }, undefined],
	] as const)
		expect(step("powershell", args, home).place).toBeUndefined();

	const copy = { fromMachine: "DESK", from: "out\\app.exe", toMachine: "VM", to: "app.exe" };
	expect(step("copy_file", copy, "DESK")).toEqual({
		place: "to VM",
		label: { kind: "other", verb: "Copied", object: "app.exe", place: "to VM" },
	});
	expect(step("copy_file", copy, "VM").place).toBe("from DESK");
	expect(step("copy_file", copy).place).toBe("DESK to VM");
});

describe("folding a run", () => {
	test("counts the calls that came back and times the whole run", () => {
		const read = call("read", 1_000);
		const edit = call("edit", 2_000);
		const run = fold([read, edit], [result(read, 1_400), result(edit, 3_000)]);

		expect(run.total).toBe(2);
		expect(run.done).toBe(2);
		// First call issued to last result back, not the gap between the two messages.
		expect(run.elapsedMs).toBe(2_000);
		expect(formatElapsed(run.elapsedMs)).toBe("2s");
	});

	test("times a run under a second to the tenth", () => {
		const steps = [call("read", 1_000), call("edit", 1_200), call("read", 1_400)];
		const run = fold(steps, [result(steps[2] as ChatMessage, 1_600)]);

		expect(formatElapsed(run.elapsedMs)).toBe("0.6s");
	});

	test("keeps the line count of an edit whose diff was left on the server", () => {
		const edit = call("edit", 1_000, { path: "/work/a.ts" });
		const stored = { ...result(edit, 2_000), deferred: true, changed: { added: 3, removed: 1 } };
		const run = fold([edit], [stored as ChatMessage]);

		expect(runLabel(run)).toMatchObject({ object: "a.ts", added: 3, removed: 1 });
	});

	test("runs the clock to now while the turn is still working", () => {
		const bash = call("bash", 1_000);
		const run = fold([bash], [], { live: true, now: 5_000 });

		expect(run.done).toBe(0);
		expect(run.current?.verb).toBe("bash");
		expect(run.elapsedMs).toBe(4_000);
	});

	test("names the call that runs, not a newer one still waiting for it", () => {
		const steps = [call("bash", 1_000), call("lsp", 1_000), call("bash", 1_000)];
		const [first, , last] = steps.map(callId);
		const started = (id = ""): Record<string, ToolActivity> => ({
			[id]: { toolCallId: id, toolName: "bash", arguments: {}, status: "running", startedAt: 1 },
		});
		const current = (tools: Record<string, ToolActivity>) =>
			fold(steps, [], { tools, live: true, now: 2_000 }).current?.toolCallId;

		expect(current(started(first))).toBe(first);
		expect(current({ ...started(first), ...started(last) })).toBe(last);
		expect(current({})).toBe(last);
	});

	test("marks only the final failed action as a run failure", () => {
		const read = call("read", 1_000);
		const bash = call("bash", 2_000);
		const run = fold([read, bash], [result(read, 1_100), result(bash, 4_000, true)]);

		expect(run.endedOnFailure).toBe(true);
		// A run still working says what it is doing rather than what has gone wrong.
		expect(
			fold([read, bash], [result(bash, 4_000, true)], { live: true, now: 5_000 }).endedOnFailure,
		).toBeUndefined();
	});

	test("keeps recovered failures on their steps without marking the run failed", () => {
		const bash = call("bash", 1_000);
		const read = call("read", 2_000);
		const run = fold([bash, read], [result(bash, 1_500, true), result(read, 2_400)]);

		expect(run.endedOnFailure).toBeUndefined();
		expect(run.ledger[0]?.failed).toBe(true);
		expect(run.ledger[1]?.failed).toBe(false);
	});

	test("keeps the latest call visible between tool calls", () => {
		const read = call("read", 1_000, { path: "src/a.ts" });
		const run = fold([read], [result(read, 1_400)], { live: true, now: 2_000 });

		expect(run.current).toBeUndefined();
		expect(run.latest?.verb).toBe("read");
		expect(run.latest?.argument).toBe("src/a.ts");
	});

	test("uses the call intent when activity has not arrived", () => {
		const bash = call("bash", 1_000, {}, "Checking the project");
		const run = fold([bash], [], { live: true, now: 2_000 });

		expect(run.latest?.summary).toBe("Checking the project");
	});

	test("keeps the newest six calls and holds the rest back", () => {
		const steps = Array.from({ length: 9 }, (_, index) => call("read", (index + 1) * 1_000));
		const run = fold(
			steps,
			steps.map((step, index) => result(step, (index + 1) * 1_000 + 100)),
		);

		expect(run.ledger).toHaveLength(LEDGER_CAP);
		expect(run.hidden).toHaveLength(3);
		// The run is read backwards from its outcome, so the last call is the last row.
		expect(run.ledger[LEDGER_CAP - 1]?.toolCallId).toBe(callId(steps[8] as ChatMessage));
		expect(run.hidden[0]?.toolCallId).toBe(callId(steps[0] as ChatMessage));
	});

	test("shows a short run whole", () => {
		const steps = [call("read", 1_000), call("read", 2_000)];
		const run = fold(steps, []);

		expect(run.hidden).toHaveLength(0);
		expect(run.ledger).toHaveLength(2);
	});

	test("marks the calls that changed a file", () => {
		const write = call("write", 1_000, { path: "src/a.ts" });
		const read = call("read", 2_000, { path: "src/a.ts" });
		const run = fold([write, read], []);

		expect(run.ledger[0]?.wrote).toBe(true);
		expect(run.ledger[1]?.wrote).toBe(false);
	});

	test("takes a call's own words for the summary and its target for the slot", () => {
		const read = call("read", 1_000, { path: "src/a.ts" });
		const id = callId(read);
		const tools: Record<string, ToolActivity> = {
			[id]: {
				toolCallId: id,
				toolName: "read",
				arguments: { path: "src/a.ts" },
				intent: "Reading the model",
				status: "ok",
			},
		};
		const run = fold([read], [result(read, 1_300)], { tools });

		expect(run.ledger[0]?.summary).toBe("Reading the model");
		expect(run.ledger[0]?.argument).toBe("src/a.ts");
		expect(run.ledger[0]?.durationMs).toBe(300);
		expect(formatStepDuration(run.ledger[0]?.durationMs)).toBe("0.3s");
	});

	test("drops a duration whose two timestamps disagree", () => {
		const read = call("read", 5_000);
		const run = fold([read], [result(read, 1_000)]);

		expect(run.ledger[0]?.durationMs).toBeUndefined();
		expect(run.ledger[0]?.running).toBe(false);
	});

	test("has nothing to draw for a turn that only speaks", () => {
		const spoke: ChatMessage = {
			role: "assistant",
			id: "msg:spoke",
			index: 1,
			timestamp: 1_000,
			model: "gpt-5.6-sol",
			content: [{ type: "text", text: "Done." }],
		};

		expect(fold([spoke], []).total).toBe(0);
	});
});

describe("preserving fold choices", () => {
	test("keeps an open choice when temporary groups merge", () => {
		const choices = { call_b: false, call_c: true };

		expect(foldOpenStateForCallIds(choices, ["call_b"])).toBe(false);
		expect(foldOpenStateForCallIds(choices, ["call_c"])).toBe(true);
		expect(foldOpenStateForCallIds(choices, ["call_a", "call_b", "call_c"])).toBe(true);
	});

	test("leaves an untouched group uncontrolled", () => {
		expect(foldOpenStateForCallIds({}, ["call_a"])).toBeUndefined();
	});
});

describe("step durations", () => {
	test("keeps a tenth while a call is short, then whole seconds", () => {
		expect(formatStepDuration(0)).toBe("0.0s");
		expect(formatStepDuration(340)).toBe("0.3s");
		expect(formatStepDuration(9_940)).toBe("9.9s");
		expect(formatStepDuration(41_000)).toBe("41s");
		expect(formatStepDuration(64_000)).toBe("1m 4s");
		expect(formatStepDuration(undefined)).toBeUndefined();
		expect(formatStepDuration(-1)).toBeUndefined();
	});
});

describe("naming a settled run", () => {
	/** A run whose every call came back, which is the only state a label is drawn in. */
	function settledRun(steps: readonly ChatMessage[]) {
		return fold(
			steps,
			steps.map((step, index) => result(step, (index + 1) * 1_000 + 100)),
		);
	}

	test("takes the winning kind's verb and that step's own object", () => {
		const oneFile = settledRun([
			call("read", 1_000, { path: "src/a.ts" }),
			call("write", 2_000, { path: "src/store.ts" }),
		]);
		expect(runLabel(oneFile)).toEqual({ kind: "wrote", verb: "Edited", object: "store.ts" });

		const several = settledRun([
			call("write", 1_000, { path: "src/session/store.ts" }),
			call("write", 2_000, { path: "src/session/index.ts" }),
			call("write", 3_000, { path: "src/session/keys.ts" }),
		]);
		expect(runLabel(several)).toEqual({ kind: "wrote", verb: "Edited", object: "3 files" });
	});

	test("a question first, then writes, then whatever the run did most", () => {
		const reads = settledRun([
			call("read", 1_000, { path: "packages/protocol/a.ts" }),
			call("read", 2_000, { path: "packages/protocol/b.ts" }),
		]);
		expect(runLabel(reads)).toEqual({ kind: "read", verb: "Read", object: "2 files" });

		// Reading with one status check in between is reading, not running a command.
		const mostlyReads = settledRun([
			call("read", 1_000, { path: "src/a.ts" }),
			call("read", 2_000, { path: "src/b.ts" }),
			call("bash", 3_000, { command: "git status" }),
		]);
		expect(runLabel(mostlyReads)).toEqual({ kind: "read", verb: "Read", object: "2 files" });

		// A tie keeps the old order: a command before reading.
		const ran = settledRun([
			call("read", 1_000, { path: "a.ts" }),
			call("bash", 2_000, { command: "cd /home/me/project && bun test" }),
		]);
		expect(runLabel(ran)).toEqual({ kind: "ran", verb: "Ran", object: "bun test" });

		const searched = settledRun([call("grep", 1_000, { pattern: "AnimatePresence" })]);
		expect(runLabel(searched)).toEqual({
			kind: "searched",
			verb: "Searched for",
			object: "AnimatePresence",
		});

		const helpers = settledRun([call("Agent", 1_000), call("Agent", 1_100)]);
		expect(runLabel(helpers)).toEqual({ kind: "other", verb: "Started", object: "2 helpers" });

		const browsed = settledRun([
			call("browser_run", 1_000),
			call("browser_screenshot", 1_100),
			call("read", 1_200, { path: "a.ts" }),
		]);
		expect(runLabel(browsed)).toEqual({ kind: "other", verb: "Used the browser" });

		// A question outranks the write that came before it.
		const asked = settledRun([
			call("write", 1_000, { path: "a.ts" }),
			call("ask_user", 2_000, {}, "the migration"),
		]);
		expect(runLabel(asked)).toEqual({ kind: "asked", verb: "Asked you", object: "the migration" });
	});

	test("a failure never wins the label, and an unnamed run has none", () => {
		const bash = call("bash", 1_000, { command: "bun test" });
		const failed = fold([bash], [result(bash, 2_000, true)]);
		expect(runLabel(failed)).toEqual({ kind: "ran", verb: "Ran", object: "bun test" });

		expect(runLabel(settledRun([call("hub", 1_000, {})]))).toBeUndefined();
	});

	test("a rejected edit does not name the run", () => {
		const edit = call("edit", 1_000, { path: "src/a.ts" });
		const read = call("read", 2_000, { path: "src/b.ts" });
		const run = fold([edit, read], [result(edit, 1_500, true), result(read, 2_500)]);
		expect(runLabel(run)).toEqual({ kind: "read", verb: "Read", object: "b.ts" });
	});

	test("a command with no arguments does not hide the commands before it", () => {
		const run = settledRun([
			call("bash", 1_000, { command: "bun test" }),
			call("bash", 2_000, {}),
			call("read", 3_000, { path: "a.ts" }),
		]);
		expect(runLabel(run)).toEqual({ kind: "ran", verb: "Ran", object: "bun test" });
	});
});

describe("a step's one-line target", () => {
	test("drops the leading cd from a command and shortens paths to file names", () => {
		const bash = call("bash", 1_000, {
			command: 'cd "/home/me/my project" &&\nbun run check\nmore',
		});
		const read = call("read", 2_000, { path: "packages/server/src/workspace.ts" });
		const grep = call("grep", 3_000, { pattern: "src/normalize" });
		const run = fold([bash, read, grep], []);

		expect(run.ledger.map(stepTarget)).toEqual(["bun run check", "workspace.ts", "src/normalize"]);
	});

	test("splits a path into file, folder and the lines read", () => {
		const read = call("read", 1_000, { path: "packages/ui/src/icons.tsx:44-74,98-106" });
		const edits = call("edit", 2_000, { path: "src/a.ts, src/b.ts" });
		const run = fold([read, edits], []);

		expect(run.ledger.map(stepLocation)).toEqual([
			{ file: "icons.tsx", directory: "packages/ui/src", lines: "44–74, 98–106" },
			{ file: "2 files" },
		]);
	});
});
