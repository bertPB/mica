import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
	ChatMessage,
	ContentPart,
	DeltaChannel,
	FileStatusChange,
	ImagePart,
	SessionEvent,
} from "@mica/protocol";

import { toChatMessage } from "./messages.ts";

export type SessionEventSink = (event: SessionEvent) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function objectArguments(value: unknown): Record<string, unknown> {
	return isRecord(value) ? value : {};
}

/**
 * What base Pi says started a compaction.
 *
 * Base Pi names three reasons; `idle` is ours, raised by mica's own compaction
 * extension. An unrecognised reason is reported as `threshold`, the one that says
 * least about intent, rather than dropping the event: a compaction nobody is told
 * about is the failure this whole event exists to fix.
 */
function compactionReason(value: unknown): "manual" | "threshold" | "overflow" | "idle" {
	return value === "manual" || value === "overflow" || value === "idle" ? value : "threshold";
}

/**
 * Which method produced a compaction result.
 *
 * Mica's methods stamp `details.mica.method`. Base Pi's own summary leaves
 * it absent, and so does a compaction written by omp before the move.
 */
function compactionMethod(result: unknown): string | undefined {
	if (!isRecord(result) || !isRecord(result.details)) return undefined;
	const ours = result.details.mica;
	return isRecord(ours) ? stringValue(ours.method) : undefined;
}

/**
 * Split a tool's result into the text, the pictures, and the structured payload.
 *
 * Only text used to survive here. A tool may answer with an image, and an MCP
 * screenshot is the ordinary case, so a result made entirely of one arrived as no
 * output at all and the card showed an empty answer while the model had been given
 * the picture.
 */
function splitToolResult(result: unknown): {
	output?: string;
	images?: ImagePart[];
	details?: unknown;
} {
	if (result === undefined || result === null) return {};
	if (typeof result === "string") return { output: result };
	if (!isRecord(result)) return { output: String(result) };
	const textParts: string[] = [];
	const images: ImagePart[] = [];
	if (Array.isArray(result.content)) {
		for (const part of result.content) {
			if (!isRecord(part)) continue;
			if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
				textParts.push(part.text);
				continue;
			}
			if (
				part.type === "image" &&
				typeof part.mimeType === "string" &&
				typeof part.data === "string"
			) {
				images.push({ type: "image", mimeType: part.mimeType, data: part.data });
			}
		}
	}
	return {
		...(textParts.length > 0 ? { output: textParts.join("\n") } : {}),
		...(images.length > 0 ? { images } : {}),
		...(result.details !== undefined ? { details: result.details } : {}),
	};
}

type UnknownRecord = Record<string, unknown>;
const FILE_STATUS_TOOLS: Record<string, true> = { edit: true, write: true };
const FILE_PATH_KEYS = [
	"path",
	"filePath",
	"file_path",
	"targetPath",
	"target_path",
	"sourcePath",
] as const;

function asRecord(value: unknown): UnknownRecord | null {
	return isRecord(value) ? value : null;
}

function cleanPath(value: unknown, stripDiffPrefix = false): string | null {
	if (typeof value !== "string") return null;
	let path = value.trim();
	if (path.length >= 2 && path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
	if (stripDiffPrefix && (path.startsWith("a/") || path.startsWith("b/"))) path = path.slice(2);
	if (!path || path === "/dev/null" || path === "(unknown)") return null;
	return path;
}

function diffHeaderPath(line: string): string | null {
	const token = line.slice(4).trim().split(/\s+/)[0];
	return cleanPath(token, true);
}

function hashlinePaths(input: unknown): string[] {
	if (typeof input !== "string" || input.length === 0) return [];
	const paths: string[] = [];
	for (const match of input.matchAll(/^[ \t]*\[([^[\]\r\n]+?)(?:#[0-9A-Za-z]+)?\][ \t]*\r?$/gm)) {
		const path = cleanPath(match[1]);
		if (path && !paths.includes(path)) paths.push(path);
	}
	return paths;
}

type DiffFileTarget = {
	oldPath?: string;
	newPath?: string;
	sawHeader: boolean;
	sawHunk: boolean;
	fromDiffGit: boolean;
};

function statusChangesFromUnifiedDiff(diff: unknown, fallbackPaths: string[]): FileStatusChange[] {
	if (typeof diff !== "string" || diff.trim().length === 0) return [];
	const changes = new Map<string, FileStatusChange["status"]>();
	const add = (path: string | null, status: FileStatusChange["status"]) => {
		if (path) changes.set(path, status);
	};
	let current: DiffFileTarget | null = null;
	const flush = () => {
		if (!current || (!current.sawHeader && !current.sawHunk)) return;
		const oldPath = current.oldPath;
		const newPath = current.newPath;
		if (newPath === undefined && oldPath === undefined) {
			for (const path of fallbackPaths) add(path, "written");
		} else if (oldPath === undefined || oldPath === "/dev/null") {
			add(newPath ?? null, "written");
		} else if (newPath === undefined || newPath === "/dev/null") {
			add(oldPath, "deleted");
		} else if (oldPath !== newPath) {
			add(oldPath, "deleted");
			add(newPath, "written");
		} else {
			add(newPath, "written");
		}
	};
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			flush();
			const parts = line.slice("diff --git ".length).trim().split(/\s+/);
			current = {
				oldPath: cleanPath(parts[0], true) ?? undefined,
				newPath: cleanPath(parts[1], true) ?? undefined,
				sawHeader: true,
				sawHunk: false,
				fromDiffGit: true,
			};
			continue;
		}
		if (line.startsWith("--- ")) {
			if (
				current?.sawHunk ||
				(current &&
					!current.fromDiffGit &&
					current.oldPath !== undefined &&
					current.newPath !== undefined)
			) {
				flush();
			}
			current ??= { sawHeader: false, sawHunk: false, fromDiffGit: false };
			const rawPath = line.slice(4).trim();
			current.oldPath = rawPath.startsWith("/dev/null")
				? "/dev/null"
				: (diffHeaderPath(line) ?? undefined);
			current.sawHeader = true;
			continue;
		}
		if (line.startsWith("+++ ")) {
			current ??= { sawHeader: false, sawHunk: false, fromDiffGit: false };
			const rawPath = line.slice(4).trim();
			current.newPath = rawPath.startsWith("/dev/null")
				? "/dev/null"
				: (diffHeaderPath(line) ?? undefined);
			current.sawHeader = true;
			continue;
		}
		if (/^@@\s+-\d/.test(line)) {
			current ??= { sawHeader: false, sawHunk: false, fromDiffGit: false };
			current.sawHunk = true;
		}
	}
	flush();
	if (changes.size === 0 && fallbackPaths.length > 0 && /^@@\s+-\d/m.test(diff)) {
		for (const path of fallbackPaths) add(path, "written");
	}
	return [...changes].map(([path, status]) => ({ path, status }));
}

function directPaths(record: UnknownRecord): string[] {
	const paths: string[] = [];
	for (const key of FILE_PATH_KEYS) {
		const path = cleanPath(record[key]);
		if (path && !paths.includes(path)) paths.push(path);
	}
	return paths;
}

export function fileStatusChangesFromTool(
	toolName: string,
	args: unknown,
	result: unknown,
): FileStatusChange[] {
	if (!FILE_STATUS_TOOLS[toolName.toLowerCase()]) return [];
	try {
		const argsRecord = asRecord(args);
		const resultRecord = asRecord(result);
		const detailsRecord = resultRecord ? asRecord(resultRecord.details) : null;
		const records = [argsRecord, resultRecord, detailsRecord].filter(
			(record): record is UnknownRecord => record !== null,
		);
		const fallbackPaths = records.flatMap(directPaths);
		const hashPaths = records.flatMap((record) => hashlinePaths(record.input));
		const allFallbackPaths = [...new Set([...fallbackPaths, ...hashPaths])];
		const changes = new Map<string, FileStatusChange["status"]>();
		const add = (path: string, status: FileStatusChange["status"]) => changes.set(path, status);
		for (const record of records) {
			for (const path of directPaths(record)) {
				add(path, record.deleted === true || record.status === "deleted" ? "deleted" : "written");
			}
			if (typeof record.diff === "string") {
				for (const change of statusChangesFromUnifiedDiff(record.diff, allFallbackPaths))
					add(change.path, change.status);
			}
		}
		if (typeof result === "string") {
			for (const change of statusChangesFromUnifiedDiff(result, allFallbackPaths))
				add(change.path, change.status);
		}
		for (const path of hashPaths) add(path, "written");
		return [...changes].map(([path, status]) => ({ path, status }));
	} catch {
		return [];
	}
}

const DELTA_CHANNELS: Record<string, DeltaChannel> = {
	text_delta: "text",
	thinking_delta: "thinking",
	toolcall_delta: "toolcall",
};
const PART_START_CHANNELS: Record<string, DeltaChannel> = {
	text_start: "text",
	thinking_start: "thinking",
	toolcall_start: "toolcall",
};
const PART_END_CHANNELS: Record<string, DeltaChannel> = {
	text_end: "text",
	thinking_end: "thinking",
	toolcall_end: "toolcall",
};

function toolCallSignature(part: ContentPart | undefined): string | undefined {
	if (part?.type !== "toolCall") return undefined;
	return `${part.name}\u0000${Object.keys(part.arguments).sort().join("\u0001")}`;
}

/** Converts one base Pi AgentSession event stream to normalized protocol events. */
export class SessionEventAssembler {
	#nextIndex = 0;
	#currentIndex: number | undefined;
	#inFlight: ChatMessage | null = null;
	#toolArguments = new Map<string, { toolName: string; args: unknown }>();
	#toolCallSignatures = new Map<string, string>();
	#sink: SessionEventSink;
	#transcriptLength: (() => number) | undefined;

	/**
	 * `transcriptLength` is how many messages the session's transcript holds, which is
	 * what a message's index counts. The counter is set from it again wherever the
	 * transcript can move without an event for every message: a compaction rewrites it,
	 * and a turn's end is a quiet point to catch anything else. Without that the
	 * counter ran on past a compaction, and every later message streamed under an id
	 * that no page would ever give it.
	 */
	constructor(sink: SessionEventSink, transcriptLength?: () => number) {
		this.#sink = sink;
		this.#transcriptLength = transcriptLength;
	}

	seed(nextIndex: number): void {
		this.#nextIndex = Math.max(0, Math.floor(nextIndex));
	}

	#reseed(): void {
		if (this.#transcriptLength) this.seed(this.#transcriptLength());
	}

	clear(): void {
		this.#currentIndex = undefined;
		this.#inFlight = null;
		this.#toolArguments.clear();
		this.#toolCallSignatures.clear();
	}

	get inFlight(): ChatMessage | null {
		return this.#inFlight;
	}

	handle(event: AgentSessionEvent): void {
		const rawEvent: unknown = event;
		if (!isRecord(rawEvent) || typeof rawEvent.type !== "string") return;
		switch (rawEvent.type) {
			case "agent_start":
				this.#sink({ type: "agent.start" });
				return;
			case "agent_end":
				this.clear();
				this.#reseed();
				this.#sink({ type: "agent.end" });
				return;
			case "turn_start":
				this.#sink({ type: "turn.start" });
				return;
			case "turn_end":
				this.clear();
				this.#sink({ type: "turn.end" });
				return;
			case "message_start": {
				const message = rawEvent.message;
				if (!isRecord(message)) return;
				const index = this.#nextIndex;
				this.#nextIndex += 1;
				this.#currentIndex = index;
				const mapped = toChatMessage(message, index);
				if (!mapped) return;
				if (mapped.role === "assistant") {
					const empty: ChatMessage = { ...mapped, content: [] };
					this.#inFlight = empty;
					this.#sink({ type: "message.start", message: empty });
					return;
				}
				this.#sink({ type: "message.start", message: mapped });
				return;
			}
			case "message_update":
				this.#handleMessageUpdate(rawEvent);
				return;
			case "message_end": {
				const message = rawEvent.message;
				if (!isRecord(message)) return;
				const index = this.#currentIndex ?? Math.max(0, this.#nextIndex - 1);
				const mapped = toChatMessage(message, index);
				if (!mapped) return;
				this.#sink({ type: "message.end", message: mapped });
				if (mapped.role === "assistant") this.#inFlight = null;
				return;
			}
			case "tool_execution_start": {
				const toolCallId = stringValue(rawEvent.toolCallId);
				const toolName = stringValue(rawEvent.toolName);
				if (toolCallId === undefined || toolName === undefined) return;
				const args = objectArguments(rawEvent.args);
				this.#toolArguments.set(toolCallId, { toolName, args });
				this.#sink({ type: "tool.start", toolCallId, toolName, arguments: args });
				return;
			}
			case "tool_execution_update": {
				const toolCallId = stringValue(rawEvent.toolCallId);
				const toolName = stringValue(rawEvent.toolName);
				if (toolCallId === undefined || toolName === undefined) return;
				this.#sink({
					type: "tool.update",
					toolCallId,
					toolName,
					partialResult: rawEvent.partialResult,
				});
				return;
			}
			case "tool_execution_end": {
				const toolCallId = stringValue(rawEvent.toolCallId);
				const toolName = stringValue(rawEvent.toolName);
				if (toolCallId === undefined || toolName === undefined) return;
				const started = this.#toolArguments.get(toolCallId);
				this.#toolArguments.delete(toolCallId);
				const result = splitToolResult(rawEvent.result);
				this.#sink({
					type: "tool.end",
					toolCallId,
					toolName,
					isError: rawEvent.isError === true,
					...(result.output !== undefined ? { output: result.output } : {}),
					...(result.images !== undefined ? { images: result.images } : {}),
					...(result.details !== undefined ? { details: result.details } : {}),
				});
				if (rawEvent.isError !== true) {
					const changes = fileStatusChangesFromTool(
						toolName,
						started?.args ?? rawEvent.args,
						rawEvent.result,
					);
					if (changes.length > 0) this.#sink({ type: "files.status", changes, cleared: [] });
				}
				return;
			}
			case "compaction_start":
				this.#sink({ type: "compaction.start", reason: compactionReason(rawEvent.reason) });
				return;
			case "compaction_end": {
				const succeeded = rawEvent.aborted !== true && rawEvent.result !== undefined;
				if (succeeded) {
					this.clear();
					this.#reseed();
					this.#sink({ type: "transcript.reset", reason: "compact" });
				}
				/*
				 * After the reset, deliberately. A successful compaction empties the
				 * timeline, so an end event sent before it would be applied to a
				 * timeline that is about to be thrown away and the status row would
				 * never clear.
				 */
				const method = succeeded ? compactionMethod(rawEvent.result) : undefined;
				this.#sink({
					type: "compaction.end",
					reason: compactionReason(rawEvent.reason),
					aborted: rawEvent.aborted === true,
					...(stringValue(rawEvent.errorMessage) !== undefined
						? { errorMessage: rawEvent.errorMessage as string }
						: {}),
					...(method !== undefined ? { method } : {}),
				});
				return;
			}
			case "auto_retry_start":
				this.#sink({
					type: "retry.start",
					attempt: finiteNumber(rawEvent.attempt) ?? 1,
					maxAttempts: finiteNumber(rawEvent.maxAttempts) ?? 1,
					delayMs: finiteNumber(rawEvent.delayMs) ?? 0,
					errorMessage: stringValue(rawEvent.errorMessage) ?? "the model request failed",
				});
				return;
			case "auto_retry_end":
				this.#sink({
					type: "retry.end",
					success: rawEvent.success === true,
					attempt: finiteNumber(rawEvent.attempt) ?? 0,
					...(typeof rawEvent.finalError === "string" ? { finalError: rawEvent.finalError } : {}),
				});
				return;
			default:
				return;
		}
	}

	#handleMessageUpdate(rawEvent: Record<string, unknown>): void {
		const inner = rawEvent.assistantMessageEvent;
		if (!isRecord(inner) || typeof inner.type !== "string") return;
		const index = this.#currentIndex ?? Math.max(0, this.#nextIndex - 1);
		const messageId = `msg:${index}` as `msg:${number}`;
		const contentIndex = nonNegativeInteger(inner.contentIndex);
		const type = inner.type;
		const channel = DELTA_CHANNELS[type];
		if (channel && contentIndex !== undefined && typeof inner.delta === "string") {
			/*
			 * A delta is forwarded and nothing more. This used to map the whole partial
			 * message and send it as a snapshot on every token, which made each
			 * assistant message quadratic in work here and in bytes on the wire, and
			 * it is the shape that saturates a loop. The server rebuilds the message
			 * from the deltas, and the snapshot at the part's end carries the rest.
			 * A tool call is the exception: its arguments arrive as fragments and are
			 * only readable from the assembled message.
			 */
			this.#sink({ type: "part.delta", messageId, contentIndex, channel, delta: inner.delta });
			if (channel === "toolcall") {
				this.#remember(rawEvent.message, index, contentIndex + 1);
				this.#emitToolCallPart(messageId, contentIndex);
			}
			return;
		}
		const startChannel = PART_START_CHANNELS[type];
		if (startChannel && contentIndex !== undefined) {
			this.#remember(rawEvent.message, index, contentIndex + 1);
			const opened: ContentPart | undefined =
				startChannel === "text"
					? { type: "text", text: "" }
					: startChannel === "thinking"
						? { type: "thinking", thinking: "" }
						: undefined;
			if (opened && this.#inFlight) this.#inFlight.content[contentIndex] = opened;
			this.#sink({ type: "part.start", messageId, contentIndex, channel: startChannel });
			if (startChannel === "toolcall") this.#emitToolCallPart(messageId, contentIndex);
			this.#emitSnapshot();
			return;
		}
		const endChannel = PART_END_CHANNELS[type];
		if (endChannel && contentIndex !== undefined) {
			this.#remember(rawEvent.message, index, contentIndex + 1);
			if (endChannel === "toolcall")
				this.#emitToolCallPart(messageId, contentIndex, inner.toolCall);
			const part = this.#inFlight?.content[contentIndex];
			if (part)
				this.#sink({ type: "part.end", messageId, contentIndex, channel: endChannel, part });
			this.#emitSnapshot();
			return;
		}
		if (type === "error") {
			const error = isRecord(inner.error) ? inner.error : undefined;
			this.#sink({
				type: "session.error",
				error: {
					code: "agent_unavailable",
					message: stringValue(error?.errorMessage) ?? "the model stream failed",
					retryable: true,
				},
			});
		}
	}

	#emitToolCallPart(
		messageId: `msg:${number}`,
		contentIndex: number,
		explicitCall?: unknown,
	): void {
		let part = this.#inFlight?.content[contentIndex];
		if (explicitCall !== undefined && isRecord(explicitCall)) {
			const id = stringValue(explicitCall.id);
			const name = stringValue(explicitCall.name);
			if (id !== undefined && name !== undefined) {
				part = { type: "toolCall", id, name, arguments: objectArguments(explicitCall.arguments) };
			}
		}
		if (part?.type !== "toolCall") return;
		const signature = toolCallSignature(part);
		if (signature === undefined) return;
		const key = `${messageId}:${contentIndex}`;
		if (this.#toolCallSignatures.get(key) === signature) return;
		this.#toolCallSignatures.set(key, signature);
		this.#sink({
			type: "part.toolcall",
			messageId,
			contentIndex,
			name: part.name,
			...(Object.keys(part.arguments).length > 0 ? { arguments: part.arguments } : {}),
		});
	}

	#emitSnapshot(): void {
		if (this.#inFlight) this.#sink({ type: "message.snapshot", message: this.#inFlight });
	}

	/**
	 * Take the first `settled` parts of the partial message as base Pi has it now.
	 *
	 * Only those, because the partial is shared with the provider, which keeps writing
	 * into it while these events wait their turn. By `text_start` its text can already
	 * hold tokens whose deltas are still to come, and a snapshot carrying them made the
	 * server place those deltas after them: the first chunk showed twice until the
	 * message ended.
	 */
	#remember(message: unknown, index: number, settled: number): void {
		if (!isRecord(message)) return;
		const mapped = toChatMessage(message, index);
		if (mapped) this.#inFlight = { ...mapped, content: mapped.content.slice(0, settled) };
	}
}

export function mapAgentMessages(messages: readonly unknown[], startIndex = 0): ChatMessage[] {
	const mapped: ChatMessage[] = [];
	messages.forEach((message, offset) => {
		const result = toChatMessage(message, startIndex + offset);
		if (result) mapped.push(result);
	});
	return mapped;
}
