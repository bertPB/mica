/**
 * Eliding old tool output, with no model call.
 *
 * Most of a long session's context is tool output the agent has already acted on: a
 * file read twenty turns ago, a test run it has since fixed. Summarising that costs a
 * model call and throws away the conversation around it. Eliding it keeps every
 * message and swaps only the bulky result for a note saying how to get it back.
 *
 * The set of elided calls only ever grows, and it is recorded in the session. Both
 * matter for the prompt cache: a result elided on one request and restored on the next
 * would rewrite the prefix every time, and a set rebuilt from scratch after a restart
 * could choose differently and do the same. Additions also wait for the cache to go
 * cold: an addition rewrites the prompt from the oldest result it touches, and on a
 * warm cache that costs more than the smaller context ever saves.
 */

import { cacheHealth } from "./cache-health.ts";
/** Newest tool output kept whole, in estimated tokens. */
export const PROTECT_RECENT_TOKENS = 40_000;
/** A batch is only worth rewriting the prefix for above this many tokens. */
export const MIN_SAVINGS_TOKENS = 20_000;
/** Smaller results cost less than the note that would replace them. */
export const MIN_RESULT_TOKENS = 50;
/** What an image is taken to cost, since it has no text to measure. */
const IMAGE_TOKENS = 1_200;

export const ELIDED_ENTRY_TYPE = "mica.elided";
export const RECALL_TOOL = "recall_output";
export const SEARCH_HISTORY_TOOL = "search_history";

export function cacheIsCold(branch: readonly unknown[], now: number): boolean {
	const health = cacheHealth(branch, now);
	if (health.retention === "none") return true;
	if (health.reason?.evidence === "observed" && health.lastRefreshAt === null) return true;
	return health.ttlMs !== null && health.lastRefreshAt !== null
		? now - health.lastRefreshAt > health.ttlMs
		: false;
}

/** Tools whose results are instructions, not output, and must stay whole. */
const PROTECTED_TOOLS = new Set(["skill", RECALL_TOOL, SEARCH_HISTORY_TOOL]);

type Part = { type?: unknown; text?: unknown };
type Message = {
	role?: unknown;
	content?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
	isError?: unknown;
};

export function contentTokens(content: unknown): number {
	if (typeof content === "string") return Math.ceil(content.length / 4);
	if (!Array.isArray(content)) return 0;
	let tokens = 0;
	for (const part of content as Part[]) {
		if (part?.type === "text" && typeof part.text === "string")
			tokens += Math.ceil(part.text.length / 4);
		else if (part?.type === "image") tokens += IMAGE_TOKENS;
	}
	return tokens;
}

function isToolResult(
	message: Message,
): message is Message & { toolCallId: string; toolName: string } {
	return (
		message?.role === "toolResult" &&
		typeof message.toolCallId === "string" &&
		typeof message.toolName === "string"
	);
}

/** Paths each `read` call asked for, by call id, from the assistant messages that made them. */
function readPaths(messages: readonly unknown[]): Map<string, string> {
	const paths = new Map<string, string>();
	for (const message of messages as Message[]) {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const part of message.content as {
			type?: unknown;
			id?: unknown;
			name?: unknown;
			arguments?: unknown;
		}[]) {
			if (part?.type !== "toolCall" || part.name !== "read" || typeof part.id !== "string")
				continue;
			const path = (part.arguments as { path?: unknown } | undefined)?.path;
			if (typeof path === "string") paths.set(part.id, path);
		}
	}
	return paths;
}

/**
 * Which results may be elided, and what each would save.
 *
 * Walked newest first: the newest `protectTokens` of tool output stay whole, because
 * that is what the agent is working from right now. A `read` of a file that was read
 * again later is eligible wherever it sits, because the later read is the truth.
 */
export function elisionCandidates(
	messages: readonly unknown[],
	options: { protectTokens?: number } = {},
): Map<string, number> {
	const protect = options.protectTokens ?? PROTECT_RECENT_TOKENS;
	const paths = readPaths(messages);
	const readLater = new Set<string>();
	const candidates = new Map<string, number>();
	let recent = 0;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as Message;
		if (!isToolResult(message)) continue;
		const tokens = contentTokens(message.content);
		const path = message.toolName === "read" ? paths.get(message.toolCallId) : undefined;
		const superseded = path !== undefined && readLater.has(path);
		if (path !== undefined) readLater.add(path);
		const withinWindow = recent < protect;
		recent += tokens;
		if (message.isError === true || PROTECTED_TOOLS.has(message.toolName)) continue;
		if (tokens < MIN_RESULT_TOKENS) continue;
		if (withinWindow && !superseded) continue;
		candidates.set(message.toolCallId, tokens);
	}
	return candidates;
}

/** The calls a session has already elided, from its own record. */
export function elidedIds(branch: readonly unknown[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of branch as { type?: unknown; customType?: unknown; data?: unknown }[]) {
		if (entry?.type !== "custom" || entry.customType !== ELIDED_ENTRY_TYPE) continue;
		const listed = (entry.data as { ids?: unknown } | undefined)?.ids;
		if (!Array.isArray(listed)) continue;
		for (const id of listed) if (typeof id === "string") ids.add(id);
	}
	return ids;
}

/**
 * The calls to add to the elided set this time, or none.
 *
 * Nothing is added below the minimum saving. Each addition rewrites the prompt from
 * the oldest elided result onward, so a trickle of small additions would cost more in
 * cache misses than it saves in context.
 */
export function nextElision(
	candidates: ReadonlyMap<string, number>,
	already: ReadonlySet<string>,
	minSavings = MIN_SAVINGS_TOKENS,
): { ids: string[]; tokens: number } {
	const ids: string[] = [];
	let tokens = 0;
	for (const [id, saved] of candidates) {
		if (already.has(id)) continue;
		ids.push(id);
		tokens += saved;
	}
	return tokens >= minSavings ? { ids, tokens } : { ids: [], tokens: 0 };
}

/** Replace each elided result's content with a note saying how to read it again. */
export function applyElision<T>(messages: readonly T[], elided: ReadonlySet<string>): T[] {
	if (elided.size === 0) return [...messages];
	return messages.map((message) => {
		const record = message as Message;
		if (!isToolResult(record) || !elided.has(record.toolCallId)) return message;
		const tokens = contentTokens(record.content);
		return {
			...record,
			content: [
				{
					type: "text",
					text: `[Output of ${record.toolName} elided to save context, about ${tokens.toLocaleString()} tokens. Call ${SEARCH_HISTORY_TOOL} with id "${record.toolCallId}" for the text or ${RECALL_TOOL} for images.]`,
				},
			],
		} as T;
	});
}

/** Most of a recalled result a single call returns, in characters. */
export const RECALL_MAX_CHARS = 60_000;

/**
 * One page of a recalled result.
 *
 * Paged rather than cut. A result elided to save context was, by definition, large,
 * and dropping its middle would make part of it unreachable for good. Each page says
 * where the next one starts, so the model can read on only as far as it needs.
 */
export function recalledPage(
	text: string,
	offset = 0,
	max = RECALL_MAX_CHARS,
	tool = RECALL_TOOL,
): string {
	const start = Math.min(Math.max(0, Math.floor(offset)), text.length);
	const end = Math.min(text.length, start + max);
	const page = text.slice(start, end);
	if (start === 0 && end === text.length) return page;
	const where = `[Characters ${start.toLocaleString()} to ${end.toLocaleString()} of ${text.length.toLocaleString()}.`;
	return end < text.length
		? `${where} Call ${tool} again with offset ${end} for the rest.]\n${page}`
		: `${where} This is the end.]\n${page}`;
}
