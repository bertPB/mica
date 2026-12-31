import type { ChatMessage } from "@mica/protocol";
import { parseSkillInvocation } from "./skill-invocation.ts";
import { type Turn, turnMessages } from "./turns.ts";

/** The first line someone would read out, without the marks Markdown puts around it. */
export function firstPlainLine(text: string): string | undefined {
	let fenced = false;
	for (const line of text.split("\n")) {
		if (/^\s*(```|~~~)/.test(line)) {
			fenced = !fenced;
			continue;
		}
		if (fenced || /^\s*([-*_=]\s*){3,}$/.test(line)) continue;
		const plain = line
			.replace(/^\s*(?:(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, "")
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/(\*\*|__|~~|`)/g, "")
			.replace(/(^|\s)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/g, "$1$2")
			.replace(/<\/?[a-z][^>]*>/gi, "")
			.trim();
		if (plain && plain !== "|") return plain;
	}
	return undefined;
}

function textOf(message: ChatMessage): string {
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function promptLine(prompt: ChatMessage): string {
	const text = textOf(prompt);
	return parseSkillInvocation(text)?.name ?? firstPlainLine(text) ?? "Image";
}

/** What the agent left the turn on: its answer, or why there is none. */
function answerLine(turn: Turn): string | undefined {
	const last = turnMessages(turn).findLast((message) => message.role === "assistant");
	if (last?.role !== "assistant") return undefined;
	if (last.stopReason === "aborted") return "Interrupted";
	if (last.errorMessage) return firstPlainLine(last.errorMessage);
	return firstPlainLine(textOf(last));
}

/** A folded turn in one line: what was asked, and what came of it. */
export function summarizeTurn(turn: Turn): { label: string; answer?: string | undefined } {
	const answer = answerLine(turn);
	return turn.prompt
		? { label: promptLine(turn.prompt), answer }
		: { label: answer ?? "Tool activity" };
}
