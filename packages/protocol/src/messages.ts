/**
 * Messages, normalized for the wire.
 *
 * Identity note: omp's history API returns `AgentMessage[]` with no ids at all —
 * a message is identified only by its position in the ordered array. So mica
 * assigns ids from that position, and the server is the only thing allowed to
 * mint them. `index` is carried explicitly so clients can reconcile a streamed
 * message against a later history page without parsing the id string.
 */

import { z } from "zod";
import { AgentRunSchema } from "./agent-runs.ts";
import { ContentPartSchema } from "./content.ts";
import { ChangedLinesSchema } from "./diff.ts";
import { ModelChangeSchema, ModelRefSchema } from "./sessions.ts";
/** Server-assigned live message id. Stable for a given session leaf. */
export const LiveMessageIdSchema = z.string().regex(/^msg:\d+$/);
/** Display-only id for history omitted from omp's active transcript. */
export const CompactedMessageIdSchema = z.string().regex(/^compacted:\d+$/);
export const MessageIdSchema = z.union([LiveMessageIdSchema, CompactedMessageIdSchema]);
export type MessageId = z.infer<typeof MessageIdSchema>;
export type LiveMessageId = z.infer<typeof LiveMessageIdSchema>;

export function messageId(index: number): LiveMessageId {
	if (!Number.isSafeInteger(index) || index < 0) {
		throw new RangeError(`message index must be a non-negative integer, got ${index}`);
	}
	return `msg:${index}`;
}

export function compactedMessageId(index: number): MessageId {
	if (!Number.isSafeInteger(index) || index < 0) {
		throw new RangeError(`message index must be a non-negative integer, got ${index}`);
	}
	return `compacted:${index}`;
}

export function messageIndex(id: MessageId): number {
	const separator = id.indexOf(":");
	const parsed = Number.parseInt(id.slice(separator + 1), 10);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new RangeError(`malformed message id: ${id}`);
	}
	return parsed;
}

const MessageBaseSchema = z.object({
	id: MessageIdSchema,
	index: z.int().nonnegative(),
	/** Unix ms, as reported by omp. */
	timestamp: z.number(),
	content: z.array(ContentPartSchema),
});

export const UserMessageSchema = MessageBaseSchema.extend({
	role: z.literal("user"),
	/** Injected by the harness rather than typed by a person. */
	synthetic: z.boolean().optional(),
	/** Injected mid-turn as a steer. omp never renders these; clients may. */
	steering: z.boolean().optional(),
});

/**
 * Whether a message opens a turn. A steer and a prompt the harness wrote both belong to
 * the turn that was already running.
 */
export function startsTurn(message: {
	role: string;
	synthetic?: boolean | undefined;
	steering?: boolean | undefined;
}): boolean {
	return message.role === "user" && message.synthetic !== true && message.steering !== true;
}

/**
 * Per-message token usage, normalized.
 *
 * omp has two different token shapes: `Usage` on an assistant message uses
 * `totalTokens` / `reasoningTokens`, while `SessionStats.tokens` uses
 * `total` / `reasoning`. Clients get one shape — the mapper renames `Usage`'s
 * fields to match the stats naming.
 *
 * `reasoning` is optional because providers that do not report reasoning tokens
 * leave it undefined rather than guessing, and a fabricated 0 would be a lie.
 * When present it is a SUBSET of `output`, not an addition to it, so never sum
 * the two.
 */
export const TokenUsageSchema = z.object({
	input: z.number(),
	output: z.number(),
	cacheRead: z.number(),
	cacheWrite: z.number(),
	total: z.number(),
	reasoning: z.number().optional(),
	/** Copilot-style premium request counter, when the provider reports one. */
	premiumRequests: z.number().optional(),
});

export const AssistantMessageSchema = MessageBaseSchema.extend({
	role: z.literal("assistant"),
	provider: z.string().optional(),
	model: z.string().optional(),
	usage: TokenUsageSchema.optional(),
	stopReason: z.string().optional(),
	/**
	 * Present when the turn failed. `errorStatus` is the provider's HTTP status.
	 * omp also exposes a bit-packed `errorId`, which is deliberately not
	 * forwarded — clients have no business decoding it.
	 */
	errorMessage: z.string().optional(),
	errorStatus: z.number().optional(),
	durationMs: z.number().optional(),
	/** Time to first token, ms. */
	ttftMs: z.number().optional(),
});

export const ToolResultMessageSchema = MessageBaseSchema.extend({
	role: z.literal("toolResult"),
	toolCallId: z.string(),
	toolName: z.string(),
	isError: z.boolean(),
	/** Tool declared its own output not worth retaining. Never set with isError. */
	useless: z.boolean().optional(),
	deferred: z.boolean().optional(),
	/** What an edit changed, sent when the diff that says so is deferred. */
	changed: ChangedLinesSchema.optional(),
	/**
	 * Tool-specific structured payload, passed through verbatim.
	 *
	 * omp describes this as "details to be displayed in a UI", and its shape is
	 * defined by whichever tool ran — `edit` and `write` put a ready-made unified
	 * diff here (plus `path`, `oldText`, `newText`, `diagnostics`), which is what
	 * makes real diff rendering possible without recomputing anything.
	 *
	 * Deliberately `unknown`: enumerating every tool's payload in the wire contract
	 * would couple it to omp's entire tool catalogue. Renderers narrow it per tool
	 * and must tolerate absent or unexpected shapes.
	 */
	details: z.unknown().optional(),
});

/**
 * An extension's own entry in the conversation.
 *
 * Base Pi lets an extension write two kinds of entry into a session: a plain
 * `custom` record, which is state the extension reloads later, and a
 * `custom_message`, which also goes to the model. Both arrive here with the
 * extension's `customType` intact, because only the extension that wrote one
 * knows what it means.
 *
 * `display` is base Pi's own answer to "should a person see this": the
 * subagents extension sets it on the notice that a helper finished, and leaves
 * it off for bookkeeping. A client that does not recognise a `customType`
 * shows nothing.
 *
 * Content is normalised to parts at the host boundary. Base Pi allows a bare
 * string there, and leaving both shapes on the wire would push that choice onto
 * every renderer.
 */
export const CustomMessageSchema = MessageBaseSchema.extend({
	role: z.literal("custom"),
	customType: z.string(),
	/** Whether base Pi means this for a person rather than only the model. */
	display: z.boolean().optional(),
	/** The extension's own payload, passed through verbatim. */
	details: z.unknown().optional(),
});

/**
 * The custom message that marks where a compaction happened.
 *
 * A compaction is not an extension's private bookkeeping, but it travels as a custom
 * message for the same reason one does: the wire already carries an opaque payload
 * under a named type, and a client that predates this type shows nothing rather than
 * breaking. The alternative was a new role in a union four packages narrow on.
 *
 * `method` and `frames` are present only when one of mica's own compaction
 * methods wrote the entry. Base Pi's summary and every transcript written before this
 * existed carry neither, and a renderer must read correctly without them.
 */
export const COMPACTION_MESSAGE_TYPE = "mica.compaction";

export const CompactionMessageDetailsSchema = z.object({
	summary: z.string(),
	tokensBefore: z.number().nonnegative(),
	method: z.string().optional(),
	frames: z.number().nonnegative().optional(),
});
export type CompactionMessageDetails = z.infer<typeof CompactionMessageDetailsSchema>;

export const ChatMessageSchema = z.discriminatedUnion("role", [
	UserMessageSchema,
	AssistantMessageSchema,
	ToolResultMessageSchema,
	CustomMessageSchema,
]);

export type UserMessage = z.infer<typeof UserMessageSchema>;
export type AssistantMessage = z.infer<typeof AssistantMessageSchema>;
export type ToolResultMessage = z.infer<typeof ToolResultMessageSchema>;
export type CustomMessage = z.infer<typeof CustomMessageSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

/**
 * A window of history, ordered oldest-to-newest within the window.
 *
 * `hasOlder` rather than a cursor: the client walks backwards using the lowest index
 * it received, so there is no server-side paging state to go stale. Distinguishing
 * "no older messages" from "we did not look" matters — an absent flag would make a
 * truncated history look complete.
 *
 * Clients that page while a turn is running must expect `stale_cursor` and restart
 * paging rather than treating it as an error worth surfacing.
 */
export const MessagePageSchema = z.object({
	/** Transcript revision this page belongs to. A change is a full reset. */
	revision: z.string().min(1),
	/**
	 * The journal position this page's content reflects — the load-bearing invariant
	 * of the whole scheme.
	 *
	 * A client's timeline is defined as this page plus every journal event above this
	 * position, so the number must be neither early nor late. Early replays events the
	 * content already carries, and `part.delta` appends, so each one in that window is
	 * printed twice. Late drops events the content does not carry.
	 *
	 * For that to hold, a page must also carry the message the agent is writing right
	 * now, which omp's pager does not return. The server grafts it on.
	 */
	sequence: z.int().nonnegative(),
	messages: z.array(ChatMessageSchema),
	/** True when messages exist before the first one in the window. */
	hasOlder: z.boolean(),
	totalMessages: z.int().nonnegative(),
	/**
	 * Last persisted default-model selector, when this page came from a detached
	 * session. It is provisional until an attached SessionState arrives; `null`
	 * means the detached session has no recoverable selector.
	 */
	persistedModel: ModelRefSchema.nullable().optional(),
	/** Persisted model switches on the current branch, when available. */
	modelChanges: z.array(ModelChangeSchema).optional(),
	/**
	 * Every settled helper the session file records, when this page came from the
	 * file. A session nobody has attached has no host to keep `SessionState.agentRuns`,
	 * and without this its helpers' state rests on notices the conversation may never
	 * have received. Omitted when the file records none.
	 */
	agentRuns: z.record(z.string(), AgentRunSchema).optional(),
});
export type MessagePage = z.infer<typeof MessagePageSchema>;

/**
 * History omitted from omp's active transcript by compaction or a clear boundary.
 *
 * This page is read only. It has no journal position because live events never target it.
 */
export const CompactedMessagePageSchema = z.object({
	messages: z.array(ChatMessageSchema),
	hasOlder: z.boolean(),
	totalMessages: z.int().nonnegative(),
});
export type CompactedMessagePage = z.infer<typeof CompactedMessagePageSchema>;
