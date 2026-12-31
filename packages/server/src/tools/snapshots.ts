/** Held bytes across every session. Roughly a few hundred source files. */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** Seen paths hold no text, so far more are tracked than texts held. */
const MAX_SEEN = 5_000;

export type Snapshot = {
	sessionId: string;
	path: string;
	text: string;
};

const costOf = (entry: Snapshot): number => entry.text.length;

export class SnapshotStore {
	readonly #entries = new Map<string, Snapshot>();
	readonly #maxBytes: number;
	readonly #seen = new Set<string>();
	#bytes = 0;

	constructor(options: { maxBytes?: number } = {}) {
		this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	}

	static #key(sessionId: string, path: string): string {
		return `${sessionId}\u0000${path}`;
	}

	remember(sessionId: string, path: string, text: string): void {
		this.noteSeen(sessionId, path);
		const key = SnapshotStore.#key(sessionId, path);
		const existing = this.#entries.get(key);
		if (existing) this.#bytes -= costOf(existing);

		const entry = { sessionId, path, text };
		// Re-inserting moves it to the end, which is what makes the map an LRU.
		this.#entries.delete(key);
		this.#entries.set(key, entry);
		this.#bytes += costOf(entry);
		this.#evict();
	}

	/** The snapshot for a file, if one is still held. */
	get(sessionId: string, path: string): Snapshot | undefined {
		const key = SnapshotStore.#key(sessionId, path);
		const held = this.#entries.get(key);
		if (held === undefined) return undefined;
		// Reading counts as use, so a file being worked on is not the one dropped.
		this.#entries.delete(key);
		this.#entries.set(key, held);
		return held;
	}

	/** Record that the session was shown this file, which is what lets it edit the file. */
	noteSeen(sessionId: string, path: string): void {
		const key = SnapshotStore.#key(sessionId, path);
		this.#seen.delete(key);
		this.#seen.add(key);
		if (this.#seen.size > MAX_SEEN) {
			const oldest = this.#seen.values().next();
			if (oldest.done !== true) this.#seen.delete(oldest.value);
		}
	}

	hasSeen(sessionId: string, path: string): boolean {
		return this.#seen.has(SnapshotStore.#key(sessionId, path));
	}

	/** Drop everything a session was shown, once that session is gone. */
	forget(sessionId: string): void {
		for (const [key, entry] of this.#entries) {
			if (entry.sessionId !== sessionId) continue;
			this.#bytes -= costOf(entry);
			this.#entries.delete(key);
		}
		const prefix = SnapshotStore.#key(sessionId, "");
		for (const key of this.#seen) if (key.startsWith(prefix)) this.#seen.delete(key);
	}

	/** Held bytes, for tests and for anybody wondering what this costs. */
	get size(): number {
		return this.#bytes;
	}

	#evict(): void {
		while (this.#bytes > this.#maxBytes) {
			const oldest = this.#entries.keys().next();
			if (oldest.done === true) return;
			const entry = this.#entries.get(oldest.value);
			if (entry === undefined) return;
			this.#bytes -= costOf(entry);
			this.#entries.delete(oldest.value);
		}
	}
}
