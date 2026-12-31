import { describe, expect, test } from "bun:test";
import type { AskQuestion, SessionEvent } from "@mica/protocol";
import { AskBroker } from "./broker.ts";

const question = (id: string, multi = false): AskQuestion => ({
	id,
	question: `What about ${id}?`,
	options: [{ label: "first" }, { label: "second" }],
	...(multi ? { multi: true } : {}),
});

function setup() {
	const events: Array<{ sessionId: string; event: SessionEvent }> = [];
	let now = 1_000;
	const broker = new AskBroker({
		onSessionEvent: (sessionId, event) => events.push({ sessionId, event }),
		clock: () => now++,
	});
	const askIdOf = (): string => {
		const requested = events.find((entry) => entry.event.type === "ask.requested");
		if (requested?.event.type !== "ask.requested") throw new Error("nothing was asked");
		return requested.event.ask.askId;
	};
	return { broker, events, askIdOf };
}

describe("asking", () => {
	test("puts the question on screen and waits", async () => {
		const { broker, events, askIdOf } = setup();
		const controller = new AbortController();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: controller.signal,
		});

		expect(events.map((entry) => entry.event.type)).toEqual(["ask.requested"]);
		expect(broker.isAsking("s1")).toBe(true);

		broker.answer("s1", askIdOf(), {
			answers: [{ questionId: "a", selectedOptions: ["first"] }],
		});
		await expect(pending).resolves.toMatchObject({ outcome: "answered" });
	});

	test("refuses a second question while one is still waiting", async () => {
		const { broker } = setup();
		const controller = new AbortController();
		void broker.ask({ sessionId: "s1", questions: [question("a")], signal: controller.signal });
		await expect(
			broker.ask({ sessionId: "s1", questions: [question("b")], signal: controller.signal }),
		).resolves.toMatchObject({ outcome: "cancelled" });
	});

	test("refuses a call that asks nothing", async () => {
		const { broker } = setup();
		await expect(
			broker.ask({ sessionId: "s1", questions: [], signal: new AbortController().signal }),
		).resolves.toMatchObject({ outcome: "cancelled" });
	});

	test("two sessions can each be waiting on their own question", async () => {
		const { broker } = setup();
		const signal = new AbortController().signal;
		void broker.ask({ sessionId: "s1", questions: [question("a")], signal });
		void broker.ask({ sessionId: "s2", questions: [question("a")], signal });
		expect(broker.isAsking("s1")).toBe(true);
		expect(broker.isAsking("s2")).toBe(true);
	});
});

describe("answering", () => {
	test("carries every answer and the note back to the tool", async () => {
		const { broker, askIdOf } = setup();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a"), question("b")],
			signal: new AbortController().signal,
		});
		broker.answer("s1", askIdOf(), {
			answers: [
				{ questionId: "a", selectedOptions: ["first"] },
				{ questionId: "b", selectedOptions: [], customInput: "something else" },
			],
			note: "  but only for now  ",
		});
		await expect(pending).resolves.toEqual({
			outcome: "answered",
			answers: [
				{ questionId: "a", selectedOptions: ["first"] },
				{ questionId: "b", selectedOptions: [], customInput: "something else" },
			],
			note: "but only for now",
		});
	});

	/*
	 * A batch is one payload. A partial reply is a bug in the client, not something to
	 * accept and hand the agent half a decision.
	 */
	test("refuses a reply that leaves a question unanswered", async () => {
		const { broker, askIdOf } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a"), question("b")],
			signal: new AbortController().signal,
		});
		expect(
			broker.answer("s1", askIdOf(), {
				answers: [{ questionId: "a", selectedOptions: ["first"] }],
			}),
		).toBe(false);
		expect(broker.isAsking("s1")).toBe(true);
	});

	test("refuses a reply naming a question that was never asked", async () => {
		const { broker, askIdOf } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		expect(
			broker.answer("s1", askIdOf(), {
				answers: [{ questionId: "elsewhere", selectedOptions: ["first"] }],
			}),
		).toBe(false);
	});

	test("refuses a reply that answers one question twice", async () => {
		const { broker, askIdOf } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a"), question("b")],
			signal: new AbortController().signal,
		});
		expect(
			broker.answer("s1", askIdOf(), {
				answers: [
					{ questionId: "a", selectedOptions: ["first"] },
					{ questionId: "a", selectedOptions: ["second"] },
				],
			}),
		).toBe(false);
	});

	test("refuses a reply from another session", async () => {
		const { broker, askIdOf } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		expect(
			broker.answer("s2", askIdOf(), {
				answers: [{ questionId: "a", selectedOptions: ["first"] }],
			}),
		).toBe(false);
	});

	/* The precedent tool approvals set: whoever answers first wins. */
	test("the second device loses the race", async () => {
		const { broker, askIdOf } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		const askId = askIdOf();
		const reply = { answers: [{ questionId: "a", selectedOptions: ["first"] }] };
		expect(broker.answer("s1", askId, reply)).toBe(true);
		expect(broker.answer("s1", askId, reply)).toBe(false);
	});

	test("tells every watcher the question settled", async () => {
		const { broker, events, askIdOf } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		broker.answer("s1", askIdOf(), {
			answers: [{ questionId: "a", selectedOptions: ["first"] }],
		});
		const settled = events.at(-1)?.event;
		expect(settled).toMatchObject({ type: "ask.settled", settlement: { outcome: "answered" } });
	});
});

describe("declining the list", () => {
	test("is its own outcome, not a cancel", async () => {
		const { broker, askIdOf } = setup();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		expect(broker.answer("s1", askIdOf(), { answers: [], chat: true })).toBe(true);
		await expect(pending).resolves.toEqual({ outcome: "chat" });
	});
});

describe("nobody answering", () => {
	test("stopping the turn frees the question", async () => {
		const { broker } = setup();
		const controller = new AbortController();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: controller.signal,
		});
		controller.abort();
		await expect(pending).resolves.toMatchObject({ outcome: "cancelled", cause: "stopped" });
		expect(broker.isAsking("s1")).toBe(false);
	});

	test("a lost child frees every question it was holding", async () => {
		const { broker } = setup();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		broker.cancelAllFor("s1", "the agent process went away");
		await expect(pending).resolves.toEqual({
			outcome: "cancelled",
			cause: "stopped",
			reason: "the agent process went away",
		});
	});
});

describe("a client that reconnects", () => {
	test("is given the question that is still waiting", async () => {
		const { broker } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		const replayed = broker.pendingFor("s1");
		expect(replayed).toHaveLength(1);
		expect(replayed[0]?.questions.map((entry) => entry.id)).toEqual(["a"]);
		expect(typeof replayed[0]?.askedAt).toBe("number");
	});

	test("is given nothing for a session with no question waiting", () => {
		const { broker } = setup();
		expect(broker.pendingFor("s1")).toEqual([]);
	});

	/* The wait is counted from the server, so it survives a new socket. */
	test("sees the same asked-at time it would have seen before", async () => {
		const { broker } = setup();
		void broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		expect(broker.pendingFor("s1")[0]?.askedAt).toBe(broker.pendingFor("s1")[0]?.askedAt);
	});
});

describe("a client that subscribes after an ask", () => {
	test("gets the immediately announced question and can answer it later", async () => {
		const { broker, events, askIdOf } = setup();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: new AbortController().signal,
		});
		expect(events.map((event) => event.event.type)).toEqual(["ask.requested"]);
		expect(broker.pendingFor("s1")[0]?.questions.map((entry) => entry.id)).toEqual(["a"]);
		broker.answer("s1", askIdOf(), {
			answers: [{ questionId: "a", selectedOptions: ["first"] }],
		});
		await expect(pending).resolves.toMatchObject({ outcome: "answered" });
	});

	test("stopping the turn ends the wait", async () => {
		const { broker } = setup();
		const controller = new AbortController();
		const pending = broker.ask({
			sessionId: "s1",
			questions: [question("a")],
			signal: controller.signal,
		});
		controller.abort();
		await expect(pending).resolves.toMatchObject({ outcome: "cancelled", cause: "stopped" });
	});
});
