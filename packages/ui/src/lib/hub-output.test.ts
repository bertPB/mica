import { describe, expect, test } from "bun:test";
import {
	asHubJobs,
	asYieldFields,
	fieldsOf,
	formatDuration,
	isWaitingPoll,
	summarizeHubCall,
	summarizeHubJobs,
	unwrapTaskResult,
} from "./hub-output.ts";

/** A real `<task-result>` envelope, copied out of a session file. */
const envelope = [
	'<task-result id="ImmediateResponderEleven" agent="sonic" status="completed" duration="4.4s">',
	'<meta lines="3" size="20B" />',
	"<output>",
	"{",
	'  "result": "ok"',
	"}",
	"</output>",
	"</task-result>",
	"",
	"ImmediateResponderEleven is now idle — message it via `hub` to follow up; transcript at history://ImmediateResponderEleven",
].join("\n");

describe("the answer inside a task-result envelope", () => {
	test("only the output survives", () => {
		expect(unwrapTaskResult(envelope)).toBe('{\n  "result": "ok"\n}');
	});

	test("a truncated answer arrives as a preview instead", () => {
		const text = [
			'<task-result id="Big" agent="task" status="completed" duration="2m7s">',
			'<preview full-output="agent://Big">',
			"the first part",
			"</preview>",
			"</task-result>",
		].join("\n");
		expect(unwrapTaskResult(text)).toBe("the first part");
	});

	test("why a job stopped early is kept, and comes first as omp writes it", () => {
		const text = [
			'<task-result id="Halted" agent="task" status="failed" duration="9.0s">',
			"<abort-reason>ran out of context</abort-reason>",
			"<output>",
			"partial",
			"</output>",
			"</task-result>",
		].join("\n");
		expect(unwrapTaskResult(text)).toBe("abort-reason: ran out of context\n\npartial");
	});

	test("text that is not an envelope is untouched", () => {
		expect(unwrapTaskResult("just an answer")).toBe("just an answer");
	});

	test("an envelope with nothing recognised falls back to itself", () => {
		const text = '<task-result id="Odd" status="completed">\n<mystery>x</mystery>\n</task-result>';
		expect(unwrapTaskResult(text)).toBe(text);
	});
});

describe("narrowing a hub result", () => {
	test("a job snapshot is read", () => {
		const details = asHubJobs({
			op: "wait",
			jobs: [
				{
					id: "DirectoryFileCounter",
					type: "task",
					status: "completed",
					label: "DirectoryFileCounter",
					durationMs: 12_501,
					resolvedModel: "anthropic/claude-sonnet-5",
					resultText: envelope,
				},
			],
		});
		expect(details?.op).toBe("wait");
		expect(details?.jobs[0]?.id).toBe("DirectoryFileCounter");
		expect(details?.jobs[0]?.resolvedModel).toBe("anthropic/claude-sonnet-5");
		expect(details?.agents).toEqual([]);
	});

	test("helpers with no job row of their own are read too", () => {
		const details = asHubJobs({
			op: "jobs",
			jobs: [],
			agents: [{ id: "Woken", activity: "reading" }],
		});
		expect(details?.agents[0]?.activity).toBe("reading");
	});

	test("a wait that returned a peer message is not a job snapshot", () => {
		expect(asHubJobs({ op: "wait", waited: { from: "Peer", body: "hello" } })).toBeNull();
	});

	test("a process op is not a job snapshot", () => {
		expect(asHubJobs({ op: "logs", state: "running" })).toBeNull();
	});

	test("an empty snapshot falls back to the text report", () => {
		expect(asHubJobs({ op: "wait", jobs: [] })).toBeNull();
	});

	test("rows without an id are skipped rather than shown blank", () => {
		const details = asHubJobs({
			op: "jobs",
			jobs: [{ status: "running" }, { id: "Real", status: "running" }],
		});
		expect(details?.jobs.map((job) => job.id)).toEqual(["Real"]);
	});

	test("nothing at all is null", () => {
		expect(asHubJobs(undefined)).toBeNull();
		expect(asHubJobs("wait")).toBeNull();
	});
});

describe("a wait where nothing has happened yet", () => {
	const running = { id: "Slow", status: "running" };

	test("all still running counts as one", () => {
		expect(isWaitingPoll({ op: "wait", jobs: [running], agents: [], cancelled: [] })).toBe(true);
	});

	test("a finished job does not", () => {
		expect(
			isWaitingPoll({
				op: "wait",
				jobs: [running, { id: "Done", status: "completed" }],
				agents: [],
				cancelled: [],
			}),
		).toBe(false);
	});

	test("a cancellation does not, even with everything else running", () => {
		expect(
			isWaitingPoll({
				op: "cancel",
				jobs: [running],
				agents: [],
				cancelled: [{ id: "X", status: "cancelled" }],
			}),
		).toBe(false);
	});
});

describe("saying what happened in one line", () => {
	test("jobs are counted by status", () => {
		const line = summarizeHubJobs({
			op: "wait",
			jobs: [
				{ id: "a", status: "completed" },
				{ id: "b", status: "completed" },
				{ id: "c", status: "running" },
			],
			agents: [],
			cancelled: [],
		});
		expect(line).toBe("2 completed, 1 running");
	});

	test("other running helpers are counted separately", () => {
		const line = summarizeHubJobs({
			op: "jobs",
			jobs: [],
			agents: [{ id: "Woken" }],
			cancelled: [],
		});
		expect(line).toBe("1 other running");
	});
});

describe("saying what a hub call asked for", () => {
	test("one job is named", () => {
		expect(summarizeHubCall({ op: "wait", ids: ["Counter"] })).toBe("wait for Counter");
	});

	test("several are counted", () => {
		expect(summarizeHubCall({ op: "wait", ids: ["a", "b"] })).toBe("wait for 2 jobs");
	});

	test("a bare wait says so", () => {
		expect(summarizeHubCall({ op: "wait" })).toBe("wait for anything to happen");
	});

	test("a messaging op is left to the argument dump", () => {
		expect(summarizeHubCall({ op: "send", to: "Peer", message: "hi" })).toBeUndefined();
	});
});

describe("durations", () => {
	test("read in the same steps omp uses", () => {
		expect(formatDuration(400)).toBe("400ms");
		expect(formatDuration(12_501)).toBe("12.5s");
		expect(formatDuration(127_528)).toBe("2m 8s");
	});
});

describe("a helper that answered with a structure", () => {
	test("its fields are pulled out, with the newlines inside them intact", () => {
		expect(asYieldFields('{"summary": "one\\ntwo", "total": 147}')).toEqual([
			{ key: "summary", text: "one\ntwo" },
			{ key: "total", text: "147" },
		]);
	});

	test("nesting is kept as nesting, not dumped as JSON one level down", () => {
		// A `yield` call wraps its answer: { result: { data: { command, stdout } } }.
		expect(fieldsOf({ result: { data: { stdout: "hello" } } })).toEqual([
			{ key: "result", fields: [{ key: "data", fields: [{ key: "stdout", text: "hello" }] }] },
		]);
	});

	test("a list stays a list rather than being run together as text", () => {
		const fields = asYieldFields('{"files": ["a.ts", "b.ts"]}');
		expect(fields?.[0]?.key).toBe("files");
		expect(fields?.[0]?.code).toContain("a.ts");
		expect(fields?.[0]?.text).toBeUndefined();
	});

	test("empty fields are dropped rather than shown blank", () => {
		expect(asYieldFields('{"files": [], "note": "  ", "kept": "x"}')).toEqual([
			{ key: "kept", text: "x" },
		]);
	});

	test("a nested object with nothing in it is dropped too", () => {
		expect(fieldsOf({ empty: {}, kept: "x" })).toEqual([{ key: "kept", text: "x" }]);
	});

	test("prose is left exactly as it arrived", () => {
		expect(asYieldFields("Counted 147 files.")).toBeNull();
	});

	test("a list at the top level is not a set of fields", () => {
		expect(asYieldFields('["a", "b"]')).toBeNull();
		expect(fieldsOf(["a", "b"])).toBeNull();
	});

	test("something that only looks like JSON falls through", () => {
		expect(asYieldFields("{ not really json")).toBeNull();
	});

	test("an object with nothing worth showing falls through", () => {
		expect(asYieldFields("{}")).toBeNull();
		expect(fieldsOf(null)).toBeNull();
		expect(fieldsOf("text")).toBeNull();
	});
});
