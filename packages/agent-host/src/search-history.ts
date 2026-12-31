import {
	type ExtensionAPI,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { recalledPage, SEARCH_HISTORY_TOOL } from "./pruning.ts";

const parameters = Type.Object({
	pattern: Type.Optional(Type.String()),
	regex: Type.Optional(Type.Boolean()),
	id: Type.Optional(Type.String()),
	offset: Type.Optional(Type.Integer({ minimum: 0 })),
});

/*
 * Searching skips this tool's own calls and results: each search adds them at the head of
 * the branch, so they would repeat the pattern and shift every later page.
 */
function entryText(entry: SessionEntry, searching = false): string {
	const messages =
		entry.type === "message" ? [entry.message] : sessionEntryToContextMessages(entry);
	return messages
		.flatMap((message) => {
			if (!("content" in message)) return [];
			if (searching && message.role === "toolResult" && message.toolName === SEARCH_HISTORY_TOOL)
				return [];
			if (typeof message.content === "string") return [message.content];
			return message.content.flatMap((part) => {
				if (part.type === "text") return [part.text];
				if (part.type === "image") return ["[image]"];
				if (part.type === "toolCall")
					return searching && part.name === SEARCH_HISTORY_TOOL
						? []
						: [`${part.name} ${JSON.stringify(part.arguments)}`];
				return [];
			});
		})
		.join("\n");
}

export function registerHistorySearch(pi: ExtensionAPI) {
	pi.registerTool({
		name: SEARCH_HISTORY_TOOL,
		label: "Search history",
		description:
			"Search this branch, including compacted history, or read an entry by id. Offset counts matches when searching and characters when reading.",
		promptSnippet: "Search or read raw conversation history",
		parameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const result = (text: string) => ({
				content: [{ type: "text" as const, text }],
				details: {},
			});
			const branch = ctx.sessionManager.getBranch();
			if (params.id) {
				const entry =
					branch.find((entry) => entry.id === params.id) ??
					branch.find(
						(entry) =>
							entry.type === "message" &&
							entry.message.role === "toolResult" &&
							entry.message.toolCallId === params.id,
					);
				return result(
					entry
						? recalledPage(entryText(entry), params.offset, undefined, SEARCH_HISTORY_TOOL)
						: `No entry with id "${params.id}" on this branch.`,
				);
			}
			if (!params.pattern) return result("Provide a pattern or an entry id.");
			let pattern: RegExp;
			try {
				pattern = new RegExp(
					params.regex ? params.pattern : params.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
					"i",
				);
			} catch {
				return result("Invalid regular expression.");
			}
			const offset = params.offset ?? 0;
			const matches: string[] = [];
			let skipped = 0;
			for (const entry of [...branch].reverse()) {
				const text = entryText(entry, true);
				const match = text && pattern.exec(text);
				if (!match) continue;
				if (skipped < offset) {
					skipped++;
					continue;
				}
				if (matches.length === 20) {
					matches.push(
						`Call ${SEARCH_HISTORY_TOOL} with the same pattern and offset ${offset + 20} for more.`,
					);
					break;
				}
				const message = entry.type === "message" ? entry.message : undefined;
				const kind = message?.role ?? entry.type;
				const callId = message?.role === "toolResult" ? ` toolCallId=${message.toolCallId}` : "";
				const start = Math.max(0, match.index - 100);
				matches.push(
					`${entry.id} ${kind} ${entry.timestamp}${callId}\n${text.slice(start, start + 300)}`,
				);
			}
			return result(matches.join("\n\n") || "No matches.");
		},
	});
}
