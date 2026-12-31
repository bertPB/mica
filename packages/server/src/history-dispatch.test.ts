import { expect, test } from "bun:test";
import { type DispatchContext, dispatch } from "./dispatch.ts";

test("detached history resolution and compacted paging use the persisted selected leaf", async () => {
	const leaves: unknown[] = [];
	const context = {
		supervisor: { get: () => undefined },
		preferences: { sessionLeaf: () => "selected" },
		store: {
			find: async () => ({ path: "/session.jsonl" }),
			resolveHistoryAnchor: async (
				_path: string,
				_anchor: unknown,
				_limit: unknown,
				leaf: unknown,
			) => {
				leaves.push(leaf);
				return {};
			},
			readCompactedHistoryPage: async (_path: string, _options: unknown, leaf: unknown) => {
				leaves.push(leaf);
				return { messages: [], hasOlder: false, totalMessages: 0 };
			},
		},
	} as unknown as DispatchContext;
	await dispatch(
		{
			command: "resolveHistoryAnchor",
			anchor: { sessionId: "session", entryId: "entry", projection: 0 },
		},
		context,
	);
	await dispatch({ command: "getCompactedMessages", sessionId: "session" }, context);
	expect(leaves).toEqual(["selected", "selected"]);
});
