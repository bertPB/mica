import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "@mica/protocol";
import { firstPlainLine, summarizeTurn } from "./turn-summary.ts";
import { groupTurns, interleaveModelChanges, transcriptBlocks } from "./turns.ts";

function message(role: "user" | "assistant", text: string, extra: object = {}): ChatMessage {
	return {
		role,
		id: "msg:1",
		index: 1,
		timestamp: 1,
		content: [{ type: "text", text }],
		...extra,
	} as ChatMessage;
}

function summary(...messages: ChatMessage[]) {
	const [turn] = groupTurns(interleaveModelChanges(transcriptBlocks(messages, {}), []));
	if (!turn) throw new Error("expected a turn");
	return summarizeTurn(turn);
}

describe("the first line someone would read out", () => {
	test.each([
		["## The column is wider\n\nIt grows.", "The column is wider"],
		["- **Prose** keeps its [measure](https://a.b)", "Prose keeps its measure"],
		["```ts\nconst a = 1;\n```\nThat is all.", "That is all."],
		["\n---\n> 1. `one` *two* snake_case_name", "one two snake_case_name"],
		["2 * 3 * 4 is 24", "2 * 3 * 4 is 24"],
		["```\nonly code\n```", undefined],
	])("%j", (text, line) => {
		expect(firstPlainLine(text)).toBe(line as string);
	});
});

describe("a folded turn in one line", () => {
	test("says what was asked and what the agent left it on", () => {
		expect(
			summary(
				message("user", "Make it wider"),
				message("assistant", "Let me look."),
				message("assistant", "## Done\n\nIt is wider."),
			),
		).toEqual({ label: "Make it wider", answer: "Done" });
	});

	test("says why there is no answer", () => {
		const asked = message("user", "go");
		const failed = message("assistant", "", { stopReason: "error", errorMessage: "Overloaded" });
		const stopped = message("assistant", "Half", {
			stopReason: "aborted",
			errorMessage: "The operation was aborted.",
		});

		expect(summary(asked, failed).answer).toBe("Overloaded");
		expect(summary(asked, stopped).answer).toBe("Interrupted");
	});

	test("names a prompt without words, and a turn without a prompt", () => {
		const picture = {
			...message("user", ""),
			content: [{ type: "image", mimeType: "image/png", data: "" }],
		} as ChatMessage;

		expect(summary(picture, message("assistant", "A cat.")).label).toBe("Image");
		expect(summary(message("assistant", "Welcome back."))).toEqual({ label: "Welcome back." });
	});
});
