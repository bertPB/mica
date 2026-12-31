import { expect, test } from "bun:test";
import { ClientCommandSchema } from "./commands.ts";
import { HistoryAnchorSchema } from "./history.ts";

test("canonical history anchors and bounded resolution validate independently of display IDs", () => {
	const anchor = { sessionId: "session", entryId: "entry", projection: 1, leafId: "leaf" };
	expect(HistoryAnchorSchema.parse(anchor)).toEqual(anchor);
	expect(ClientCommandSchema.parse({ command: "resolveHistoryAnchor", anchor, limit: 5 })).toEqual({
		command: "resolveHistoryAnchor",
		anchor,
		limit: 5,
	});
	for (const projection of [-1, 1.5])
		expect(HistoryAnchorSchema.safeParse({ ...anchor, projection }).success).toBe(false);
	for (const limit of [0, 257])
		expect(
			ClientCommandSchema.safeParse({ command: "resolveHistoryAnchor", anchor, limit }).success,
		).toBe(false);
});

test("compacted paging accepts versioned branch continuation and newer bounds", () => {
	const command = {
		command: "getCompactedMessages",
		sessionId: "session",
		after: 3,
		cursor: { leafId: "alternate", version: "fingerprint", compacted: false },
	} as const;
	expect(ClientCommandSchema.parse(command)).toEqual(command);
	expect(
		ClientCommandSchema.safeParse({ ...command, cursor: { ...command.cursor, version: "" } })
			.success,
	).toBe(false);
});
