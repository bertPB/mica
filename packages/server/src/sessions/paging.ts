import { type ChatMessage, type ModelChange, type ModelRef, startsTurn } from "@mica/protocol";

/**
 * A history page before the server attaches ClientHub's revision and sequence.
 *
 * Lower history layers only know about transcript contents. Keeping this separate
 * from the wire `MessagePage` makes it impossible for a disk or runner read to mint
 * a hub position.
 */
export type UnpositionedMessagePage = {
	messages: ChatMessage[];
	hasOlder: boolean;
	totalMessages: number;
	persistedModel?: ModelRef | null;
	modelChanges?: ModelChange[];
};

export const DEFAULT_PAGE_LIMIT = 100;
export const DEFAULT_COMPACTED_PAGE_LIMIT = 5;

/** Select complete user turns from an ordered transcript. */
export function pageByTurns(
	messages: readonly ChatMessage[],
	totalMessages: number,
	options: { before?: number; limit?: number },
	defaultLimit: number,
): UnpositionedMessagePage {
	const limit = options.limit ?? defaultLimit;
	const eligible =
		options.before === undefined
			? messages
			: messages.filter((message) => message.index < (options.before as number));
	const userMessages = eligible.filter(startsTurn);
	const first =
		userMessages.length > limit
			? userMessages[userMessages.length - limit]
			: userMessages.length > 0
				? eligible[0]
				: eligible[Math.max(0, eligible.length - limit)];
	const selected = first ? eligible.filter((message) => message.index >= first.index) : [];
	return {
		messages: selected,
		hasOlder: first !== undefined && messages.some((message) => message.index < first.index),
		totalMessages,
	};
}
