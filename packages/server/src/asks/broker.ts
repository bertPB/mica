/**
 * AskBroker — holds a turn open while the agent waits for an answer.
 *
 * The `ask_user` host tool calls `ask`, which does not settle until a person answers,
 * declines the list, or the turn is stopped. The tool runs in this process, so there is
 * no extension handler behind it and therefore no 30 second cap. A question can wait for
 * as long as it takes.
 *
 * Two rules shape everything here:
 *
 *  1. **No clock.** A question answered by a machine after 30 seconds is worse than one
 *     still waiting. Only an abort or a lost child ends a question nobody answered.
 *  2. **One question at a time per session.** Two live questions have no surface, so a
 *     second call is refused rather than queued behind one that may never be answered.
 *
 * The first answer wins. A second device showing the same card learns it lost through
 * `ask.settled`, which every watcher receives.
 */
import type { AskAnswer, AskOutcome, AskQuestion, PendingAsk, SessionEvent } from "@mica/protocol";

/**
 * Why a question stopped waiting without an answer.
 * Named rather than described, because each case means something different to the model
 * and the tool has to tell them apart.
 */
export type AskCancelCause =
	/** The person pressed Stop. Nothing else about the turn should continue. */
	| "stopped"
	/** The call carried no question. The model can fix that and call again. */
	| "empty"
	/** A question from this session is already outstanding. */
	| "busy";

/** What the tool gets back once a question stops waiting. */
export type AskResolution =
	| { outcome: "answered"; answers: AskAnswer[]; note?: string }
	| { outcome: "chat" }
	| { outcome: "cancelled"; cause: AskCancelCause; reason: string };

/** What a client sends back. */
export type AskReply = { answers: AskAnswer[]; note?: string; chat?: boolean };

type Pending = {
	askId: string;
	sessionId: string;
	questions: AskQuestion[];
	askedAt: number;
	settle: (resolution: AskResolution) => void;
	release: () => void;
};
/*
 * No watcher gate. The request raises its notice immediately, and `pendingFor` replays it
 * to later subscribers. Only an answer, stopped turn, or lost child ends the wait.
 */
export type AskBrokerOptions = {
	onSessionEvent: (sessionId: string, event: SessionEvent) => void;
	clock?: () => number;
};

export class AskBroker {
	#pending = new Map<string, Pending>();
	#options: AskBrokerOptions;
	#clock: () => number;
	#counter = 0;

	constructor(options: AskBrokerOptions) {
		this.#options = options;
		this.#clock = options.clock ?? Date.now;
	}

	/** Whether this session is already waiting on an answer. */
	isAsking(sessionId: string): boolean {
		return this.#find(sessionId) !== undefined;
	}

	/**
	 * Questions still waiting for this session, for a socket that has just subscribed.
	 *
	 * A browser tab reconnects constantly. Without this, a reconnect leaves the session
	 * held open by a question with no card on screen and no way to answer it.
	 */
	pendingFor(sessionId: string): PendingAsk[] {
		const pending = this.#find(sessionId);
		if (!pending) return [];
		return [{ askId: pending.askId, questions: pending.questions, askedAt: pending.askedAt }];
	}

	/**
	 * Ask, and wait.
	 *
	 * The promise settles once, whichever way it goes. `signal` is the turn's own, so
	 * pressing Stop frees the question rather than leaving the child holding it.
	 */
	async ask(input: {
		sessionId: string;
		questions: AskQuestion[];
		signal: AbortSignal;
	}): Promise<AskResolution> {
		if (input.questions.length === 0) {
			return { outcome: "cancelled", cause: "empty", reason: "the call asked nothing" };
		}
		if (this.isAsking(input.sessionId)) {
			return {
				outcome: "cancelled",
				cause: "busy",
				reason: "this session is already waiting on a question",
			};
		}
		if (input.signal.aborted)
			return { outcome: "cancelled", cause: "stopped", reason: "the turn was stopped" };

		this.#counter += 1;
		const askedAt = this.#clock();
		const askId = `ask_${askedAt.toString(36)}_${this.#counter}`;
		const { promise, resolve } = Promise.withResolvers<AskResolution>();

		const onAbort = (): void => {
			this.#settle(askId, {
				outcome: "cancelled",
				cause: "stopped",
				reason: "the turn was stopped",
			});
		};
		input.signal.addEventListener("abort", onAbort, { once: true });

		this.#pending.set(askId, {
			askId,
			sessionId: input.sessionId,
			questions: input.questions,
			askedAt,
			settle: resolve,
			release: () => input.signal.removeEventListener("abort", onAbort),
		});

		this.#options.onSessionEvent(input.sessionId, {
			type: "ask.requested",
			ask: { askId, questions: input.questions, askedAt },
		});

		return promise;
	}

	/**
	 * Record an answer from a client.
	 *
	 * Returns false for an id that is unknown, already settled, or from another session,
	 * so the caller reports `invalid_state` rather than pretending it worked. That is
	 * also what a second device sees when it loses the race.
	 *
	 * Every answered question must belong to the batch, and every question in the batch
	 * must be answered. A batch is one payload, so a partial reply is a bug in the
	 * client rather than something to accept and hand the agent half a decision.
	 */
	answer(sessionId: string, askId: string, reply: AskReply): boolean {
		const pending = this.#pending.get(askId);
		if (!pending || pending.sessionId !== sessionId) return false;

		if (reply.chat === true) {
			this.#settle(askId, { outcome: "chat" });
			return true;
		}

		const wanted = new Set(pending.questions.map((question) => question.id));
		const given = new Set(reply.answers.map((answer) => answer.questionId));
		if (given.size !== reply.answers.length) return false;
		if (wanted.size !== given.size) return false;
		for (const id of wanted) if (!given.has(id)) return false;

		const note = reply.note?.trim();
		this.#settle(askId, {
			outcome: "answered",
			answers: reply.answers,
			...(note !== undefined && note.length > 0 ? { note } : {}),
		});
		return true;
	}

	/**
	 * End every question this session is waiting on.
	 *
	 * Called when the child goes away. Anything it was waiting on must be answered
	 * rather than left to hold a promise nobody will ever settle.
	 *
	 * Counted as stopped: the agent that asked no longer exists, so nothing it was
	 * doing should carry on either.
	 */
	cancelAllFor(sessionId: string, reason: string): void {
		for (const pending of [...this.#pending.values()]) {
			if (pending.sessionId === sessionId) {
				this.#settle(pending.askId, { outcome: "cancelled", cause: "stopped", reason });
			}
		}
	}

	#find(sessionId: string): Pending | undefined {
		for (const pending of this.#pending.values()) {
			if (pending.sessionId === sessionId) return pending;
		}
		return undefined;
	}

	#settle(askId: string, resolution: AskResolution): void {
		const pending = this.#pending.get(askId);
		if (!pending) return;
		this.#pending.delete(askId);
		pending.release();
		pending.settle(resolution);

		const outcome: AskOutcome = resolution.outcome;
		this.#options.onSessionEvent(pending.sessionId, {
			type: "ask.settled",
			settlement: {
				askId,
				outcome,
				...(resolution.outcome === "cancelled" ? { reason: resolution.reason } : {}),
			},
		});
	}
}
