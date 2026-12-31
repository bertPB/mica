import { expect, test } from "bun:test";
import { ClientCommandSchema } from "./commands.ts";
import { TranscriptSearchResultSchema } from "./search.ts";

test("transcript search bounds queries, limits, and cursors", () => {
	expect(ClientCommandSchema.parse({ command: "searchTranscripts", query: " decision " })).toEqual({
		command: "searchTranscripts",
		query: "decision",
	});
	for (const query of ["", " ", "x".repeat(513)])
		expect(ClientCommandSchema.safeParse({ command: "searchTranscripts", query }).success).toBe(
			false,
		);
	for (const limit of [0, 51, 1.5])
		expect(
			ClientCommandSchema.safeParse({ command: "searchTranscripts", query: "error", limit })
				.success,
		).toBe(false);
	expect(
		ClientCommandSchema.safeParse({
			command: "searchTranscripts",
			query: "error",
			cursor: { version: -1, after: 0 },
		}).success,
	).toBe(false);
});

test("transcript search results carry canonical anchors and bounded plain snippets", () => {
	const result = {
		state: { status: "idle" as const },
		hits: [{ anchor: { sessionId: "s", entryId: "e", projection: 0 }, snippet: "old decision" }],
		cursor: { version: 1, after: 10 },
	};
	expect(TranscriptSearchResultSchema.parse(result)).toEqual(result);
	expect(
		TranscriptSearchResultSchema.safeParse({
			...result,
			hits: [{ ...result.hits[0], snippet: "x".repeat(513) }],
		}).success,
	).toBe(false);
});
