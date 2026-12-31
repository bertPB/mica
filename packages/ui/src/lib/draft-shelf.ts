/**
 * Where a half-written message waits while another conversation is open.
 *
 * The composer is one component that stays mounted as the selected conversation
 * changes, so its text used to follow the reader from one conversation into the
 * next. Now each conversation's draft is put here on the way out and collected on
 * the way back in. Memory only: a reload starts clean, as it always did.
 */
export type HeldDraft<Attachment> = {
	text: string;
	attachments: readonly Attachment[];
};

export class DraftShelf<Attachment> {
	readonly #held = new Map<string, HeldDraft<Attachment>>();

	/** Keep a conversation's draft. An empty one is not worth keeping and clears any held. */
	hold(id: string, draft: HeldDraft<Attachment>): void {
		if (draft.text.length === 0 && draft.attachments.length === 0) {
			this.#held.delete(id);
			return;
		}
		this.#held.set(id, draft);
	}

	/** Collect a conversation's draft, leaving nothing behind. */
	take(id: string): HeldDraft<Attachment> | undefined {
		const draft = this.#held.get(id);
		this.#held.delete(id);
		return draft;
	}

	get size(): number {
		return this.#held.size;
	}
}
