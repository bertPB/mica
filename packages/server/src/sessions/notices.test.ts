import { describe, expect, test } from "bun:test";
import type { GlobalEvent, SessionEvent } from "@mica/protocol";
import { SessionNotices } from "./notices.ts";

/**
 * A watcher whose deferred checks are run by hand.
 *
 * The real one waits a microtask before it calls a turn finished, so a test that awaited
 * the real queue would pass or fail on timing. Here `flush` is the tick.
 */
function watcher() {
	const announced: GlobalEvent[] = [];
	const deferred: (() => void)[] = [];
	const notices = new SessionNotices({
		announce: (event) => {
			announced.push(event);
		},
		defer: (run) => deferred.push(run),
	});
	const flush = (): void => {
		const pending = [...deferred];
		deferred.length = 0;
		for (const run of pending) run();
	};
	const observe = (event: SessionEvent, sessionId = "s1"): void => {
		notices.observe(sessionId, event);
	};
	return { notices, announced, flush, observe };
}

const error = (message: string): SessionEvent => ({
	type: "session.error",
	error: { code: "internal", message, retryable: false },
});

describe("a turn that ends", () => {
	test("is announced as finished", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "agent.start" });
		observe({ type: "agent.end" });
		flush();
		expect(announced).toEqual([{ type: "session.notice", sessionId: "s1", kind: "turn.finished" }]);
	});

	test("says nothing until the tick is over", () => {
		const { announced, observe } = watcher();
		observe({ type: "agent.start" });
		observe({ type: "agent.end" });
		expect(announced).toEqual([]);
	});

	test("is announced even for a session whose start was never seen", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "agent.end" });
		flush();
		expect(announced.map((event) => event.type)).toEqual(["session.notice"]);
	});
});

describe("a turn that goes wrong", () => {
	test("is announced as failed, and never also as finished", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "agent.start" });
		observe(error("the provider refused"));
		observe({ type: "agent.end" });
		flush();
		expect(announced).toEqual([
			{
				type: "session.notice",
				sessionId: "s1",
				kind: "turn.failed",
				detail: "the provider refused",
			},
		]);
	});

	/*
	 * A child that dies ends the turn before it says why, in that order and in the same
	 * tick. Answering on `agent.end` would call a dead turn finished.
	 */
	test("is announced as failed when the reason arrives after the end", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "agent.start" });
		observe({ type: "agent.end" });
		observe({ type: "turn.end" });
		observe(error("the agent stopped: it exited"));
		flush();
		expect(announced).toEqual([
			{
				type: "session.notice",
				sessionId: "s1",
				kind: "turn.failed",
				detail: "the agent stopped: it exited",
			},
		]);
	});

	test("does not hold a later turn against the session", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "agent.start" });
		observe(error("the provider refused"));
		observe({ type: "agent.end" });
		flush();
		observe({ type: "agent.start" });
		observe({ type: "agent.end" });
		flush();
		expect(announced.map((event) => event.type === "session.notice" && event.kind)).toEqual([
			"turn.failed",
			"turn.finished",
		]);
	});
});

describe("something waiting on a person", () => {
	test("names the tool an approval is about", () => {
		const { announced, observe } = watcher();
		observe({
			type: "approval.requested",
			approvalId: "a1",
			toolName: "bash",
			expiresAt: 1,
		});
		expect(announced).toEqual([
			{ type: "session.notice", sessionId: "s1", kind: "decision.waiting", detail: "bash" },
		]);
	});

	test("names the plan a plan approval is about", () => {
		const { announced, observe } = watcher();
		observe({
			type: "plan.approval.requested",
			approval: { approvalId: "p1", title: "Rewrite the parser", planContent: "..." },
		});
		expect(announced).toEqual([
			{
				type: "session.notice",
				sessionId: "s1",
				kind: "decision.waiting",
				detail: "Rewrite the parser",
			},
		]);
	});

	test("quotes the question the agent asked", () => {
		const { announced, observe } = watcher();
		observe({
			type: "ask.requested",
			ask: {
				askId: "k1",
				askedAt: 1,
				questions: [
					{ id: "a", question: "Which storage backend?", options: [{ label: "SQLite" }] },
				],
			},
		});
		expect(announced).toEqual([
			{
				type: "session.notice",
				sessionId: "s1",
				kind: "question.asked",
				detail: "Which storage backend?",
			},
		]);
	});

	/* One line has room for one question, so the rest are counted rather than listed. */
	test("counts the rest when the agent asked several at once", () => {
		const { announced, observe } = watcher();
		observe({
			type: "ask.requested",
			ask: {
				askId: "k1",
				askedAt: 1,
				questions: [
					{ id: "a", question: "Which storage?", options: [{ label: "SQLite" }] },
					{ id: "b", question: "Which auth?", options: [{ label: "JWT" }] },
					{ id: "c", question: "Which host?", options: [{ label: "Fly" }] },
				],
			},
		});
		expect(announced[0]).toMatchObject({
			kind: "question.asked",
			detail: "Which storage? (and 2 more)",
		});
	});

	test("leaves the detail out when there is nothing to say", () => {
		const { announced, observe } = watcher();
		observe({
			type: "plan.approval.requested",
			approval: { approvalId: "p1", title: "   ", planContent: "..." },
		});
		expect(announced).toEqual([
			{ type: "session.notice", sessionId: "s1", kind: "decision.waiting" },
		]);
	});
});

describe("events that are not worth a notice", () => {
	test("ordinary traffic says nothing", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "turn.start" });
		observe({
			type: "part.delta",
			messageId: "m1",
			contentIndex: 0,
			channel: "text",
			delta: "hello",
		});
		observe({ type: "approval.resolved", approvalId: "a1", allowed: true });
		flush();
		expect(announced).toEqual([]);
	});
});

describe("two sessions at once", () => {
	test("each is answered on its own", () => {
		const { announced, flush, observe } = watcher();
		observe({ type: "agent.start" }, "s1");
		observe({ type: "agent.start" }, "s2");
		observe(error("s2 broke"), "s2");
		observe({ type: "agent.end" }, "s1");
		observe({ type: "agent.end" }, "s2");
		flush();
		expect(announced).toEqual([
			{ type: "session.notice", sessionId: "s2", kind: "turn.failed", detail: "s2 broke" },
			{ type: "session.notice", sessionId: "s1", kind: "turn.finished" },
		]);
	});

	test("a session that is forgotten starts clean", () => {
		const { notices, announced, flush, observe } = watcher();
		observe({ type: "agent.start" });
		observe(error("it broke"));
		notices.forget("s1");
		announced.length = 0;
		observe({ type: "agent.end" });
		flush();
		expect(announced).toEqual([{ type: "session.notice", sessionId: "s1", kind: "turn.finished" }]);
	});
});
