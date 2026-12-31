import { describe, expect, test } from "bun:test";
import type { PendingAsk } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import {
	AskCard,
	answersAsMessage,
	chosenLabel,
	draftIsAnswered,
	draftToAnswer,
} from "./AskCard.tsx";

const ask = (questions: PendingAsk["questions"]): PendingAsk => ({
	askId: "ask_1",
	askedAt: 1_000,
	questions,
});

const storage: PendingAsk["questions"][number] = {
	id: "storage",
	question: "Which storage backend for the run index?",
	options: [
		{ label: "SQLite", description: "One file in the worktree.", preview: "runs.db" },
		{ label: "Postgres" },
	],
	recommended: 0,
};

const render = (props: Parameters<typeof AskCard>[0]): string =>
	renderToStaticMarkup(<AskCard {...props} />);

const base = {
	onAnswer: () => undefined,
	onChat: () => undefined,
};

describe("whether a draft counts as an answer", () => {
	test("a chosen option is enough", () => {
		expect(draftIsAnswered({ selected: ["SQLite"], typed: "", otherChosen: false })).toBe(true);
	});

	test("so is a chosen typed answer", () => {
		expect(draftIsAnswered({ selected: [], typed: "DuckDB", otherChosen: true })).toBe(true);
	});

	/* An empty field is not an answer, so Answer stays disabled. */
	test("a chosen but empty typed answer is not", () => {
		expect(draftIsAnswered({ selected: [], typed: "   ", otherChosen: true })).toBe(false);
	});

	test("nothing at all is not", () => {
		expect(draftIsAnswered({ selected: [], typed: "", otherChosen: false })).toBe(false);
	});

	/* Text typed and then set aside by picking a row stays on screen but must not travel. */
	test("an unchosen typed answer is not carried", () => {
		const answer = draftToAnswer(storage, {
			selected: ["SQLite"],
			typed: "DuckDB",
			otherChosen: false,
		});
		expect(answer).toEqual({ questionId: "storage", selectedOptions: ["SQLite"] });
	});

	test("carries what was typed when it is chosen", () => {
		expect(draftToAnswer(storage, { selected: [], typed: " DuckDB ", otherChosen: true })).toEqual({
			questionId: "storage",
			selectedOptions: [],
			customInput: "DuckDB",
		});
	});

	test("carries ticked options and a typed answer together", () => {
		expect(draftToAnswer(storage, { selected: ["Lint"], typed: "e2e", otherChosen: true })).toEqual(
			{ questionId: "storage", selectedOptions: ["Lint"], customInput: "e2e" },
		);
	});
});

describe("what the row of an answered question says", () => {
	test("names the chosen option", () => {
		expect(chosenLabel({ selected: ["SQLite"], typed: "", otherChosen: false })).toBe("SQLite");
	});

	test("joins them when a question took more than one", () => {
		expect(chosenLabel({ selected: ["JWT", "mTLS"], typed: "", otherChosen: false })).toBe(
			"JWT, mTLS",
		);
	});

	test("includes a chosen typed answer, and only a chosen one", () => {
		expect(chosenLabel({ selected: ["Lint"], typed: "e2e", otherChosen: true })).toBe("Lint, e2e");
		expect(chosenLabel({ selected: ["Lint"], typed: "e2e", otherChosen: false })).toBe("Lint");
	});
});

describe("the card", () => {
	test("an expired question offers to recover answers as a message", () => {
		const html = render({ ...base, ask: ask([storage]), expired: true });
		expect(html).toContain("This question ended before your answer arrived.");
		expect(html).toContain("Send as a message");
		expect(html).not.toContain("Chat about this");
		expect(
			answersAsMessage(
				[storage, { ...storage, id: "auth", question: "Which auth?" }],
				[
					draftToAnswer(storage, { selected: ["SQLite"], typed: "", otherChosen: false }),
					{ questionId: "auth", selectedOptions: [], customInput: "mTLS" },
				],
			),
		).toBe("Which storage backend for the run index?: SQLite\nWhich auth?: mTLS");
	});

	test("arrives open, under a header that folds it", () => {
		const html = render({ ...base, ask: ask([storage]) });
		expect(html).toContain('data-collapsed="false"');
		expect(html).toMatch(/<button[^>]*class="ask-card__head"[^>]*aria-expanded="true"/);
	});

	test("draws every option, and always offers a way to type one", () => {
		const html = render({ ...base, ask: ask([storage]) });
		expect(html).toContain("SQLite");
		expect(html).toContain("Postgres");
		expect(html).toContain('placeholder="Or answer in your own words"');
	});

	test("marks the option the agent would pick, without picking it", () => {
		const html = render({ ...base, ask: ask([storage]) });
		expect(html).toContain("Recommended");
		expect(html).not.toContain('data-selected="true"');
	});

	/* Four previews at once make one question 500px tall. */
	test("keeps a preview hidden until its option is chosen", () => {
		expect(render({ ...base, ask: ask([storage]) })).not.toContain("runs.db");
	});

	test("counts the steps only when there is more than one question", () => {
		const one = render({ ...base, ask: ask([storage]) });
		expect(one).not.toContain("ask-card__step");
		const two = render({
			...base,
			ask: ask([storage, { ...storage, id: "auth", question: "Which auth?" }]),
		});
		expect(two).toContain('<span class="ask-card__step">1 of 2</span>');
	});

	test("says Answer on the last question and Next before it", () => {
		expect(render({ ...base, ask: ask([storage]) })).toContain(">Answer<");
		const two = render({
			...base,
			ask: ask([storage, { ...storage, id: "auth", question: "Which auth?" }]),
		});
		expect(two).toContain("Next");
	});

	/* Nothing is picked yet, so there is nothing to send. */
	test("cannot be sent until something is chosen", () => {
		expect(render({ ...base, ask: ask([storage]) })).toContain("disabled");
	});

	test("offers to talk it through instead of answering", () => {
		expect(render({ ...base, ask: ask([storage]) })).toContain("Chat about this");
	});

	test("offers a note, one per batch", () => {
		const html = render({ ...base, ask: ask([storage]) });
		expect(html.split("Add a note")).toHaveLength(2);
	});

	/*
	 * A click already on its way when the card is replayed must not answer for you, so
	 * the options start inert.
	 */
	test("starts with its options inert", () => {
		expect(render({ ...base, ask: ask([storage]) })).toContain('data-inert="true"');
	});
});
