import { describe, expect, test } from "bun:test";
import type { AskQuestion } from "@mica/protocol";
import type { AskBroker } from "./broker.ts";
import { askToolFor, describeAnswers, executeAskTool, readQuestions } from "./tool.ts";

const good = {
	id: "storage",
	question: "Which storage backend?",
	options: [{ label: "SQLite" }, { label: "PostgreSQL", description: "Needs a server." }],
};

const reasonOf = (input: unknown): string => {
	const read = readQuestions(input);
	if (read.ok) throw new Error("expected the call to be refused");
	return read.reason;
};

describe("what the model is told", () => {
	test("exposes the brainstorming question guardrails", () => {
		const snippet = askToolFor({} as AskBroker, "s1").promptSnippet ?? "";
		expect(snippet).toContain("code and docs");
		expect(snippet).toContain("no more than 8");
		expect(snippet).toContain("clear requests");
	});
});

describe("reading what the model sent", () => {
	test("takes a well-formed call", () => {
		const read = readQuestions({ questions: [good] });
		expect(read.ok).toBe(true);
		if (read.ok) expect(read.questions[0]?.options).toHaveLength(2);
	});

	test("refuses a call with no questions", () => {
		expect(reasonOf({ questions: [] })).toContain("asked nothing");
		expect(reasonOf({})).toContain("asked nothing");
		expect(reasonOf(undefined)).toContain("asked nothing");
	});

	/* A question with one option is not a question. */
	test("refuses a question with fewer than two options", () => {
		expect(reasonOf({ questions: [{ ...good, options: [{ label: "only" }] }] })).toContain(
			"questions[0]",
		);
	});

	test("refuses more questions than one card can hold", () => {
		const many = Array.from({ length: 9 }, (_, index) => ({ ...good, id: `q${index}` }));
		expect(reasonOf({ questions: many })).toContain("at most");
	});

	/*
	 * Every question offers a way out into free text and a way to decline the list. An
	 * agent writing one of those itself would produce two rows that look the same.
	 */
	test("refuses an option using a label the client adds itself", () => {
		const reason = reasonOf({
			questions: [{ ...good, options: [{ label: "SQLite" }, { label: "Chat about this" }] }],
		});
		expect(reason).toContain("questions[0]");
		expect(reason).toContain("Other (type your own)");
	});

	test("refuses a recommendation that is not one of the options", () => {
		expect(reasonOf({ questions: [{ ...good, recommended: 5 }] })).toContain("recommended");
	});

	/* Answers are matched back by id, so two questions sharing one lose an answer. */
	test("refuses two questions with the same id", () => {
		expect(reasonOf({ questions: [good, { ...good, question: "Another?" }] })).toContain(
			"repeats the id",
		);
	});

	test("names the position of the question at fault", () => {
		const reason = reasonOf({ questions: [good, { ...good, id: "auth", options: [] }] });
		expect(reason).toContain("questions[1]");
	});
});

describe("writing the answers back", () => {
	const questions: AskQuestion[] = [
		{ id: "a", question: "Which storage backend?", options: [{ label: "SQLite" }] },
		{ id: "b", question: "Which auth method?", options: [{ label: "JWT" }] },
	];

	test("names each question and what was chosen for it", () => {
		const text = describeAnswers(questions, [
			{ questionId: "a", selectedOptions: ["SQLite"] },
			{ questionId: "b", selectedOptions: ["JWT"] },
		]);
		expect(text).toContain("Which storage backend?\n  SQLite");
		expect(text).toContain("Which auth method?\n  JWT");
	});

	test("joins the choices when more than one was picked", () => {
		const text = describeAnswers(questions.slice(0, 1), [
			{ questionId: "a", selectedOptions: ["SQLite", "PostgreSQL"] },
		]);
		expect(text).toContain("SQLite, PostgreSQL");
	});

	/* Quoted, so the agent can tell it from a label it wrote itself. */
	test("quotes what was typed instead of chosen", () => {
		const text = describeAnswers(questions.slice(0, 1), [
			{ questionId: "a", selectedOptions: [], customInput: "DuckDB" },
		]);
		expect(text).toContain('"DuckDB"');
	});

	test("adds the note once, at the end", () => {
		const text = describeAnswers(
			questions.slice(0, 1),
			[{ questionId: "a", selectedOptions: ["SQLite"] }],
			"but only until it grows",
		);
		expect(text.endsWith("They added: but only until it grows")).toBe(true);
	});

	test("says so rather than inventing a choice", () => {
		expect(describeAnswers(questions.slice(0, 1), [])).toContain("no answer");
	});
});

describe("what the model is told when nobody answers", () => {
	/* A stopped turn must not be reported as an answer or an invitation to carry on. */
	const brokerReturning = (resolution: unknown): AskBroker =>
		({ ask: async () => resolution }) as unknown as AskBroker;

	const call = { questions: [good] };
	const signal = new AbortController().signal;

	test("a stopped turn is a failed call that says stop", async () => {
		const result = await executeAskTool(
			brokerReturning({ outcome: "cancelled", cause: "stopped", reason: "the turn was stopped" }),
			"s1",
			call,
			signal,
		);
		if (typeof result === "string") throw new Error("expected a failed call");
		expect(result.isError).toBe(true);
		expect(result.output).toContain("stopped this turn");
		expect(result.output).not.toContain("Carry on");
	});

	test("a question already outstanding tells the model to wait, not to repeat", async () => {
		const result = await executeAskTool(
			brokerReturning({ outcome: "cancelled", cause: "busy", reason: "already waiting" }),
			"s1",
			call,
			signal,
		);
		if (typeof result === "string") throw new Error("expected a failed call");
		expect(result.isError).toBe(true);
		expect(result.output).toContain("Wait for it");
	});
});
