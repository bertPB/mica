import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "./store.ts";

function messageEntry(
	id: string,
	parentId: string,
	role: "user" | "assistant",
	text: string,
	timestamp: number,
): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: new Date(timestamp * 1_000).toISOString(),
		message: { role, content: [{ type: "text", text }], timestamp },
	});
}

describe("session branch point metadata", () => {
	const store = new SessionStore();
	let root: string;
	let sessionPath: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "mica-branch-points-"));
		sessionPath = join(root, "session.jsonl");
		await writeFile(
			sessionPath,
			[
				JSON.stringify({
					type: "session",
					// Every transcript on disk carries this. Without it base Pi's
					// migration treats the file as ancient and renumbers every entry id.
					version: 3,
					id: "session-1",
					timestamp: "2026-08-25T00:00:00.000Z",
					cwd: "/work",
				}),
				JSON.stringify({
					type: "model_change",
					id: "model-1",
					parentId: null,
					timestamp: "2026-08-25T00:00:00.100Z",
					model: "anthropic/claude-sonnet-5",
				}),
				messageEntry("u1", "model-1", "user", "first", 1),
				messageEntry("a1", "u1", "assistant", "answer", 2),
				messageEntry("u2", "a1", "user", "same prompt", 3),
				messageEntry("a2", "u2", "assistant", "old answer", 4),
				messageEntry("u3", "a1", "user", "same prompt", 5),
				messageEntry("a3", "u3", "assistant", "new answer", 6),
				"",
			].join("\n"),
		);
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	test("returns the persisted active path with sibling navigation", async () => {
		expect(await store.readBranchPoints(sessionPath)).toEqual([
			{ entryId: "u1", text: "first" },
			{
				entryId: "u3",
				text: "same prompt",
				branch: { position: 2, total: 2, previousEntryId: "a2" },
			},
		]);
	});

	test("can project the other sibling path after a live tree move", async () => {
		expect(await store.readBranchPoints(sessionPath, "u2")).toEqual([
			{ entryId: "u1", text: "first" },
			{
				entryId: "u2",
				text: "same prompt",
				branch: { position: 1, total: 2, nextEntryId: "a3" },
			},
		]);
	});

	test("does not reuse the persisted path when the live leaf is the root", async () => {
		expect(await store.readBranchPoints(sessionPath, null)).toEqual([]);
	});
});

describe("branch points on a long conversation", () => {
	test("cost grows with the transcript, not its square", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-branch-points-long-"));
		const sessionPath = join(root, "session.jsonl");
		try {
			const lines = [
				JSON.stringify({
					type: "session",
					version: 3,
					id: "session-long",
					timestamp: "2026-08-25T00:00:00.000Z",
					cwd: "/work",
				}),
				// A fork right at the start: the first prompt was retried, and the retry
				// is what the rest of the conversation hangs from.
				messageEntry("u1", "root", "user", "first try", 1),
				messageEntry("a1", "u1", "assistant", "short answer", 2),
				messageEntry("u1b", "root", "user", "first try", 3),
			];
			let parent = "u1b";
			const turns = 10_000;
			for (let index = 0; index < turns; index += 1) {
				const assistant = `a-${index}`;
				const user = `u-${index}`;
				lines.push(messageEntry(assistant, parent, "assistant", "answer", 4 + index * 2));
				lines.push(messageEntry(user, assistant, "user", `prompt ${index}`, 5 + index * 2));
				parent = user;
			}
			lines.push("");
			await writeFile(sessionPath, lines.join("\n"));

			const store = new SessionStore();
			const started = performance.now();
			const points = await store.readBranchPoints(sessionPath);
			const elapsed = performance.now() - started;

			// The quadratic version took about 10 s here (38 s at 20,000 entries); a
			// linear walk takes well under a second including the file read.
			expect(elapsed).toBeLessThan(2_000);
			expect(points).toHaveLength(turns + 1);
			// Navigating from the retry back to the abandoned first try lands on its
			// newest entry, and from the first try onto the retry lands on the newest
			// entry of the whole conversation.
			expect(points[0]?.branch).toEqual({
				position: 2,
				total: 2,
				previousEntryId: "a1",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
