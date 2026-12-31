/**
 * The one mapping from an agent message to what a client sees.
 *
 * Both halves of the system read conversations: the host from the live session in
 * memory, the server from the transcript on disk. They used to map them with two
 * copies of this code, and the copies disagreed — one recorded a turn's duration and
 * the other did not, one kept a custom message the other skipped — so a live page and
 * a disk page of the same conversation never compared equal, and their message ids
 * drifted apart from the first skipped message onward. One implementation, imported
 * by both, is what makes "the same conversation" mean the same bytes.
 *
 * Written against plain records rather than any agent's message types: base Pi's
 * messages and omp's older transcripts both pass through here, and the shapes omp
 * alone produced (a `developer` role, a `skill-prompt` custom message, a silent abort)
 * are handled where they arise so a pre-move transcript reads correctly.
 */
import { type SessionEntry, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import {
	type ChatMessage,
	COMPACTION_MESSAGE_TYPE,
	type ContentPart,
	type MessageId,
	messageId,
	type TokenUsage,
} from "@mica/protocol";

type OmpContentPart =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "redactedThinking"; data: string }
	| { type: "image"; mimeType: string; data: string }
	| {
			type: "toolCall";
			id: string;
			name: string;
			arguments: Record<string, unknown>;
			intent?: string;
	  }
	| { type: string; [key: string]: unknown };

/**
 * Normalize one content array.
 *
 * omp's assistant content can also carry `anthropicFallback` and
 * `anthropicServerTool` blocks, which omp's own docs say non-Anthropic consumers
 * MUST ignore. We drop them, along with any future block type we do not know, so
 * an omp upgrade cannot inject an unrenderable part into the UI.
 *
 * `content` may be a bare string on user and developer messages.
 */
export function toContentParts(content: unknown): ContentPart[] {
	if (typeof content === "string") {
		return content.length > 0 ? [{ type: "text", text: content }] : [];
	}
	if (!Array.isArray(content)) return [];

	const parts: ContentPart[] = [];
	for (const raw of content as OmpContentPart[]) {
		if (!raw || typeof raw !== "object") continue;
		switch (raw.type) {
			case "text": {
				const text = (raw as { text?: unknown }).text;
				if (typeof text === "string") parts.push({ type: "text", text });
				break;
			}
			case "thinking": {
				const { thinking, thinkingSignature } = raw as {
					thinking?: unknown;
					thinkingSignature?: unknown;
				};
				if (typeof thinking !== "string") break;
				if (thinking.length > 0) {
					parts.push({ type: "thinking", thinking });
					break;
				}
				/*
				 * Empty, with a signature: the model reasoned and only the opaque blob
				 * came back, not the words.
				 *
				 * Occasional rather than systematic. Across one real store it was 30 of
				 * 537 Anthropic blocks — same models, same API as the ones that carry
				 * full text, so it is a property of the individual response and not of
				 * the provider, of omp, or of anything here. Sessions where it happens
				 * repeatedly are what make it look broken.
				 *
				 * Marked redacted rather than passed through as empty. An empty thinking
				 * part still draws a `reasoning` toggle, and opening it does nothing —
				 * which reads as a broken control rather than as missing content.
				 */
				if (typeof thinkingSignature === "string" && thinkingSignature.length > 0) {
					parts.push({ type: "thinking", thinking: "", redacted: true });
				}
				// Empty with no signature carries nothing at all, so it is dropped.
				break;
			}
			case "redactedThinking":
				// No readable text exists. Keep the fact that reasoning happened
				// rather than dropping it, but never invent contents for it.
				parts.push({ type: "thinking", thinking: "", redacted: true });
				break;
			case "image": {
				const { mimeType, data } = raw as { mimeType?: unknown; data?: unknown };
				if (typeof mimeType === "string" && typeof data === "string") {
					parts.push({ type: "image", mimeType, data });
				}
				break;
			}
			case "toolCall": {
				const {
					id,
					name,
					arguments: args,
					intent,
				} = raw as {
					id?: unknown;
					name?: unknown;
					arguments?: unknown;
					intent?: unknown;
				};
				if (typeof id === "string" && typeof name === "string") {
					parts.push({
						type: "toolCall",
						id,
						name,
						// A still-streaming call may have no parsed arguments yet.
						arguments: args && typeof args === "object" ? (args as Record<string, unknown>) : {},
						...(typeof intent === "string" ? { intent } : {}),
					});
				}
				break;
			}
			default:
				// Unknown or provider-private block: drop it.
				break;
		}
	}
	return parts;
}

/** Rename omp's `Usage` fields onto the single token shape clients see. */
function toTokenUsage(usage: unknown): TokenUsage | undefined {
	if (!usage || typeof usage !== "object") return undefined;
	const u = usage as Record<string, unknown>;
	const num = (value: unknown): number =>
		typeof value === "number" && Number.isFinite(value) ? value : 0;
	const optionalNum = (value: unknown): number | undefined =>
		typeof value === "number" && Number.isFinite(value) ? value : undefined;

	return {
		input: num(u.input),
		output: num(u.output),
		cacheRead: num(u.cacheRead),
		cacheWrite: num(u.cacheWrite),
		total: num(u.totalTokens),
		...(optionalNum(u.reasoningTokens) !== undefined
			? { reasoning: optionalNum(u.reasoningTokens) }
			: {}),
		...(optionalNum(u.premiumRequests) !== undefined
			? { premiumRequests: optionalNum(u.premiumRequests) }
			: {}),
	};
}

/**
 * omp's custom message type for a `/skill:…` invocation.
 *
 * Duplicated rather than imported: omp exports it from a deep session module, and this
 * mapper's whole job is to hold omp's shapes in one place.
 */
const SKILL_PROMPT_MESSAGE_TYPE = "skill-prompt";

/**
 * A custom message, when it stands for something a person asked for.
 *
 * omp appends one of these for a `/skill:…` invocation: `customType` `"skill-prompt"`,
 * `attribution` `"user"`, `display` `true`. Dropping it, the way every unknown role
 * used to be dropped, hid the request from the transcript and left a client's own copy
 * of it on screen for the whole turn. A client clears that copy when its user message
 * comes back, and none ever came back.
 *
 * Only displayable, user-attributed ones are mapped. The rest are omp's private
 * context — an autoloaded skill, a late diagnostic — and have no place in a
 * conversation.
 *
 * A skill message's `content` is the entire rendered skill file, which is neither what
 * the person typed nor worth reading back. The invocation is rebuilt from `details`
 * instead, so the transcript shows `/skill:<name> <args>`. Anything else keeps its own
 * content and is marked synthetic, because the harness wrote that text rather than a
 * person.
 *
 * The rebuild is exact when the person led with the command, which is the only form the
 * composer produces from a typed `/skill:…`. omp also accepts the name mid-sentence
 * ("review this PR /skill:pr-review") and collapses the words around it into `args`,
 * losing where the name stood. Those read back reordered, as
 * "/skill:pr-review review this PR".
 *
 * Left that way on purpose. `details` is all omp keeps, so the original wording is only
 * knowable while the prompt is being sent, and history pages carry no such memory.
 * Preferring the sent text live would make the same message read one way during the
 * turn and another way after a reload, which is worse than one stable paraphrase.
 */
function toCustomChatMessage(
	record: Record<string, unknown>,
	base: { id: MessageId; index: number; timestamp: number },
): ChatMessage | null {
	if (record.display !== true) return null;

	if (record.customType === SKILL_PROMPT_MESSAGE_TYPE) {
		const details = record.details;
		const { name, args } =
			details && typeof details === "object" ? (details as { name?: unknown; args?: unknown }) : {};
		if (typeof name !== "string" || name.length === 0) return null;
		const invocation = typeof args === "string" && args.length > 0 ? `${name} ${args}` : name;
		return {
			...base,
			role: "user",
			content: [{ type: "text", text: `/skill:${invocation}` }],
		};
	}

	/*
	 * An extension's own entry, kept as one.
	 *
	 * The host forwards these live with their `customType` and `details` intact, and
	 * this is the same entry read back from disk, so it has to arrive the same way.
	 * It did not: rewriting it as a synthetic user message here made the subagents
	 * extension's "a helper finished" notice appear during the turn and vanish on
	 * reload. Only the entry an extension marked for display travels, because the
	 * rest is its private bookkeeping.
	 */
	const customType = record.customType;
	if (typeof customType === "string" && record.attribution !== "user") {
		return {
			...base,
			role: "custom",
			customType,
			content: toContentParts(record.content),
			display: true,
			...(record.details !== undefined ? { details: record.details } : {}),
		};
	}

	if (record.attribution !== "user") return null;
	const content = toContentParts(record.content);
	if (content.length === 0) return null;
	return { ...base, role: "user", content, synthetic: true };
}

/**
 * Where a compaction happened, and what it left behind.
 *
 * Base Pi turns its latest compaction entry into one `compactionSummary` message at
 * the head of the context it sends to the model. This mapper used to drop it, along
 * with every other role it did not know, so a compaction was invisible: the transcript
 * simply restarted, with nothing saying why or what had been summarised.
 *
 * It becomes a `custom` message rather than a new protocol role. The wire already
 * carries custom messages with a `customType` and an opaque `details`, every client
 * already ignores a type it does not know, and a role would have had to be added to a
 * discriminated union that four packages narrow on.
 *
 * `content` is deliberately empty. The summary travels in `details` because it is a
 * property of the divider rather than a message body: a renderer shows it behind a
 * disclosure, and a client that does not know this type shows nothing at all instead
 * of a wall of summary text attributed to nobody.
 *
 * `method` and `frames` are absent on base Pi's own summary and on anything omp wrote
 * before the move. The divider reads correctly without them.
 */
function toCompactionChatMessage(
	record: Record<string, unknown>,
	base: { id: MessageId; index: number; timestamp: number },
): ChatMessage | null {
	const summary = typeof record.summary === "string" ? record.summary : "";
	const tokensBefore = typeof record.tokensBefore === "number" ? record.tokensBefore : 0;
	const ours = micaCompactionDetails(record.details);
	return {
		...base,
		role: "custom",
		customType: COMPACTION_MESSAGE_TYPE,
		content: [],
		display: true,
		details: {
			summary,
			tokensBefore,
			...(typeof ours?.method === "string" ? { method: ours.method } : {}),
			...(typeof ours?.frames === "number" ? { frames: ours.frames } : {}),
		},
	};
}

/** Mica's own stamp on a compaction entry, when one of our methods wrote it. */
function micaCompactionDetails(
	details: unknown,
): { method?: unknown; frames?: unknown } | undefined {
	if (!details || typeof details !== "object") return undefined;
	const ours = (details as { mica?: unknown }).mica;
	return ours && typeof ours === "object"
		? (ours as { method?: unknown; frames?: unknown })
		: undefined;
}

/**
 * Give each compaction summary the details its own entry carries.
 *
 * Base Pi builds a summary message from a compaction entry and keeps only the summary
 * text and the token count, so which method wrote it, and how many frames it archived,
 * never reached the divider.
 *
 * Matched by summary text rather than by position. A reader handed a whole file
 * rather than one branch sees every branch's compactions, and "the newest one" there
 * can belong to a branch this conversation left. The text is what the message was
 * built from, so it names its entry exactly; the newest match wins for the rare pair
 * that share one.
 */
export function withCompactionDetails(
	messages: readonly unknown[],
	entries: readonly unknown[],
): unknown[] {
	const details = new Map<string, unknown>();
	for (const entry of entries) {
		const record = entry as { type?: unknown; summary?: unknown; details?: unknown };
		if (record?.type !== "compaction" || typeof record.summary !== "string") continue;
		if (record.details !== undefined) details.set(record.summary, record.details);
	}
	if (details.size === 0) return [...messages];
	return messages.map((message) => {
		const record = message as { role?: unknown; summary?: unknown; details?: unknown };
		if (record?.role !== "compactionSummary" || record.details !== undefined) return message;
		const found = typeof record.summary === "string" ? details.get(record.summary) : undefined;
		return found === undefined ? message : { ...record, details: found };
	});
}

/**
 * The conversation as recorded, from a branch's compaction-aware context entries.
 *
 * Not `buildSessionContext`: since Pi 0.87 that applies context edits, so a retried
 * error Pi hides from the model vanished from pages while the stream had already
 * shown it, and every later message landed one id off. The index skip for an older
 * compaction mirrors Pi's own projection.
 */
export function recordedMessages(contextEntries: readonly SessionEntry[]): unknown[] {
	return contextEntries.flatMap(recordedEntryMessages);
}

export function recordedEntryMessages(entry: SessionEntry, position: number): unknown[] {
	return entry.type === "compaction" && position > 0 ? [] : sessionEntryToContextMessages(entry);
}

/**
 * omp ends a turn with a silent abort when it hands control somewhere else, most often
 * when a plan is proposed. It records that as an assistant message with no content, the
 * marker below, and a structured error id.
 *
 * omp's own renderers skip these. Mica reads history straight off disk, so without
 * this an ordinary plan handoff appears as a red error row saying `__omp.silent_abort__`,
 * until a live snapshot replaces the page. Both forms are checked because the marker is
 * the legacy persisted shape and the id is the structured one.
 */
const SILENT_ABORT_MARKER = "__omp.silent_abort__";
const SILENT_ABORT_ERROR_ID = 33_558_528;

function isSilentAbort(record: Record<string, unknown>): boolean {
	return record.errorMessage === SILENT_ABORT_MARKER || record.errorId === SILENT_ABORT_ERROR_ID;
}

/**
 * Normalize one message.
 *
 * Returns null for anything we cannot faithfully represent — a custom message that is
 * omp's private context rather than a person's request, or a malformed entry. Callers
 * skip nulls and keep going: one unmappable message must not blank out the rest of a
 * conversation.
 *
 * omp's `developer` role is folded into `user` with `synthetic: true`. That is a
 * deliberate, visible choice (mica has no separate affordance
 * for developer messages yet) rather than a silent reinterpretation.
 */
export function toChatMessage(message: unknown, index: number): ChatMessage | null {
	if (!message || typeof message !== "object") return null;
	const record = message as Record<string, unknown>;
	const role = record.role;
	const timestamp = typeof record.timestamp === "number" ? record.timestamp : 0;
	const base = { id: messageId(index), index, timestamp };

	switch (role) {
		case "user":
		case "developer":
			return {
				...base,
				role: "user",
				content: toContentParts(record.content),
				...(record.synthetic === true || role === "developer" ? { synthetic: true } : {}),
				...(record.steering === true ? { steering: true } : {}),
			};

		case "assistant": {
			const usage = toTokenUsage(record.usage);
			/* Session files written before base Pi carry the older name. */
			const durationMs = record.durationMs ?? record.duration;
			return {
				...base,
				role: "assistant",
				content: toContentParts(record.content),
				...(typeof record.provider === "string" ? { provider: record.provider } : {}),
				...(typeof record.model === "string" ? { model: record.model } : {}),
				...(usage ? { usage } : {}),
				...(typeof record.stopReason === "string" ? { stopReason: record.stopReason } : {}),
				...(typeof record.errorMessage === "string" && !isSilentAbort(record)
					? { errorMessage: record.errorMessage }
					: {}),
				...(typeof record.errorStatus === "number" ? { errorStatus: record.errorStatus } : {}),
				...(typeof durationMs === "number" ? { durationMs } : {}),
				...(typeof record.ttft === "number" ? { ttftMs: record.ttft } : {}),
			};
		}

		case "toolResult": {
			const toolCallId = record.toolCallId;
			const toolName = record.toolName;
			if (typeof toolCallId !== "string" || typeof toolName !== "string") return null;
			return {
				...base,
				role: "toolResult",
				content: toContentParts(record.content),
				toolCallId,
				toolName,
				isError: record.isError === true,
				...(record.useless === true ? { useless: true } : {}),
				...(record.deferred === true ? { deferred: true } : {}),
				// Passed through verbatim; `edit`/`write` carry a unified diff here.
				...(record.details !== undefined ? { details: record.details } : {}),
			};
		}

		case "custom":
			return toCustomChatMessage(record, base);

		case "compactionSummary":
			return toCompactionChatMessage(record, base);

		default:
			// A role omp has added since. Not representable yet.
			return null;
	}
}

/**
 * Map an ordered run of omp messages, preserving index alignment.
 *
 * Indices count every input message including unmappable ones, so a mapped
 * message's index always matches its true position in omp's array. Renumbering
 * to close gaps would desynchronize ids from omp's paging offsets.
 */
export function toChatMessages(
	messages: readonly unknown[],
	startIndex = 0,
): { messages: ChatMessage[]; skipped: number } {
	const mapped: ChatMessage[] = [];
	let skipped = 0;
	messages.forEach((message, offset) => {
		const result = toChatMessage(message, startIndex + offset);
		if (result) mapped.push(result);
		else skipped += 1;
	});
	return { messages: mapped, skipped };
}
