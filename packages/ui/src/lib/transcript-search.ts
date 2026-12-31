import type { ChatMessage, HistoryAnchor, MessageId, ResolvedHistoryAnchor } from "@mica/protocol";
import { useCallback, useRef, useState } from "react";

export type TranscriptSearchMatch = {
	messageId: MessageId;
	messageIndex: number;
	role: ChatMessage["role"];
	snippet: string;
	matchStart: number;
	matchEnd: number;
};

const SNIPPET_CONTEXT = 48;

export function chatVisibleMessages(messages: readonly ChatMessage[]): ChatMessage[] {
	return messages.flatMap((message) => {
		if (message.role !== "user" && message.role !== "assistant") return [];
		const content = message.content.filter((part) => part.type === "text" || part.type === "image");
		if (
			!content.length &&
			!(message.role === "assistant" && (message.errorMessage || message.stopReason === "aborted"))
		)
			return [];
		return [{ ...message, content }];
	});
}

function stringifyDetails(details: unknown): string {
	if (typeof details === "string") return details;

	try {
		return JSON.stringify(details, null, 2) ?? "";
	} catch {
		return "";
	}
}

/** Return the user-visible text carried by a message, including tool details. */
export function searchableText(message: ChatMessage): string {
	const chunks: string[] = [];

	for (const part of message.content) {
		switch (part.type) {
			case "text":
				if (part.text.length > 0) chunks.push(part.text);
				break;
			case "thinking":
				if (part.thinking.length > 0) chunks.push(part.thinking);
				break;
		}
	}

	if (message.role === "toolResult" && message.details !== undefined) {
		const details = stringifyDetails(message.details);
		if (details.length > 0) chunks.push(details);
	}

	return chunks.join("\n");
}

/** Find every case-insensitive, non-overlapping occurrence in timeline order. */
export function findTranscriptMatches(
	messages: readonly ChatMessage[],
	query: string,
): TranscriptSearchMatch[] {
	const needle = query.trim();
	if (needle.length === 0) return [];

	const escapedNeedle = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const matcher = new RegExp(escapedNeedle, "giu");
	const matches: TranscriptSearchMatch[] = [];

	for (const message of messages) {
		const text = searchableText(message);
		for (const match of text.matchAll(matcher)) {
			const matchStart = match.index ?? 0;
			const matchEnd = matchStart + match[0].length;
			const snippetStart = Math.max(0, matchStart - SNIPPET_CONTEXT);
			const snippetEnd = Math.min(text.length, matchEnd + SNIPPET_CONTEXT);

			matches.push({
				messageId: message.id,
				messageIndex: message.index,
				role: message.role,
				snippet: text.slice(snippetStart, snippetEnd),
				matchStart,
				matchEnd,
			});
		}
	}

	return matches;
}

export async function locateHistoryAnchor(
	anchor: HistoryAnchor,
	resolve: (anchor: HistoryAnchor) => Promise<ResolvedHistoryAnchor>,
): Promise<ResolvedHistoryAnchor> {
	const result = await resolve(anchor);
	if (!result.messageIds.some((id) => result.page.messages.some((message) => message.id === id)))
		throw new Error("This search result is no longer available. Search again.");
	return result;
}

export function revealHistoryTarget(root: HTMLElement, messageIds: readonly MessageId[]): boolean {
	const target = Array.from(root.querySelectorAll<HTMLElement>("[data-message-id]")).find(
		(element) => messageIds.includes(element.dataset.messageId as MessageId),
	);
	if (!target) return false;
	target.scrollIntoView({ block: "center" });
	return true;
}

export function useHistoryNavigation(client: unknown, revision: number) {
	const [navigation, setNavigation] = useState<ResolvedHistoryAnchor | null>(null);
	const [error, setError] = useState<string | null>(null);
	const connection = useRef({ client, revision });
	const request = useRef(0);
	if (connection.current.client !== client || connection.current.revision !== revision) {
		connection.current = { client, revision };
		request.current += 1;
		if (navigation) setNavigation(null);
		if (error) setError(null);
	}
	const clear = useCallback(() => {
		request.current += 1;
		setNavigation(null);
		setError(null);
	}, []);
	const navigate = useCallback(
		async (
			anchor: HistoryAnchor,
			resolve: (anchor: HistoryAnchor) => Promise<ResolvedHistoryAnchor>,
		) => {
			clear();
			const token = request.current;
			const current = () =>
				token === request.current &&
				connection.current.client === client &&
				connection.current.revision === revision;
			try {
				const result = await locateHistoryAnchor(anchor, resolve);
				if (current()) setNavigation(result);
			} catch (cause) {
				if (current())
					setError(
						`This search result could not be opened. Search again. ${cause instanceof Error ? cause.message : String(cause)}`,
					);
			}
		},
		[clear, client, revision],
	);
	return { navigation, error, clear, navigate };
}
