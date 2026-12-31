import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContextEntries } from "@earendil-works/pi-coding-agent";
import { recordedMessages, withCompactionDetails } from "@mica/agent-host";
import { HistoryAnchorSchema, MicaError, ResolvedHistoryAnchorSchema } from "@mica/protocol";
import { toChatMessages } from "../agent/mapper.ts";
import { readEntries } from "./entries.ts";
import { pageByTurns } from "./paging.ts";
import { SourceHistory } from "./source-history.ts";
import { SessionStore } from "./store.ts";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function fixture(version: number) {
	const entries: Record<string, unknown>[] = [
		{ type: "session", version, id: "session", timestamp: new Date(0).toISOString(), cwd: "/" },
	];
	let parentId: string | null = null;
	for (let turn = 0; turn < 100; turn += 1) {
		for (const role of ["user", "assistant"]) {
			const id = `${role}-${turn}`;
			entries.push({
				type: "message",
				id,
				parentId,
				timestamp: new Date(turn).toISOString(),
				message: { role, content: `日本語 ${turn}`, timestamp: turn },
			});
			parentId = id;
		}
		if (turn === 49) {
			entries.push({
				type: "compaction",
				id: "compact-old",
				parentId,
				timestamp: new Date(0).toISOString(),
				firstKeptEntryId: "user-40",
				summary: "old summary",
				tokensBefore: 100,
				systemMessage: { role: "system", content: "checkpoint", timestamp: 0 },
			});
			parentId = "compact-old";
		}
	}
	entries.push({
		type: "custom",
		id: "metadata",
		parentId,
		timestamp: new Date(0).toISOString(),
		data: { id: "nested" },
	});
	entries.push({
		type: "custom_message",
		id: "custom",
		parentId: "metadata",
		timestamp: new Date(0).toISOString(),
		customType: "notice",
		display: true,
		content: "notice",
	});
	entries.push({
		type: "branch_summary",
		id: "branch-summary",
		parentId: "custom",
		fromId: "assistant-20",
		timestamp: new Date(0).toISOString(),
		summary: "branch summary",
	});
	entries.push({
		type: "message",
		id: "hidden",
		parentId: "branch-summary",
		timestamp: new Date(0).toISOString(),
		message: { role: version === 2 ? "hookMessage" : "custom", display: false, content: "hidden" },
	});
	entries.push({
		type: "compaction",
		id: "compact",
		parentId: "hidden",
		timestamp: new Date(0).toISOString(),
		firstKeptEntryId: "user-90",
		summary: "summary",
		tokensBefore: 123,
		systemMessage: { role: "system", content: "system", timestamp: 0 },
	});
	entries.push({
		type: "message",
		id: "latest",
		parentId: "compact",
		timestamp: new Date(0).toISOString(),
		message: { role: "user", content: "latest", timestamp: 0 },
	});
	entries.push({
		type: "message",
		id: "fork",
		parentId: "assistant-20",
		timestamp: new Date(0).toISOString(),
		message: { role: "user", content: "fork", timestamp: 0 },
	});
	return entries;
}

async function transcript(entries: unknown[]) {
	const root = await mkdtemp(join(tmpdir(), "source-history-"));
	roots.push(root);
	const path = join(root, "session.jsonl");
	await writeFile(
		path,
		`${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n{"type":"message","id":"torn"`,
	);
	return path;
}

for (const version of [2, 3]) {
	test(`source pages agree with full projection for v${version}, both forks, custom entries, summaries and torn Unicode lines`, async () => {
		const path = await transcript(fixture(version));
		const store = new SessionStore();
		const reader = new SourceHistory();
		for (const leaf of ["latest", "fork", null]) {
			const full = await store.readHistory(path, leaf);
			const archive = await store.readCompactedHistory(path, leaf);
			for (const archived of [false, true]) {
				const messages = archived ? archive : full.messages;
				let before: number | undefined;
				const collected: typeof messages = [];
				do {
					const options = { limit: 3, ...(before !== undefined ? { before } : {}) };
					const page = archived
						? await store.readCompactedHistoryPage(path, options, leaf)
						: await reader.page(path, options, 3, false, leaf);
					expect(page).toEqual(
						pageByTurns(
							messages,
							archived ? archive.length : full.messages.length + full.skipped,
							options,
							3,
						),
					);
					collected.unshift(...page.messages);
					if (!page.hasOlder) break;
					before = page.messages[0]?.index;
				} while (before !== undefined);
				expect(collected).toEqual(messages);
			}
		}
	});
}

test("anchors resolve archived turns, checkpoint projection ordinals and alternate branches without changing the selected leaf", async () => {
	const path = await transcript(fixture(3));
	const store = new SessionStore();
	for (const [entryId, projection, compacted] of [
		["user-1", 0, true],
		["compact-old", 1, true],
		["compact", 1, false],
		["custom", 0, false],
		["fork", 0, false],
	] as const) {
		const anchor = HistoryAnchorSchema.parse({
			sessionId: "session",
			entryId,
			projection,
			...(entryId === "compact" ? { leafId: "latest" } : {}),
		});
		const result = await store.resolveHistoryAnchor(path, anchor, 2, "latest");
		expect(ResolvedHistoryAnchorSchema.safeParse(result).success).toBe(true);
		expect(result.compacted).toBe(compacted);
		expect(result.onSelectedBranch).toBe(entryId !== "fork");
		expect(result.page.messages.some((message) => result.messageIds.includes(message.id))).toBe(
			true,
		);
	}
	expect((await store.readHistory(path, "latest")).messages.at(-1)?.content).toEqual([
		{ type: "text", text: "latest" },
	]);
});

test("warm pages parse fewer payloads and invalidate after append and rewrite", async () => {
	const entries = fixture(3).slice(0, -1);
	const path = await transcript(entries);
	const reader = new SourceHistory();
	await reader.page(path, { limit: 2 }, 2, true, "latest");
	const cold = reader.parsedEntries;
	await reader.page(path, { before: 100, limit: 2 }, 2, true, "latest");
	expect(reader.parsedEntries).toBeLessThan(cold / 10);
	await appendFile(
		path,
		'\n{"type":"message","id":"append","parentId":"latest","timestamp":"1970-01-01T00:00:00.000Z","message":{"role":"user","content":"appended","timestamp":0}}\n',
	);
	const store = new SessionStore();
	const [page, full] = await Promise.all([
		reader.page(path, { limit: 2 }, 2, false),
		store.readHistory(path),
	]);
	expect(page).toEqual(
		pageByTurns(full.messages, full.messages.length + full.skipped, { limit: 2 }, 2),
	);
	await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	expect((await reader.page(path, { limit: 2 }, 2, false)).messages.at(-1)?.content).toEqual([
		{ type: "text", text: "latest" },
	]);
});

test("a concurrent append returns an exact snapshot or an explicit stale cursor", async () => {
	const path = await transcript(fixture(3).slice(0, -1));
	const reader = new SourceHistory();
	const store = new SessionStore();
	const before = await reader.page(path, { limit: 2 }, 2, false);
	const pending = reader.page(path, { limit: 2 }, 2, false).then(
		(page) => ({ page }),
		(error: unknown) => ({ error }),
	);
	await appendFile(
		path,
		'\n{"type":"message","id":"append","parentId":"latest","timestamp":"1970-01-01T00:00:00.000Z","message":{"role":"user","content":"appended","timestamp":0}}\n',
	);
	const result = await pending;
	if ("error" in result) {
		if (!(result.error instanceof MicaError)) throw result.error;
		expect(result.error.code).toBe("stale_cursor");
	} else {
		const full = await store.readHistory(path);
		const after = pageByTurns(full.messages, full.messages.length + full.skipped, { limit: 2 }, 2);
		expect([before, after]).toContainEqual(result.page);
	}
	const full = await store.readHistory(path);
	expect(await reader.page(path, { limit: 2 }, 2, false)).toEqual(
		pageByTurns(full.messages, full.messages.length + full.skipped, { limit: 2 }, 2),
	);
});

test("v1 read-only migration retains stable canonical anchors between cold readers", async () => {
	const original = fixture(1).slice(0, -1);
	const entries = original.map(({ id, parentId, firstKeptEntryId, ...entry }, index) => ({
		...entry,
		...(index === 0 ? { id: "session" } : {}),
		...(entry.type === "compaction"
			? {
					firstKeptEntryIndex: original.findIndex((candidate) => candidate.id === firstKeptEntryId),
				}
			: {}),
	}));
	const path = await transcript(entries);
	const left = new SessionStore();
	const right = new SessionStore();
	const anchor = HistoryAnchorSchema.parse({
		sessionId: "session",
		entryId: (await readEntries(path))[3]?.id,
		projection: 0,
	});
	expect(await left.resolveHistoryAnchor(path, anchor)).toEqual(
		await right.resolveHistoryAnchor(path, anchor),
	);
	const full = await right.readHistory(path);
	expect(await left.readHistoryPage(path, { limit: 2 })).toEqual(
		pageByTurns(full.messages, full.messages.length + full.skipped, { limit: 2 }, 2),
	);
	const archive = await right.readCompactedHistory(path);
	expect(await left.readCompactedHistoryPage(path, { limit: 2 })).toEqual(
		pageByTurns(archive, archive.length, { limit: 2 }, 2),
	);
	await writeFile(
		path,
		`${entries
			.map((entry) => JSON.stringify(entry))
			.join("\n")
			.replace("日本語 1", "changed 1")}\n`,
	);
	await expect(left.resolveHistoryAnchor(path, anchor)).rejects.toThrow("does not map");
});

test("worker requests preserve the selected compacted branch and canonical anchor", async () => {
	const path = await transcript(fixture(3));
	const direct = new SessionStore();
	const worker = new SessionStore({ readInWorker: true });
	try {
		for (const leafId of ["latest", "fork", null]) {
			expect(await worker.readCompactedHistoryPage(path, { limit: 2 }, leafId)).toEqual(
				await direct.readCompactedHistoryPage(path, { limit: 2 }, leafId),
			);
		}
		const anchor = { sessionId: "session", entryId: "user-1", projection: 0, leafId: "latest" };
		expect(await worker.resolveHistoryAnchor(path, anchor, 2, "fork")).toEqual(
			await direct.resolveHistoryAnchor(path, anchor, 2, "fork"),
		);
	} finally {
		worker.close();
	}
});

test("missing explicit leaves fail instead of projecting the newest branch", async () => {
	const path = await transcript(fixture(3));
	await expect(
		new SourceHistory().resolve(path, {
			sessionId: "session",
			entryId: "fork",
			projection: 0,
			leafId: "missing",
		}),
	).rejects.toThrow("history leaf does not exist");
});

test("resolution rejects a rewrite between locating the source and loading its window", async () => {
	const entries = fixture(3);
	const path = await transcript(entries);
	class RewritingHistory extends SourceHistory {
		override async readPage(...args: Parameters<SourceHistory["readPage"]>) {
			await writeFile(
				path,
				entries
					.map((entry) => JSON.stringify(entry))
					.join("\n")
					.replace("日本語 1", "rewritten 1"),
			);
			return super.readPage(...args);
		}
	}
	await expect(
		new RewritingHistory().resolve(
			path,
			{ sessionId: "session", entryId: "user-1", projection: 0 },
			2,
			"latest",
		),
	).rejects.toMatchObject({ code: "stale_cursor" });
});

test("branch/version continuation pages both directions without selecting its leaf", async () => {
	const path = await transcript(fixture(3));
	const store = new SessionStore({ readInWorker: true });
	try {
		const resolved = await store.resolveHistoryAnchor(
			path,
			{ sessionId: "session", entryId: "user-50", projection: 0, leafId: "latest" },
			2,
			"fork",
		);
		expect(resolved.onSelectedBranch).toBe(false);
		const older = await store.readCompactedHistoryPage(
			path,
			{ cursor: resolved.page.cursor, before: resolved.page.messages[0]?.index, limit: 2 },
			"fork",
		);
		const newer = await store.readCompactedHistoryPage(
			path,
			{ cursor: resolved.page.cursor, after: resolved.page.messages.at(-1)?.index, limit: 2 },
			"fork",
		);
		expect(older.messages.at(-1)?.index).toBeLessThan(Number(resolved.page.messages[0]?.index));
		expect(newer.messages[0]?.index).toBeGreaterThan(Number(resolved.page.messages.at(-1)?.index));
		for (const page of [older, newer]) {
			const window = ResolvedHistoryAnchorSchema.shape.page.parse(page);
			expect(window.anchors.map((item) => item.messageId)).toEqual(
				page.messages.map((message) => message.id),
			);
			for (const item of window.anchors)
				expect(
					(await store.resolveHistoryAnchor(path, item.anchor, 1, "fork")).messageIds,
				).toContain(item.messageId);
		}
		expect((await store.readHistory(path, "fork")).messages.at(-1)?.content).toEqual([
			{ type: "text", text: "fork" },
		]);
		const active = await store.resolveHistoryAnchor(
			path,
			{ sessionId: "session", entryId: "fork", projection: 0 },
			1,
			"latest",
		);
		expect(active.page.cursor.compacted).toBe(false);
		const activeOlder = await store.readCompactedHistoryPage(
			path,
			{ cursor: active.page.cursor, before: active.page.messages[0]?.index, limit: 1 },
			"latest",
		);
		expect(activeOlder.messages.length).toBeGreaterThan(0);
		expect(activeOlder.messages.every((message) => message.id.startsWith("msg:"))).toBe(true);
		expect((await store.readHistory(path, "latest")).messages.at(-1)?.content).toEqual([
			{ type: "text", text: "latest" },
		]);
		await appendFile(path, "\n ");
		await expect(
			store.readCompactedHistoryPage(path, { cursor: resolved.page.cursor }),
		).rejects.toMatchObject({ code: "stale_cursor" });
	} finally {
		store.close();
	}
});

test("a rewrite that removes the cursor's leaf reports a stale cursor", async () => {
	const path = await transcript(fixture(3));
	const store = new SessionStore({ readInWorker: true });
	try {
		const resolved = await store.resolveHistoryAnchor(
			path,
			{ sessionId: "session", entryId: "fork", projection: 0 },
			1,
			"latest",
		);
		const kept = (await readFile(path, "utf8"))
			.split("\n")
			.filter((line) => !line.includes('"id":"latest"'));
		await writeFile(path, kept.join("\n"));
		await expect(
			store.readCompactedHistoryPage(path, { cursor: resolved.page.cursor }),
		).rejects.toMatchObject({ code: "stale_cursor" });
	} finally {
		store.close();
	}
});

test("retained byte pressure evicts indexes and oversized indexes are not cached", async () => {
	const first = await transcript(fixture(3));
	const second = await transcript(fixture(3));
	const sizing = new SourceHistory();
	const size = (await sizing.index(first, "latest")).retainedBytes;
	const reader = new SourceHistory(size + 1);
	await reader.index(first, "latest");
	await reader.index(first, "latest");
	expect(reader.parsedEntries).toBe(0);
	await reader.index(second, "latest");
	await reader.index(first, "latest");
	expect(reader.parsedEntries).toBeGreaterThan(100);
	const oversized = new SourceHistory(size - 1);
	await oversized.index(first, "latest");
	await oversized.index(first, "latest");
	expect(oversized.parsedEntries).toBeGreaterThan(100);
});

test("cold indexing retains valid entries with type after the scanner probe", async () => {
	const entries = fixture(3).slice(0, -1);
	entries.push({
		padding: "x".repeat(600),
		type: "custom_message",
		id: "late-type",
		parentId: "latest",
		timestamp: new Date(0).toISOString(),
		customType: "notice",
		display: true,
		content: "late type",
	});
	const path = await transcript(entries);
	const reader = new SourceHistory();
	const entriesRead = (await readEntries(path)).filter((entry) => entry.type !== "session");
	const full = toChatMessages(
		withCompactionDetails(recordedMessages(buildContextEntries(entriesRead)), entriesRead),
	);
	expect(await reader.page(path, { limit: 2 }, 2, false)).toEqual(
		pageByTurns(full.messages, full.messages.length + full.skipped, { limit: 2 }, 2),
	);
	expect(
		(
			await reader.resolve(path, { sessionId: "session", entryId: "late-type", projection: 0 })
		).page.messages.at(-1)?.content,
	).toEqual([{ type: "text", text: "late type" }]);
});
