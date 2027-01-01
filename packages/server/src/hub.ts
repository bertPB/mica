/**
 * Client hub — who is listening to what.
 *
 * Session events go only to clients subscribed to that session; global events go
 * to everyone. A send failing for one client must never interrupt delivery to the
 * others, so every send is isolated.
 */
import { randomUUID } from "node:crypto";
import type { GlobalEvent, ServerFrame, SessionEvent } from "@mica/protocol";

export type ClientSocket = {
	send: (data: string, compress?: boolean) => void;
	/** Bytes Bun has queued for this socket. Absent in tests, treated as zero. */
	bufferedAmount?: () => number;
};

type Subscription = {
	synced: boolean;
	generation: number;
	/** Delivered to, but not a watcher. See `SubscribeSchema`. */
	passive: boolean;
};

type Client = {
	socket: ClientSocket;
	subscriptions: Map<string, Subscription>;
};

type SessionFrame = Extract<ServerFrame, { kind: "session-event" }>;
type TranscriptJournal = {
	revision: string;
	sequence: number;
	frames: SessionFrame[];
	/** When this journal last recorded a frame or was subscribed to. */
	touchedAt: number;
};

export type SubscriptionCursor = {
	revision?: string;
	afterSequence?: number;
};

export type SubscriptionPosition = {
	revision: string;
	sequence: number;
	resetRequired: boolean;
	replayFromSequence: number;
};

/**
 * How many delivered frames a session keeps for replay.
 *
 * A resubscribing socket is caught up from here; beyond it the server answers
 * `resetRequired` and the client rebuilds from history instead. Recoverable either way,
 * so this is a question of cost, not correctness — and the costs are lopsided. A replay
 * is a handful of frames; a reset is a full transcript re-read, and those reach tens of
 * megabytes.
 *
 * 512 was small enough that a paragraph of streamed prose overflowed it while a turn
 * emitted one `part.delta` per token, so a few seconds of looking away was a reset. The
 * host now joins them to about twelve a second, so this holds some minutes of streaming.
 *
 * A frame count rather than a byte budget, which is the cruder of the two: deltas are
 * tiny and a `message.end` carries a whole message, so the memory this bounds varies by
 * more than an order of magnitude per entry. Worth revisiting if a session's journal
 * ever shows up as a real cost; a count is honest about being a heuristic.
 */
export const JOURNAL_LIMIT = 4_096;
/**
 * How long a journal nobody watches is kept after its last frame.
 *
 * Journals were kept for the life of the process: every session ever subscribed to,
 * or merely paged, held up to `JOURNAL_LIMIT` frames of whole messages until it was
 * deleted. A long-running container's memory grew with the sessions it had touched,
 * not the ones it was showing. One that has been quiet and unwatched this long is
 * dropped; a client that comes back to it gets a fresh revision and reads the page
 * again, which is one history read rather than a replay.
 */
export const JOURNAL_IDLE_MS = 15 * 60_000;
/**
 * Bytes a socket may have queued before a frame that can be lost is dropped.
 *
 * A screencast frame is a JPEG in base64 pushed every 80 ms. To a phone on a slow
 * link they arrive faster than they leave, the socket's buffer fills, and a frame
 * that carries a message — one that cannot be lost — ends up queued behind
 * pictures the viewer has already missed. Past this much backlog a picture is
 * dropped and the next one, a moment later, takes its place. Session and global
 * events are never dropped here; the socket's own limit closes it if they cannot
 * be delivered either, and the client replays from its cursor.
 */
export const LOSSY_HIGH_WATER_BYTES = 1024 * 1024;

export class ClientHub {
	#clients = new Map<ClientSocket, Client>();
	#journals = new Map<string, TranscriptJournal>();
	#nextSubscriptionGeneration = 0;
	#now: () => number;
	/** Frames dropped for backlog since the hub was made; for diagnostics. */
	droppedLossyFrames = 0;

	constructor(options: { now?: () => number } = {}) {
		this.#now = options.now ?? Date.now;
	}

	get clientCount(): number {
		return this.#clients.size;
	}

	add(socket: ClientSocket): void {
		if (!this.#clients.has(socket)) {
			this.#clients.set(socket, { socket, subscriptions: new Map() });
		}
	}

	remove(socket: ClientSocket): void {
		this.#clients.delete(socket);
	}

	/**
	 * Acquire a synchronized subscription in one transaction.
	 *
	 * The record remains unsynced while the cursor replay and session-sync frame are
	 * delivered. That makes a re-entrant broadcast unable to overtake either one.
	 */
	acquireSubscription(
		socket: ClientSocket,
		sessionId: string,
		cursor?: SubscriptionCursor,
		options: { passive?: boolean } = {},
	): SubscriptionPosition {
		const journal = this.#journal(sessionId);
		journal.touchedAt = this.#now();
		const replay = this.#retainedReplay(journal, cursor);
		const position = {
			revision: journal.revision,
			sequence: journal.sequence,
			replayFromSequence: replay.resetRequired
				? journal.sequence + 1
				: (cursor?.afterSequence ?? journal.sequence) + 1,
		};
		const client = this.#clients.get(socket);
		if (!client) return { ...position, resetRequired: false };

		const subscription: Subscription = {
			synced: false,
			generation: ++this.#nextSubscriptionGeneration,
			passive: options.passive === true,
		};
		client.subscriptions.set(sessionId, subscription);

		this.#deliver(socket, {
			kind: "session-sync",
			sessionId,
			revision: position.revision,
			sequence: position.sequence,
			replayFromSequence: position.replayFromSequence,
			resetRequired: replay.resetRequired,
		});
		if (!replay.resetRequired) {
			for (const frame of replay.frames) this.#deliver(socket, frame);
		}
		subscription.synced = true;
		return { ...position, resetRequired: replay.resetRequired };
	}

	unsubscribe(socket: ClientSocket, sessionId: string): void {
		this.#clients.get(socket)?.subscriptions.delete(sessionId);
	}

	/**
	 * Move current planning watchers to a new execution session.
	 *
	 * The new identity is unsynced until its reset session-sync frame is on the
	 * socket. Only then is the planning identity removed.
	 */
	transferSubscriptions(planningSessionId: string, executionSessionId: string): void {
		if (planningSessionId === executionSessionId) return;
		const journal = this.#journal(executionSessionId);
		for (const client of this.#clients.values()) {
			const planning = client.subscriptions.get(planningSessionId);
			if (!planning) continue;

			const execution: Subscription = {
				synced: false,
				generation: ++this.#nextSubscriptionGeneration,
				passive: planning.passive,
			};
			client.subscriptions.set(executionSessionId, execution);
			this.#deliver(client.socket, {
				kind: "session-sync",
				sessionId: executionSessionId,
				revision: journal.revision,
				sequence: journal.sequence,
				replayFromSequence: journal.sequence + 1,
				resetRequired: true,
			});
			execution.synced = true;
			client.subscriptions.delete(planningSessionId);
		}
	}

	/** How many synchronized clients are watching a session. Passive followers are not. */
	subscriberCount(sessionId: string): number {
		let count = 0;
		for (const client of this.#clients.values()) {
			const subscription = client.subscriptions.get(sessionId);
			if (subscription?.synced === true && !subscription.passive) count += 1;
		}
		return count;
	}

	#hasSubscriptions(sessionId: string): boolean {
		for (const client of this.#clients.values()) {
			if (client.subscriptions.has(sessionId)) return true;
		}
		return false;
	}

	subscriptionsOf(socket: ClientSocket): string[] {
		return [...(this.#clients.get(socket)?.subscriptions.keys() ?? [])];
	}

	/**
	 * Whether this client is watching this session and has completed synchronization.
	 *
	 * Used to authorize session-scoped commands and to prevent snapshots reaching an
	 * unsubscribed or still-unsynced socket.
	 */
	isSubscribed(socket: ClientSocket, sessionId: string): boolean {
		return this.isSynchronized(socket, sessionId);
	}
	/** Identity of the current synchronized subscription. */
	subscriptionGeneration(socket: ClientSocket, sessionId: string): number | null {
		const subscription = this.#clients.get(socket)?.subscriptions.get(sessionId);
		return subscription?.synced === true ? subscription.generation : null;
	}

	isSynchronized(socket: ClientSocket, sessionId: string): boolean {
		return this.subscriptionGeneration(socket, sessionId) !== null;
	}

	sendTo(socket: ClientSocket, frame: ServerFrame): void {
		if (frame.kind === "session-event" && !this.isSynchronized(socket, frame.sessionId)) return;
		this.#deliver(socket, frame);
	}

	sendSnapshotTo(
		socket: ClientSocket,
		sessionId: string,
		event: SessionEvent,
		position = this.position(sessionId),
	): void {
		if (!this.isSynchronized(socket, sessionId)) return;
		this.#deliver(socket, {
			kind: "session-event",
			sessionId,
			revision: position.revision,
			sequence: position.sequence,
			snapshot: true,
			event,
		});
	}

	broadcastSessionEvent(sessionId: string, event: SessionEvent): void {
		const frame = this.#record(sessionId, event);
		for (const client of this.#clients.values()) {
			if (client.subscriptions.get(sessionId)?.synced === true) this.#deliver(client.socket, frame);
		}
	}

	position(sessionId: string): { revision: string; sequence: number } {
		const journal = this.#journal(sessionId);
		return { revision: journal.revision, sequence: journal.sequence };
	}

	/**
	 * Forget a session entirely: its journal, its retained frames, its subscriptions.
	 *
	 * For a session that is gone rather than one whose transcript was rewritten — that
	 * is `resetSession`, which keeps the entry under a fresh revision. Nothing called
	 * this before, so a journal minted for a session was kept for the life of the
	 * process along with up to `JOURNAL_LIMIT` of its event frames, deleted sessions
	 * included. `position()` mints one as a side effect of a read, so merely paging a
	 * detached session's history was enough to allocate one.
	 */
	dropSession(sessionId: string): void {
		this.#journals.delete(sessionId);
		for (const client of this.#clients.values()) client.subscriptions.delete(sessionId);
	}

	resetSession(sessionId: string): string {
		const journal = { revision: randomUUID(), sequence: 0, frames: [], touchedAt: this.#now() };
		this.#journals.set(sessionId, journal);
		return journal.revision;
	}

	/**
	 * Drop the journals nobody has watched or written to for `idleMs`.
	 *
	 * Called on a timer by the server. Returns how many went, for the log.
	 */
	sweepIdleJournals(idleMs = JOURNAL_IDLE_MS): number {
		const cutoff = this.#now() - idleMs;
		let dropped = 0;
		for (const [sessionId, journal] of this.#journals) {
			if (journal.touchedAt > cutoff) continue;
			// A follower's cursor lives in this journal; dropping it would force a re-read.
			if (this.#hasSubscriptions(sessionId)) continue;
			this.#journals.delete(sessionId);
			dropped += 1;
		}
		return dropped;
	}

	get journalCount(): number {
		return this.#journals.size;
	}

	#retainedReplay(
		journal: TranscriptJournal,
		cursor?: SubscriptionCursor,
	): { resetRequired: boolean; frames: SessionFrame[] } {
		if (cursor?.revision === undefined || cursor.afterSequence === undefined) {
			return { resetRequired: false, frames: [] };
		}
		const afterSequence = cursor.afterSequence;
		const firstSequence = journal.frames[0]?.sequence ?? journal.sequence + 1;
		if (
			cursor.revision !== journal.revision ||
			afterSequence < firstSequence - 1 ||
			afterSequence > journal.sequence
		) {
			return { resetRequired: true, frames: [] };
		}
		return {
			resetRequired: false,
			frames: journal.frames.filter((frame) => frame.sequence > afterSequence),
		};
	}

	#journal(sessionId: string): TranscriptJournal {
		let journal = this.#journals.get(sessionId);
		if (!journal) {
			journal = { revision: randomUUID(), sequence: 0, frames: [], touchedAt: this.#now() };
			this.#journals.set(sessionId, journal);
		}
		return journal;
	}

	#record(sessionId: string, event: SessionEvent): SessionFrame {
		const journal = this.#journal(sessionId);
		const frame: SessionFrame = {
			kind: "session-event",
			sessionId,
			revision: journal.revision,
			sequence: ++journal.sequence,
			event,
		};
		journal.frames.push(frame);
		journal.touchedAt = this.#now();
		if (journal.frames.length > JOURNAL_LIMIT) journal.frames.shift();
		return frame;
	}

	broadcastGlobalEvent(event: GlobalEvent): void {
		const frame: ServerFrame = { kind: "global-event", event };
		for (const client of this.#clients.values()) {
			this.#deliver(client.socket, frame);
		}
	}

	/**
	 * One bad socket (closing, backpressured, already gone) must not stop the
	 * broadcast loop, so failures are swallowed per client rather than thrown.
	 */
	#deliver(socket: ClientSocket, frame: ServerFrame): void {
		if (isLossy(frame) && (socket.bufferedAmount?.() ?? 0) > LOSSY_HIGH_WATER_BYTES) {
			this.droppedLossyFrames += 1;
			return;
		}
		try {
			const data = JSON.stringify(frame);
			socket.send(data, !isLossy(frame) && worthCompressing(data));
		} catch {
			// Socket is unusable; it will be reaped on close.
		}
	}
}

/** A frame the viewer can afford to miss, because the next one replaces it. */
function isLossy(frame: ServerFrame): boolean {
	return frame.kind === "browser-event" && frame.event.type === "browser.frame";
}

/*
 * Below this a frame is mostly headers and the deflate round trip costs more than
 * it saves. Screencast frames are never compressed: base64 JPEG shrinks by a
 * quarter at about 2 ms a frame, every 80 ms, on the one thread serving everyone.
 */
const COMPRESS_MIN_CHARS = 1_024;

export function worthCompressing(data: string): boolean {
	return data.length >= COMPRESS_MIN_CHARS;
}
