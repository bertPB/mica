/**
 * Subagents.
 *
 * Delegation is an extension, not part of base Pi: `@tintinweb/pi-subagents` registers
 * an `Agent` tool and runs each helper in-process inside the agent host. So everything
 * here describes that extension's own payloads, and every field is optional because
 * they belong to a package we do not control.
 *
 * There is no roster channel and no subscription. A helper reports in three places, and
 * all three are in the conversation itself:
 *
 *  - while it runs in the foreground, progress arrives on its `Agent` tool call;
 *  - when it settles, the extension writes a record and a notice into the parent's own
 *    transcript, which is the only trace a backgrounded helper leaves;
 *  - its own conversation is appended to a file, which `SubagentTranscript` reads.
 *
 * The extension backgrounds a helper by default, following Claude Code. A backgrounded
 * helper sends no progress at all between its spawn and its completion, so a reader
 * must show elapsed time and nothing invented.
 */
import { z } from "zod";
import { ChatMessageSchema } from "./messages.ts";

/**
 * A slice of a subagent's own transcript.
 *
 * Read by byte offset rather than page number, so following a running subagent appends
 * what is new instead of re-reading the file each time.
 */
export const SubagentTranscriptSchema = z.object({
	sessionFile: z.string(),
	/** Pass this as `fromByte` next time to continue where this left off. */
	nextByte: z.number().nonnegative(),
	/**
	 * This answer starts at byte zero instead of continuing from the requested cursor.
	 * The file can have changed, or the caller's cursor can be stale. Clients must
	 * discard their saved messages and replace them with this answer. They must not
	 * append this answer to the saved messages.
	 */
	reset: z.boolean(),
	/** The helper's transcript file was not found. An empty result is not proof of completion. */
	unavailable: z.boolean().optional(),
	messages: z.array(ChatMessageSchema),
});
export type SubagentTranscript = z.infer<typeof SubagentTranscriptSchema>;

/**
 * What the subagents extension reports while a helper runs.
 *
 * This is the extension's own `AgentDetails`, which it attaches to the `Agent`
 * tool call: on every progress update while a helper runs in the foreground,
 * and once more on the finished call. Every field is optional because the
 * payload belongs to the extension, not to us. A version that adds a field must
 * not stop parsing here, and a version that drops one must not blank the card.
 *
 * `tokens` is a formatted string like "33.8k token", which is the extension's
 * own wording. `cost` is an estimate from the model's listed rates, so it is
 * shown with a tilde wherever it is printed.
 */
export const SubagentDetailsSchema = z.object({
	displayName: z.string().optional(),
	description: z.string().optional(),
	subagentType: z.string().optional(),
	status: z.string().optional(),
	/** Plain words for what the helper is doing right now. */
	activity: z.string().optional(),
	modelName: z.string().optional(),
	tags: z.array(z.string()).optional(),
	toolUses: z.number().optional(),
	turnCount: z.number().optional(),
	maxTurns: z.number().optional(),
	tokens: z.string().optional(),
	durationMs: z.number().optional(),
	cost: z.number().optional(),
	agentId: z.string().optional(),
	attempt: z.int().nonnegative().optional(),
	error: z.string().optional(),
});
export type SubagentDetails = z.infer<typeof SubagentDetailsSchema>;

/**
 * The tool the model calls to delegate.
 *
 * Named here because two sides need it and neither owns it: the client picks a
 * spawn out of a conversation by this name, and the server keeps a spawn's result
 * whole while it defers every other tool's.
 */
export const SUBAGENT_TOOL_NAME = "Agent";

/**
 * The tool the model calls to collect a backgrounded helper's result.
 *
 * It matters to a reader because collecting suppresses the notice. The extension
 * says so where it does it: "Mark result as consumed — suppresses the completion
 * notification". So for a helper whose result the model went and fetched, this call
 * is the only thing that ever says the helper finished.
 */
export const SUBAGENT_RESULT_TOOL_NAME = "get_subagent_result";

/**
 * The watchdog's verdict on a helper nobody has looked at, as a `custom_message`.
 *
 * Ours, not the extension's: `subagentWatchdogExtension` in the agent host reads a
 * long-running helper's transcript every ten minutes and judges it. Only a verdict
 * that needs the parent to act is sent, so one of these is always news. The quiet
 * ones travel as the `checkin` on `SessionState.agentRuns` instead, which no model reads.
 */
export const SUBAGENT_CHECKIN_TYPE = "subagent-checkin";

/**
 * The extension's `custom_message` entry: a helper finished, with its numbers.
 *
 * The one thing a settled helper delivers. The extension also writes a plain
 * `custom` entry of its own, `subagents:record`, which is deliberately absent
 * here: base Pi keeps that on disk as extension state and it is not a message,
 * so nothing can carry it to a client. Everything a reader needs is below, and
 * the helper's full answer is in its own transcript.
 */
export const SUBAGENT_NOTICE_TYPE = "subagent-notification";

/**
 * The numbers one helper reports when it settles.
 *
 * `outputFile` is the helper's own transcript, which is the only way to read
 * what it actually did. The server resolves that path itself and never takes
 * one from a client.
 */
const SubagentNoticeFieldsSchema = z.object({
	id: z.string(),
	description: z.string().optional(),
	attempt: z.int().nonnegative().optional(),
	status: z.string().optional(),
	toolUses: z.number().optional(),
	turnCount: z.number().optional(),
	totalTokens: z.number().optional(),
	totalCost: z.number().optional(),
	durationMs: z.number().optional(),
	outputFile: z.string().optional(),
	resultPreview: z.string().optional(),
});

/**
 * The notice that a helper finished, as the extension addresses the model.
 *
 * One notice can settle several helpers. Background helpers that finish close
 * together are grouped, and the extension sends one message for the group: the
 * first helper fills the fields above, and the others are listed here. Reading
 * only the top level leaves every helper but one shown as still working, which
 * is the common case rather than a corner: helpers are backgrounded by default
 * and a turn that fans out finishes them together.
 *
 * One level deep, because the extension builds each entry from a single record
 * and never groups a group.
 */
export const SubagentNoticeSchema = SubagentNoticeFieldsSchema.extend({
	others: z.array(SubagentNoticeFieldsSchema).optional(),
});
export type SubagentNotice = z.infer<typeof SubagentNoticeSchema>;
