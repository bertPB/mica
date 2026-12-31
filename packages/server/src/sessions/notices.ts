/**
 * Turning session events into notices a person may want to be told about.
 *
 * A session event reaches only the sockets subscribed to that session, and a client
 * subscribes to the one session it has open. So a session nobody is reading can finish
 * a turn, die, or stop and wait for an answer, and no client ever hears about it. This
 * module watches every session event on its way out and announces a global notice for
 * the few that matter. Global events reach every client.
 *
 * It decides only what happened, never what to do about it. The server cannot know
 * which window has focus or which chat is on screen, so a client is free to throw a
 * notice away. That rule lives in the client.
 *
 * Kept out of the runner, the supervisor, the approval broker and the plan coordinator,
 * because every event those four produce already passes through one boundary in
 * `server.ts`. Watching that one place beats adding a call to each of them.
 */
import type { GlobalEvent, SessionEvent, SessionNotice } from "@mica/protocol";

export type SessionNoticesOptions = {
	announce: (event: GlobalEvent) => void | Promise<void>;
	/**
	 * Run a check after the current tick. Only `#observe` uses it, and only to wait for
	 * the error that explains a turn that has just ended. Injectable so a test can run
	 * the check itself instead of waiting on the real microtask queue.
	 */
	defer?: (run: () => void) => void;
};

/** One turn's worth of memory, per session. */
type Turn = {
	/** Something already went wrong in this turn, so it did not finish. */
	failed: boolean;
	/**
	 * The turn ended and we have not yet said how.
	 *
	 * Set for one microtask only. See `#observe` for why the answer waits.
	 */
	endPending: boolean;
};

export class SessionNotices {
	#options: SessionNoticesOptions;
	#turns = new Map<string, Turn>();

	constructor(options: SessionNoticesOptions) {
		this.#options = options;
	}

	/**
	 * Read one session event and announce a notice when it is worth one.
	 *
	 * Called after the event itself has gone out, so a client that is watching the
	 * session always has the real event before the notice about it.
	 *
	 * This boundary receives parent session events only. Helper work is represented in the
	 * parent transcript, not as a second session turn.
	 */
	observe(sessionId: string, event: SessionEvent): void {
		switch (event.type) {
			case "agent.start": {
				this.#turns.set(sessionId, { failed: false, endPending: false });
				return;
			}

			case "session.error": {
				const turn = this.#turnFor(sessionId);
				turn.failed = true;
				// The turn already ended and was waiting to hear why. This is why.
				turn.endPending = false;
				this.#announce(sessionId, "turn.failed", event.error.message);
				return;
			}

			case "agent.end": {
				const turn = this.#turnFor(sessionId);
				if (turn.failed) return;
				/*
				 * Wait one tick before calling this a clean finish.
				 *
				 * A child that dies ends the turn and then says why, in that order and in
				 * the same tick: `agent.end`, `turn.end`, `session.error`. Answering on
				 * `agent.end` would announce a finished turn and then a failed one for the
				 * same turn. Worse, somebody who wants failures only would be told that a
				 * dead turn finished.
				 *
				 * So the answer waits for the rest of the tick. `session.error` clears the
				 * flag below if it arrives, and nothing is announced.
				 */
				turn.endPending = true;
				this.#defer(() => {
					const current = this.#turns.get(sessionId);
					if (current?.endPending !== true) return;
					current.endPending = false;
					this.#announce(sessionId, "turn.finished");
				});
				return;
			}

			case "ask.requested": {
				const first = event.ask.questions[0];
				const more = event.ask.questions.length - 1;
				this.#announce(
					sessionId,
					"question.asked",
					more > 0 ? `${first?.question ?? ""} (and ${more} more)` : first?.question,
				);
				return;
			}

			case "approval.requested": {
				this.#announce(sessionId, "decision.waiting", event.toolName);
				return;
			}

			case "plan.approval.requested": {
				this.#announce(sessionId, "decision.waiting", event.approval.title);
				return;
			}

			default:
				return;
		}
	}

	/** Drop what we remember about a session that has gone. */
	forget(sessionId: string): void {
		this.#turns.delete(sessionId);
	}

	#turnFor(sessionId: string): Turn {
		const existing = this.#turns.get(sessionId);
		if (existing) return existing;
		const turn: Turn = { failed: false, endPending: false };
		this.#turns.set(sessionId, turn);
		return turn;
	}

	#defer(run: () => void): void {
		const defer = this.#options.defer ?? queueMicrotask;
		defer(run);
	}

	#announce(sessionId: string, kind: SessionNotice["kind"], detail?: string): void {
		const trimmed = detail?.trim();
		void this.#options.announce({
			type: "session.notice",
			sessionId,
			kind,
			...(trimmed !== undefined && trimmed.length > 0 ? { detail: trimmed } : {}),
		});
	}
}
