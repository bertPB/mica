import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ChatMessage,
	type ContentPart,
	MicaError,
	type SubagentTranscript,
	type TokenUsage,
} from "@mica/protocol";

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function objectArguments(value: unknown): Record<string, unknown> {
	if (isRecord(value)) return value;
	if (typeof value !== "string") return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

/** Use the same safe directory name as the extension. */
export function encodeCwd(cwd: string): string {
	return cwd
		.replace(/[/\\]/g, "-")
		.replace(/^[A-Za-z]:-/, "")
		.replace(/^-+/, "");
}

/** An id, as every real one is written: nothing in it can climb out of a segment. */
const SAFE_ID = /^[A-Za-z0-9_-]+$/u;

/**
 * One path segment that stays one path segment.
 *
 * Looser than `SAFE_ID`, because a directory name is allowed dots and spaces and
 * real ones have them. What it refuses is a separator, and the two names that
 * mean somewhere else.
 */
function isOneSegment(value: string): boolean {
	if (value.length === 0 || value === "." || value === "..") return false;
	return !/[/\\]/u.test(value);
}

/**
 * Where the extension keeps everything for one conversation's helpers.
 *
 * Built from the conversation's own working directory and id. Neither comes from
 * a client, but the id is read from a session file's header, and a file in the
 * sessions root can be written by the agent itself. So it is checked here rather
 * than trusted: this path is handed to a recursive delete, and an id of `..` or
 * an empty one would name a directory holding every other conversation's work.
 *
 * `encodeCwd` turns every separator into a dash, so the encoded directory cannot
 * add a segment. It can still come out as `..`, from a working directory of `/..`,
 * and that is what the check below is for.
 *
 * Every one of the 260 conversations on the machine this was written on has a
 * plain id, so this refuses nothing real.
 */
export function sessionScratchDir(cwd: string, sessionId: string): string {
	const directory = encodeCwd(cwd);
	if (!isOneSegment(directory)) {
		throw new MicaError("invalid_request", "invalid working directory");
	}
	if (!SAFE_ID.test(sessionId)) {
		throw new MicaError("invalid_request", "invalid session id");
	}
	return join(tmpdir(), `pi-subagents-${process.getuid?.() ?? 0}`, directory, sessionId);
}

/** Build the helper path from trusted session data. */
export function subagentOutputPath(cwd: string, sessionId: string, agentId: string): string {
	if (!SAFE_ID.test(agentId)) {
		throw new MicaError("invalid_request", "invalid subagent id");
	}
	return join(sessionScratchDir(cwd, sessionId), "tasks", `${agentId}.output`);
}

function timestampFor(message: RecordValue, outerTimestamp: unknown): number {
	const messageTimestamp = finiteNumber(message.timestamp);
	if (messageTimestamp !== undefined) return messageTimestamp;
	const numericOuter = finiteNumber(outerTimestamp);
	if (numericOuter !== undefined) return numericOuter;
	if (typeof outerTimestamp === "string") {
		const parsed = Date.parse(outerTimestamp);
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function toContentPart(value: unknown): ContentPart | undefined {
	if (!isRecord(value) || typeof value.type !== "string") return undefined;
	switch (value.type) {
		case "text":
			return typeof value.text === "string" ? { type: "text", text: value.text } : undefined;
		case "thinking":
			return typeof value.thinking === "string"
				? {
						type: "thinking",
						thinking: value.thinking,
						...(value.redacted === true ? { redacted: true } : {}),
					}
				: undefined;
		case "redactedThinking":
			return { type: "thinking", thinking: "", redacted: true };
		case "image":
			return typeof value.mimeType === "string" && typeof value.data === "string"
				? { type: "image", mimeType: value.mimeType, data: value.data }
				: undefined;
		case "toolCall": {
			const id = stringValue(value.id);
			const name = stringValue(value.name);
			if (id === undefined || name === undefined) return undefined;
			return {
				type: "toolCall",
				id,
				name,
				arguments: objectArguments(value.arguments),
				...(typeof value.intent === "string" ? { intent: value.intent } : {}),
			};
		}
		default:
			return undefined;
	}
}

function toContentParts(content: unknown): ContentPart[] {
	if (typeof content === "string")
		return content.length > 0 ? [{ type: "text", text: content }] : [];
	if (!Array.isArray(content)) return [];
	const parts: ContentPart[] = [];
	for (const value of content) {
		const part = toContentPart(value);
		if (part) parts.push(part);
	}
	return parts;
}

function toTokenUsage(value: unknown): TokenUsage | undefined {
	if (!isRecord(value)) return undefined;
	const usage: TokenUsage = {
		input: finiteNumber(value.input) ?? 0,
		output: finiteNumber(value.output) ?? 0,
		cacheRead: finiteNumber(value.cacheRead) ?? 0,
		cacheWrite: finiteNumber(value.cacheWrite) ?? 0,
		total: finiteNumber(value.totalTokens) ?? finiteNumber(value.total) ?? 0,
	};
	const reasoning = finiteNumber(value.reasoning);
	if (reasoning !== undefined) usage.reasoning = reasoning;
	const premiumRequests = finiteNumber(value.premiumRequests);
	if (premiumRequests !== undefined) usage.premiumRequests = premiumRequests;
	return usage;
}

function toChatMessage(
	message: unknown,
	index: number,
	outerTimestamp: unknown,
): ChatMessage | undefined {
	if (!isRecord(message)) return undefined;
	const base = {
		id: `msg:${index}` as `msg:${number}`,
		index,
		timestamp: timestampFor(message, outerTimestamp),
	};
	if (message.role === "user") {
		return {
			...base,
			role: "user",
			content: toContentParts(message.content),
			...(message.synthetic === true ? { synthetic: true } : {}),
			...(message.steering === true ? { steering: true } : {}),
		};
	}
	if (message.role === "assistant") {
		const usage = toTokenUsage(message.usage);
		const errorStatus = finiteNumber(message.errorStatus);
		const durationMs = finiteNumber(message.durationMs);
		const ttftMs = finiteNumber(message.ttftMs);
		return {
			...base,
			role: "assistant",
			content: toContentParts(message.content),
			...(typeof message.provider === "string" ? { provider: message.provider } : {}),
			...(typeof message.model === "string" ? { model: message.model } : {}),
			...(usage ? { usage } : {}),
			...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
			...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
			...(errorStatus !== undefined ? { errorStatus } : {}),
			...(durationMs !== undefined ? { durationMs } : {}),
			...(ttftMs !== undefined ? { ttftMs } : {}),
		};
	}
	if (message.role === "toolResult") {
		const toolCallId = stringValue(message.toolCallId);
		const toolName = stringValue(message.toolName);
		if (toolCallId === undefined || toolName === undefined) return undefined;
		return {
			...base,
			role: "toolResult",
			content: toContentParts(message.content),
			toolCallId,
			toolName,
			isError: message.isError === true,
			...(message.useless === true ? { useless: true } : {}),
			...(message.deferred === true ? { deferred: true } : {}),
			...(message.details !== undefined ? { details: message.details } : {}),
		};
	}
	if (message.role === "custom") {
		const customType = stringValue(message.customType);
		if (customType === undefined) return undefined;
		return {
			...base,
			role: "custom",
			customType,
			content: toContentParts(message.content),
			...(typeof message.display === "boolean" ? { display: message.display } : {}),
			...(message.details !== undefined ? { details: message.details } : {}),
		};
	}
	return undefined;
}

function parseMessages(text: string, agentId: string, startIndex: number): ChatMessage[] {
	const messages: ChatMessage[] = [];
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(value) || value.isSidechain !== true) continue;
		if (value.agentId !== undefined && value.agentId !== agentId) continue;
		const type = value.type;
		if (type !== undefined && type !== "user" && type !== "assistant" && type !== "toolResult")
			continue;
		const message = toChatMessage(value.message, startIndex + messages.length, value.timestamp);
		if (message) messages.push(message);
	}
	return messages;
}

function isMissing(error: unknown): boolean {
	return isRecord(error) && error.code === "ENOENT";
}

/** Read helper output from a byte cursor. */
export async function readSubagentTranscript(
	cwd: string,
	sessionId: string,
	agentId: string,
	fromByte?: number,
	startIndex?: number,
): Promise<SubagentTranscript> {
	if (fromByte !== undefined && (!Number.isSafeInteger(fromByte) || fromByte < 0)) {
		throw new MicaError("invalid_request", "invalid transcript cursor");
	}
	const sessionFile = subagentOutputPath(cwd, sessionId, agentId);
	let file: Uint8Array;
	try {
		file = await readFile(sessionFile);
	} catch (error) {
		if (isMissing(error))
			return { sessionFile, nextByte: 0, reset: true, unavailable: true, messages: [] };
		throw error;
	}
	const reset = fromByte !== undefined && fromByte > file.byteLength;
	const offset = reset ? 0 : (fromByte ?? 0);
	const decoder = new TextDecoder();
	const text = decoder.decode(file.subarray(offset));
	let messageStart = reset ? 0 : (startIndex ?? 0);
	if (!reset && startIndex === undefined && offset > 0) {
		messageStart = parseMessages(decoder.decode(file.subarray(0, offset)), agentId, 0).length;
	}
	return {
		sessionFile,
		nextByte: file.byteLength,
		reset,
		messages: parseMessages(text, agentId, messageStart),
	};
}
