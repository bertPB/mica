import type { SessionEvent } from "@mica/protocol";
import type { SessionEventSink } from "./events.ts";

type PartDelta = Extract<SessionEvent, { type: "part.delta" }>;

/**
 * Measured in the page. At 50 it needs a third more CPU; at 120 it saves no more, and text
 * that was drawn every 84 ms appears every 118 ms.
 */
const BATCH_MS = 80;

/**
 * Joins the fragments of a streamed part, so that every reader downstream handles a few
 * messages a second instead of one per token.
 *
 * This sits before the server's journal and its copy of the message being written, which
 * therefore always agree: somebody joining halfway reads up to the last batch, and the
 * next one continues there.
 */
export class DeltaBatch {
	#waiting: PartDelta | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly sink: SessionEventSink) {}

	push(event: SessionEvent): void {
		if (event.type !== "part.delta") {
			this.flush();
			this.sink(event);
			return;
		}
		const waiting = this.#waiting;
		if (
			waiting?.messageId === event.messageId &&
			waiting.contentIndex === event.contentIndex &&
			waiting.channel === event.channel
		) {
			waiting.delta += event.delta;
			return;
		}
		this.#send();
		if (this.#timer) {
			this.#waiting = { ...event };
			return;
		}
		this.sink(event);
		this.#arm();
	}

	/** Send what is waiting. The next fragment then goes out at once. */
	flush(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#send();
	}

	#send(): void {
		const waiting = this.#waiting;
		this.#waiting = undefined;
		if (waiting) this.sink(waiting);
	}

	#arm(): void {
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (!this.#waiting) return;
			this.#send();
			this.#arm();
		}, BATCH_MS);
		this.#timer.unref();
	}
}
