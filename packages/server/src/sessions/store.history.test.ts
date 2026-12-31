import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "./store.ts";

const roots: string[] = [];

function messageEntry(
	id: string,
	parentId: string | null,
	role: "user" | "assistant",
	text: string,
	timestamp: number,
) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role,
			content: [{ type: "text", text }],
			timestamp,
			...(role === "assistant"
				? {
						api: "anthropic",
						provider: "anthropic",
						model: "claude-sonnet-5",
						usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
						stopReason: "stop",
					}
				: {}),
		},
	};
}

async function writeSession(entries: unknown[]): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "mica-history-"));
	roots.push(root);
	const path = join(root, "session.jsonl");
	await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return path;
}

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("compacted session history", () => {
	test("returns only the messages omitted from the active transcript", async () => {
		const path = await writeSession([
			{
				type: "session",
				version: 3,
				id: "s1",
				timestamp: "2026-08-05T00:00:00.000Z",
				cwd: "/work",
			},
			messageEntry("old-user", null, "user", "old question", 1),
			messageEntry("old-assistant", "old-user", "assistant", "old answer", 2),
			messageEntry("kept-user", "old-assistant", "user", "kept question", 3),
			messageEntry("kept-assistant", "kept-user", "assistant", "kept answer", 4),
			{
				type: "compaction",
				id: "compact-1",
				parentId: "kept-assistant",
				timestamp: "2026-08-05T00:00:05.000Z",
				summary: "old summary",
				firstKeptEntryId: "kept-user",
				tokensBefore: 100,
			},
			messageEntry("new-user", "compact-1", "user", "new question", 6),
			messageEntry("new-assistant", "new-user", "assistant", "new answer", 7),
		]);

		const messages = await new SessionStore().readCompactedHistory(path);

		expect(messages.map((message) => message.content[0])).toEqual([
			{ type: "text", text: "old question" },
			{ type: "text", text: "old answer" },
		]);
		expect(messages.map((message) => message.id)).toEqual(["compacted:0", "compacted:1"]);
	});

	test("resolves archived image blobs before mapping messages", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-history-blob-"));
		roots.push(root);
		const blobsDir = join(root, "blobs");
		await mkdir(blobsDir, { recursive: true });
		const bytes = Buffer.from([1, 2, 3]);
		const hash = createHash("sha256").update(bytes).digest("hex");
		await writeFile(join(blobsDir, hash), bytes);
		const path = join(root, "session.jsonl");
		const oldImage = {
			type: "message",
			id: "old-image",
			parentId: null,
			timestamp: "2026-08-05T00:00:01.000Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "archived image" },
					{ type: "image", mimeType: "image/png", data: `blob:sha256:${hash}` },
				],
				timestamp: 1,
			},
		};
		const entries = [
			{
				type: "session",
				version: 3,
				id: "blob",
				timestamp: "2026-08-05T00:00:00.000Z",
				cwd: "/work",
			},
			oldImage,
			messageEntry("kept-user", "old-image", "user", "kept", 2),
			{
				type: "compaction",
				id: "compact",
				parentId: "kept-user",
				timestamp: "2026-08-05T00:00:03.000Z",
				summary: "summary",
				firstKeptEntryId: "kept-user",
				tokensBefore: 10,
			},
		];
		await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		const messages = await new SessionStore({ blobsDir }).readCompactedHistory(path);

		const image = messages
			.flatMap((message) => message.content)
			.find((part) => part.type === "image");
		expect(image).toEqual({
			type: "image",
			mimeType: "image/png",
			data: "AQID",
		});
	});

	test("returns no archive when the active transcript contains every message", async () => {
		const path = await writeSession([
			{
				type: "session",
				version: 3,
				id: "s2",
				timestamp: "2026-08-05T00:00:00.000Z",
				cwd: "/work",
			},
			messageEntry("user", null, "user", "question", 1),
			messageEntry("assistant", "user", "assistant", "answer", 2),
		]);

		await expect(new SessionStore().readCompactedHistory(path)).resolves.toEqual([]);
	});
});

describe("the archive kept by file version", () => {
	test("is answered from memory while the file stands, and rebuilt when it changes", async () => {
		const path = await writeSession([
			{
				type: "session",
				version: 3,
				id: "s3",
				timestamp: "2026-08-05T00:00:00.000Z",
				cwd: "/work",
			},
			messageEntry("old-user", null, "user", "old question", 1),
			messageEntry("old-assistant", "old-user", "assistant", "old answer", 2),
			messageEntry("kept-user", "old-assistant", "user", "kept question", 3),
			{
				type: "compaction",
				id: "compact-1",
				parentId: "kept-user",
				timestamp: "2026-08-05T00:00:05.000Z",
				summary: "old summary",
				firstKeptEntryId: "kept-user",
				tokensBefore: 100,
			},
		]);
		// A fixed mtime, so it can be put back exactly after the rewrite below.
		const fixed = new Date(1_700_000_000_000);
		await utimes(path, fixed, fixed);
		const store = new SessionStore();
		const first = await store.readCompactedHistory(path);
		expect(first.map((message) => message.content[0])).toEqual([
			{ type: "text", text: "old question" },
			{ type: "text", text: "old answer" },
		]);
		expect(await store.readCompactedHistory(path)).toBe(first);

		// Same length, same mtime: only a re-read would see the new text.
		const before = await stat(path);
		const text = await readFile(path, "utf8");
		await Bun.sleep(5);
		await writeFile(path, text.replace("old answer", "OLD ANSWER"));
		await utimes(path, fixed, fixed);
		expect((await store.readCompactedHistory(path))[1]?.content[0]).toEqual({
			type: "text",
			text: "OLD ANSWER",
		});

		await utimes(path, new Date(before.mtimeMs + 5_000), new Date(before.mtimeMs + 5_000));
		const rebuilt = await store.readCompactedHistory(path);
		expect(rebuilt[1]?.content[0]).toEqual({ type: "text", text: "OLD ANSWER" });
	});
});

describe("the compaction divider read off disk", () => {
	test("carries the method and frame count its entry recorded", async () => {
		const path = await writeSession([
			{
				type: "session",
				version: 3,
				id: "s1",
				timestamp: "2026-08-05T00:00:00.000Z",
				cwd: "/work",
			},
			messageEntry("old-user", null, "user", "old question", 1),
			messageEntry("kept-user", "old-user", "user", "kept question", 3),
			{
				type: "compaction",
				id: "compact-1",
				parentId: "kept-user",
				timestamp: "2026-08-05T00:00:05.000Z",
				summary: "resume from the archive",
				firstKeptEntryId: "kept-user",
				tokensBefore: 120_000,
				details: { mica: { method: "snapcompact", version: 1, frames: 6 } },
			},
			messageEntry("new-user", "compact-1", "user", "new question", 6),
		]);

		const { messages } = await new SessionStore().readHistory(path);

		expect(messages[0]).toMatchObject({
			role: "custom",
			customType: "mica.compaction",
			details: {
				summary: "resume from the archive",
				tokensBefore: 120_000,
				method: "snapcompact",
				frames: 6,
			},
		});
	});
});
