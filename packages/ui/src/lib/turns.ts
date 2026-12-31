/**
 * The shape of a transcript: which parts of a turn are words, and which are work.
 *
 * omp writes one assistant message per step, so a turn of forty tool calls arrives as
 * forty messages. Some of them carry a sentence or a reasoning block as well as the
 * call. Drawn message by message, the answer at the end was the smallest thing on the
 * page.
 *
 * So the split here is by part, not by message: what the agent said is drawn, and every
 * call it made joins the run under the sentence that explains it. A sentence ends a run
 * and starts the next one, which is the rhythm the agent already writes in.
 *
 * Pure, and computed over the messages the view will actually render, so the grouping
 * cannot disagree with what is on screen.
 */
import {
	type ChatMessage,
	type MessageId,
	type ModelChange,
	startsTurn,
	type ToolCallPart,
	type UserMessage,
} from "@mica/protocol";
import { readNotice } from "./notices.ts";
import type { ToolActivity } from "./timeline.ts";

/** One call a run folds, with the message that issued it. */
export type RunCall = { message: ChatMessage; part: ToolCallPart };

/**
 * One thing to draw. A `run` is every call made since the last thing the agent said,
 * which the view draws as a single row.
 */
export type TranscriptBlock =
	| {
			kind: "message";
			message: ChatMessage;
			/** This message also made calls, and the run below it draws them. */
			foldsCalls: boolean;
	  }
	| {
			kind: "run";
			/** The assistant message, so the block keeps one key while calls stream. */
			id: string;
			calls: RunCall[];
	  };

/** The calls a message made, in the order it made them. */
function callsIn(message: ChatMessage): ToolCallPart[] {
	return message.content.filter((part): part is ToolCallPart => part.type === "toolCall");
}

/**
 * Whether this message has something of its own to read, so it needs a transcript block.
 *
 * An empty text part is not something to read: omp sends one on a message that only
 * makes a call. Reasoning counts only while it is drawn, so a hidden reasoning block
 * does not leave an empty box above the run.
 */
export function drawsMessage(
	message: ChatMessage,
	tools: Record<string, ToolActivity>,
	hideReasoning: boolean,
): boolean {
	switch (message.role) {
		case "user":
			return message.content.length > 0;
		// A result the call's own card already shows is not drawn a second time.
		case "toolResult":
			return tools[message.toolCallId]?.output === undefined;
		case "custom":
			return readNotice(message) !== null;
		case "assistant":
			// A step can end on a provider error with only a call or hidden reasoning in it, and
			// the error text is drawn by the message block alone.
			if (message.errorMessage || message.stopReason === "aborted") return true;
			return message.content.some(
				(part) =>
					(part.type === "text" && part.text.trim() !== "") ||
					(part.type === "thinking" && !hideReasoning && part.redacted !== true) ||
					part.type === "image",
			);
	}
}

/**
 * Split the transcript into blocks. A message with nothing to draw gets none, so it neither
 * breaks a run nor leaves an empty row.
 *
 * `hideReasoning` is the reader's setting. A message whose only words are a reasoning
 * block draws nothing when that setting is on, so its calls join the run instead of
 * sitting under an empty box.
 */
export function transcriptBlocks(
	messages: readonly ChatMessage[],
	tools: Record<string, ToolActivity>,
	hideReasoning = false,
	revealedMessageId?: MessageId,
): TranscriptBlock[] {
	const blocks: TranscriptBlock[] = [];
	/** The run still taking calls, or nothing when the last thing drawn was words. */
	let open: Extract<TranscriptBlock, { kind: "run" }> | undefined;

	for (const message of messages) {
		const calls = message.role === "assistant" ? callsIn(message) : [];
		if (drawsMessage(message, tools, hideReasoning && message.id !== revealedMessageId)) {
			open = undefined;
			blocks.push({ kind: "message", message, foldsCalls: calls.length > 0 });
		}
		if (calls.length === 0) continue;
		if (!open) {
			// The assistant message ID stays stable while the tool-call ID fills in.
			open = { kind: "run", id: message.id, calls: [] };
			blocks.push(open);
		}
		for (const part of calls) open.calls.push({ message, part });
	}
	return blocks;
}

/** One thing the reader draws, in the order it happened. */
export type TranscriptItem =
	| { kind: "block"; block: TranscriptBlock }
	| { kind: "change"; change: ModelChange };

/**
 * Put each model change at the point in the conversation where it happened.
 *
 * Both lists are already in time order, so this is one walk down the two of them. It
 * exists as a function rather than a counter kept while rendering, because that counter
 * had to be mutated inside the render loop and read afterwards by a sibling, which made
 * the output depend on the order two pieces of markup happened to be evaluated in.
 *
 * A change with no block after it still draws. It is the switch that is in force now,
 * which is the one most worth seeing.
 *
 * A change during a run ends that run, so no call is drawn above a switch it came after.
 */
export function interleaveModelChanges(
	blocks: readonly TranscriptBlock[],
	changes: readonly ModelChange[],
): TranscriptItem[] {
	const items: TranscriptItem[] = [];
	const firstUser = blocks.find(
		(block) => block.kind === "message" && block.message.role === "user",
	);
	const start = firstUser?.kind === "message" ? firstUser.message.timestamp : Infinity;
	let pending = 0;
	const drawChangesUntil = (timestamp: number): void => {
		for (; pending < changes.length; pending += 1) {
			const change = changes[pending];
			if (!change || change.timestamp > timestamp) return;
			if (change.timestamp >= start) items.push({ kind: "change", change });
		}
	};
	for (const block of blocks) {
		if (block.kind === "message") {
			drawChangesUntil(block.message.timestamp);
			items.push({ kind: "block", block });
			continue;
		}
		let calls: RunCall[] = [];
		for (const call of block.calls) {
			const drawn = items.length;
			const { id, timestamp } = call.message;
			drawChangesUntil(timestamp);
			if (calls.length === 0 || items.length > drawn) {
				calls = [];
				items.push({ kind: "block", block: { kind: "run", id, calls } });
			}
			calls.push(call);
		}
	}
	drawChangesUntil(Number.POSITIVE_INFINITY);
	return items;
}

export function transcriptItemKey(item: TranscriptItem): string {
	if (item.kind === "change") return `change:${item.change.id}`;
	return item.block.kind === "message"
		? `message:${item.block.message.id}`
		: `run:${item.block.id}`;
}

function itemTimestamp(item: TranscriptItem): number {
	if (item.kind === "change") return item.change.timestamp;
	if (item.block.kind === "message") return item.block.message.timestamp;
	return item.block.calls.at(-1)?.message.timestamp ?? 0;
}

/** What the user asked for and everything that happened until they asked for something else. */
export type Turn = {
	/** Named after its last item, so it survives older history landing in front of it. */
	key: string;
	/** When that item happened. Message ids are counted again after a compaction, times are not. */
	end: number;
	/** Absent when the conversation opens with something the user did not send. */
	prompt?: UserMessage;
	items: readonly TranscriptItem[];
};

export function groupTurns(items: readonly TranscriptItem[]): Turn[] {
	const turns: (Turn & { items: TranscriptItem[] })[] = [];
	for (const item of items) {
		const message =
			item.kind === "block" && item.block.kind === "message" ? item.block.message : undefined;
		const prompt = message?.role === "user" && startsTurn(message) ? message : undefined;
		const open = turns.at(-1);
		const key = transcriptItemKey(item);
		const end = itemTimestamp(item);
		if (open && !prompt) {
			open.items.push(item);
			open.key = key;
			open.end = end;
		} else turns.push({ key, end, items: [item], ...(prompt ? { prompt } : {}) });
	}
	return turns;
}

/** Every message a turn draws from, in order. One that spoke and made calls comes twice. */
export function turnMessages(turn: Turn): ChatMessage[] {
	return turn.items.flatMap((item) => {
		if (item.kind === "change") return [];
		return item.block.kind === "message"
			? [item.block.message]
			: item.block.calls.map((call) => call.message);
	});
}

/** The clock from the prompt to the last word the agent wrote. */
export function turnElapsed(turn: Turn): number | undefined {
	const messages = turnMessages(turn);
	const first = messages[0]?.timestamp ?? 0;
	const last = messages.findLast((message) => message.role === "assistant");
	if (last?.role !== "assistant" || first === 0) return undefined;
	const elapsed = last.timestamp + (last.durationMs ?? 0) - first;
	return elapsed > 0 ? elapsed : undefined;
}
