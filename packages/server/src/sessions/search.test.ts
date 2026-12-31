import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TranscriptSearchResultSchema } from "@mica/protocol";
import { escapeSearchQuery, type SearchSession, TranscriptSearch } from "./search.ts";
import { TranscriptSearchIndex } from "./search-index.ts";
import { SessionStore } from "./store.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function header(id = "session") {
	return {
		type: "session",
		version: 3,
		id,
		timestamp: "2026-01-01T00:00:00.000Z",
		cwd: "/project",
	};
}
function message(id: string, text: string, parentId: string | null = null) {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text }], timestamp: 0 },
	};
}
function lines(entries: unknown[]) {
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}
async function fixture(entries: unknown[]) {
	const root = await mkdtemp(join(tmpdir(), "mica-search-"));
	const path = join(root, "sessions", "project", "session.jsonl");
	await Bun.write(path, lines(entries));
	let sessions: SearchSession[] = [{ id: "session", path }];
	const search = new TranscriptSearch(join(root, "search.sqlite"), async () => sessions);
	cleanups.push(async () => {
		await search.close();
		await rm(root, { recursive: true, force: true });
	});
	await search.refresh();
	return {
		root,
		path,
		search,
		setSessions: (next: SearchSession[]) => {
			sessions = next;
		},
	};
}

test("FTS queries escape operators and punctuation instead of executing MATCH syntax", async () => {
	const { search } = await fixture([
		header(),
		message("a", "Decision retry database corruption"),
		message("b", "Only other words"),
	]);
	expect(escapeSearchQuery('retry OR "database"')).toBe('"retry" AND "OR" AND """database"""');
	for (const query of ['"', "NEAR(", "retry OR other", "text:retry", "*", "-retry"]) {
		const result = await search.query({ query });
		expect(result.state.status).toBe("idle");
	}
	expect((await search.query({ query: "retry OR other" })).hits).toHaveLength(0);
	expect((await search.query({ query: "database corruption" })).hits[0]?.anchor).toEqual({
		sessionId: "session",
		entryId: "a",
		projection: 0,
	});
});

test("append is incremental, a growing rewrite rebuilds, and disk restart retains the index", async () => {
	const { path, search, root } = await fixture([header(), message("a", "originaldecision")]);
	await appendFile(path, lines([message("b", "older error fixed café", "a")]));
	await search.refresh();
	expect(search.parsedEntries).toBe(1);
	expect((await search.query({ query: "error" })).hits).toHaveLength(1);
	const previousSize = Bun.file(path).size;
	await Bun.write(path, lines([header(), message("c", "rewritten decision ".repeat(100))]));
	expect(Bun.file(path).size).toBeGreaterThan(previousSize);
	await search.refresh();
	expect((await search.query({ query: "originaldecision" })).hits).toHaveLength(0);
	expect((await search.query({ query: "rewritten" })).hits).toHaveLength(1);
	const reopened = new TranscriptSearch(join(root, "search.sqlite"), async () => [
		{ id: "session", path },
	]);
	await reopened.refresh();
	expect((await reopened.query({ query: "rewritten" })).hits).toHaveLength(1);
	await reopened.close();
});

test("bounded pagination rejects stale cursors and removed roots remove rows", async () => {
	const { search, setSessions, path } = await fixture([
		header(),
		...Array.from({ length: 4 }, (_, i) => message(`m${i}`, "searchable decision")),
	]);
	const first = await search.query({ query: "decision", sessionId: "session", limit: 2 });
	expect(first.hits).toHaveLength(2);
	const second = await search.query({
		query: "decision",
		sessionId: "session",
		limit: 2,
		cursor: first.cursor ?? undefined,
	});
	expect(second.hits).toHaveLength(2);
	expect(second.cursor).toBeNull();
	await appendFile(path, lines([message("new", "decision added")]));
	await search.refresh();
	const stale = await search
		.query({ query: "decision", sessionId: "session", cursor: first.cursor ?? undefined })
		.catch((error: Error) => error);
	expect(stale).toBeInstanceOf(Error);
	expect((stale as Error).message).toContain("Search index changed");
	setSessions([]);
	await search.refresh();
	expect((await search.query({ query: "decision" })).hits).toHaveLength(0);
});

test("store roots deduplicate imported sessions and deletion removes indexed rows", async () => {
	const { root, path } = await fixture([header(), message("a", "historical import decision")]);
	const store = new SessionStore({
		sessionsRoot: join(root, "writable"),
		extraRoots: [join(root, "sessions")],
		searchIndexPath: join(root, "store.sqlite"),
	});
	cleanups.push(async () => store.close());
	const imported = await store.importForContinuation(path);
	const listed = await store.list();
	expect(listed.sessions).toHaveLength(1);
	expect(listed.sessions[0]?.path).toBe(imported);
	const search = new TranscriptSearch(
		join(root, "dedup.sqlite"),
		async () => (await store.list()).sessions,
	);
	cleanups.push(() => search.close());
	await search.refresh();
	expect((await search.query({ query: "decision" })).hits).toHaveLength(1);
	await rm(imported);
	await rm(path);
	await search.removeSession("session");
	expect((await search.query({ query: "decision" })).hits).toHaveLength(0);
	await search.refresh();
	expect((await search.query({ query: "decision" })).hits).toHaveLength(0);
});

test("compaction summaries, archived entries, branch anchors and stale targets", async () => {
	const { path, search, root } = await fixture([
		header(),
		message("old", "legacy decision"),
		message("branch", "abandoned error", "old"),
		message("chosen", "selected decision", "old"),
		{
			type: "compaction",
			id: "compact",
			parentId: "chosen",
			timestamp: "2026-01-01T00:00:01.000Z",
			summary: "database summary decision",
			firstKeptEntryId: "chosen",
			tokensBefore: 100,
		},
	]);
	const store = new SessionStore({ sessionsRoot: join(root, "sessions") });
	cleanups.push(async () => store.close());
	const archived = (await search.query({ query: "legacy" })).hits[0];
	const branch = (await search.query({ query: "abandoned" })).hits[0];
	if (!archived || !branch) throw new Error("Expected archived and branch hits");
	const resolved = await store.resolveHistoryAnchor(path, archived.anchor);
	expect(resolved.compacted).toBe(true);
	expect((await store.resolveHistoryAnchor(path, branch.anchor)).onSelectedBranch).toBe(false);
	expect((await store.resolveHistoryAnchor(path, branch.anchor)).leafId).toBe("branch");
	expect((await search.query({ query: "summary" })).hits).toHaveLength(1);
	await Bun.write(path, lines([header(), message("gone", "replacement")]));
	await expect(store.resolveHistoryAnchor(path, archived.anchor)).rejects.toThrow();
});

test("image payloads are not searchable and partial appended lines are retried", async () => {
	const entry = message("a", "plain text");
	const { path, search } = await fixture([
		header(),
		{
			...entry,
			message: {
				...entry.message,
				content: [
					...entry.message.content,
					{ type: "image", mimeType: "image/png", data: "secretbinarypayload" },
				],
			},
		},
	]);
	expect((await search.query({ query: "secretbinarypayload" })).hits).toHaveLength(0);
	const appended = JSON.stringify(message("b", "partial decision", "a"));
	await appendFile(path, appended.slice(0, 20));
	await search.refresh();
	await appendFile(path, `${appended.slice(20)}\n`);
	await search.refresh();
	expect((await search.query({ query: "partial" })).hits).toHaveLength(1);
});

test("indexing and errors are explicit and incomplete rows are not queryable", async () => {
	const { root } = await fixture([header()]);
	let release: (sessions: SearchSession[]) => void = () => {};
	const search = new TranscriptSearch(
		join(root, "progress.sqlite"),
		() =>
			new Promise((resolve) => {
				release = resolve;
			}),
	);
	const refresh = search.refresh();
	await search.query({ query: "decision" });
	expect(search.state.status).toBe("indexing");
	const updating = await search
		.query({ query: "decision", cursor: { version: 0, after: 0 } })
		.catch((error: Error) => error);
	expect(updating).toBeInstanceOf(Error);
	expect((updating as Error).message).toContain("Search index is updating");
	release([]);
	await refresh;
	expect(search.state.status).toBe("idle");
	await search.close();
	const failure = new TranscriptSearch(join(root, "failure.sqlite"), async () => {
		throw new Error("root unavailable");
	});
	await failure.refresh();
	expect(await failure.query({ query: "decision" })).toEqual({
		state: { status: "error", message: "root unavailable" },
		hits: [],
		cursor: null,
	});
	await failure.close();
});

test("user text is complete, tool text is bounded, and snippets stay bounded", async () => {
	const padding = "padding ".repeat(5000);
	const { search } = await fixture([
		header(),
		message("user", `${padding} usertaildecision`),
		{
			type: "message",
			id: "tool",
			parentId: "user",
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "read",
				content: [{ type: "text", text: `visibleerror ${padding} tooltaildecision` }],
				isError: true,
				timestamp: 0,
			},
		},
	]);
	expect((await search.query({ query: "usertaildecision" })).hits).toHaveLength(1);
	expect((await search.query({ query: "tooltaildecision" })).hits).toHaveLength(0);
	const tool = (await search.query({ query: "visibleerror" })).hits[0];
	expect(tool?.anchor.entryId).toBe("tool");
	expect(tool?.snippet.length).toBeLessThanOrEqual(512);
});

for (const version of [1, 2]) {
	test(`v${version} search anchors resolve through canonical read-only migration`, async () => {
		const entry = message("old", "migrationneedle");
		const historical =
			version === 1
				? { type: entry.type, timestamp: entry.timestamp, message: entry.message }
				: {
						...entry,
						message: { ...entry.message, role: "hookMessage", customType: "hook", display: true },
					};
		const { path, search, root } = await fixture([{ ...header(), version }, historical]);
		const before = await Bun.file(path).text();
		const result = await search.query({ query: "migrationneedle" });
		expect(TranscriptSearchResultSchema.safeParse(result).success).toBe(true);
		const hit = result.hits[0];
		expect(hit).toBeDefined();
		if (!hit) throw new Error("Expected migrated hit");
		if (version === 1) expect(hit.anchor.entryId).toStartWith("legacy:");
		const store = new SessionStore({ sessionsRoot: join(root, "sessions") });
		cleanups.push(async () => store.close());
		const resolved = await store.resolveHistoryAnchor(path, hit.anchor);
		expect(resolved.messageIds).toHaveLength(1);
		expect(resolved.page.messages.some((message) => resolved.messageIds.includes(message.id))).toBe(
			true,
		);
		expect(await Bun.file(path).text()).toBe(before);
	});
}

test("transcript parsing and FTS indexing run in a worker while the main loop stays responsive", async () => {
	const NativeWorker = globalThis.Worker;
	const workers: string[] = [];
	globalThis.Worker = class extends NativeWorker {
		constructor(url: string | URL, options?: WorkerOptions) {
			workers.push(String(url));
			super(url, options);
		}
	};
	let ticks = 0;
	const timer = setInterval(() => {
		ticks += 1;
	}, 1);
	try {
		const { search } = await fixture([
			header(),
			...Array.from({ length: 1500 }, (_, i) => message(`m${i}`, "workerneedle ".repeat(100))),
		]);
		expect(workers.some((url) => url.endsWith("/search-worker.ts"))).toBe(true);
		expect(ticks).toBeGreaterThan(1);
		expect((await search.query({ query: "workerneedle", limit: 1 })).hits).toHaveLength(1);
	} finally {
		clearInterval(timer);
		globalThis.Worker = NativeWorker;
	}
});

test("an append during indexing retains old rows, serves other sessions and retries only unfinished work", async () => {
	const { search, path, root, setSessions } = await fixture([
		header(),
		message("old", "baseline decision"),
	]);
	const other = join(root, "other.jsonl");
	await Bun.write(other, lines([header("other"), message("other-message", "otherdecision")]));
	setSessions([
		{ id: "session", path },
		{ id: "other", path: other },
	]);
	await search.refresh();
	await appendFile(
		path,
		lines(
			Array.from({ length: 4000 }, (_, i) =>
				message(`g${i}`, "growingdecision ".repeat(100), "old"),
			),
		),
	);
	let append: Promise<void> | undefined;
	const timer = setInterval(() => {
		if (append || search.parsedEntries <= 10) return;
		append = appendFile(path, lines([message("late", "lateappenddecision", "old")]));
	}, 1);
	try {
		await search.refresh();
		expect(append).toBeDefined();
		await append;
		expect(search.state.status).toBe("idle");
		expect((await search.query({ query: "baseline" })).hits).toHaveLength(1);
		expect((await search.query({ query: "otherdecision" })).hits).toHaveLength(1);
		expect((await search.query({ query: "growingdecision" })).hits).toHaveLength(1);
		await search.refresh();
		expect(search.state.status).toBe("idle");
		expect((await search.query({ query: "lateappenddecision" })).hits).toHaveLength(1);
		expect((await search.query({ query: "growingdecision", limit: 50 })).hits).toHaveLength(1);
		expect(search.parsedEntries).toBe(1);
	} finally {
		clearInterval(timer);
	}
}, 15_000);

test("store search refreshes before querying live appends", async () => {
	const { root, path } = await fixture([header(), message("first", "baseline")]);
	const store = new SessionStore({ sessionsRoot: join(root, "sessions") });
	cleanups.push(async () => store.close());
	await store.searchTranscripts({ query: "baseline" });
	await appendFile(path, lines([message("appended", "click counter", "first")]));
	expect((await store.searchTranscripts({ query: "click counter" })).hits).toHaveLength(1);
});

test("store search refreshes before querying newly created sessions", async () => {
	const { root } = await fixture([header(), message("first", "baseline")]);
	const store = new SessionStore({ sessionsRoot: join(root, "sessions") });
	cleanups.push(async () => store.close());
	await store.searchTranscripts({ query: "baseline" });
	await Bun.write(
		join(root, "sessions", "project", "new.jsonl"),
		lines([header("new"), message("new-message", "newsessionneedle")]),
	);
	expect((await store.searchTranscripts({ query: "newsessionneedle" })).hits).toHaveLength(1);
});

test("search groups sessions by their best ranked hit and pages individual matches", async () => {
	const tool = {
		...message("tool", ""),
		message: {
			role: "toolResult",
			toolCallId: "read",
			toolName: "read",
			content: [{ type: "text", text: "rankingneedle ".repeat(100) }],
			isError: false,
			timestamp: 0,
		},
	};
	const { search, root, path, setSessions } = await fixture([
		header(),
		tool,
		message("weak", `rankingneedle ${"unrelated ".repeat(100)}`),
		message("best", "rankingneedle"),
	]);
	const other = join(root, "other.jsonl");
	await Bun.write(other, lines([header("other"), tool]));
	setSessions([
		{ id: "session", path },
		{ id: "other", path: other },
	]);
	await search.refresh();
	const grouped = await search.query({ query: "rankingneedle", limit: 1 });
	expect(grouped.hits.map((hit) => [hit.anchor.entryId, hit.matchCount, hit.role])).toEqual([
		["best", 3, "user"],
	]);
	const next = await search.query({
		query: "rankingneedle",
		limit: 1,
		cursor: grouped.cursor ?? undefined,
	});
	expect(next.hits[0]?.anchor.sessionId).toBe("other");
	expect(next.hits[0]?.role).toBe("toolResult");
	expect(next.cursor).toBeNull();
	const individual = await search.query({ query: "rankingneedle", sessionId: "session", limit: 2 });
	expect(individual.hits.map((hit) => hit.anchor.entryId)).toEqual(["best", "weak"]);
	const more = await search.query({
		query: "rankingneedle",
		sessionId: "session",
		limit: 2,
		cursor: individual.cursor ?? undefined,
	});
	expect(more.hits.map((hit) => hit.anchor.entryId)).toEqual(["tool"]);
	expect(more.cursor).toBeNull();
});

test("Chat search projects visible text and migrates only old Chat cache entries", async () => {
	const entries = [
		header(),
		message("user", "sharedneedle visible question"),
		{
			...message("assistant", ""),
			message: {
				role: "assistant",
				timestamp: 0,
				content: [
					{ type: "text", text: "sharedneedle visible answer" },
					{ type: "thinking", thinking: "sharedneedle reasoningsecret" },
				],
			},
		},
		{
			...message("tool", ""),
			message: {
				role: "toolResult",
				toolCallId: "call",
				toolName: "read",
				timestamp: 0,
				isError: false,
				content: [{ type: "text", text: "sharedneedle toolsecret" }],
			},
		},
		{
			type: "compaction",
			id: "compact",
			parentId: "tool",
			timestamp: "2026-01-01T00:00:00.000Z",
			summary: "sharedneedle customsecret",
			firstKeptEntryId: "user",
			tokensBefore: 100,
		},
		{
			...message("error", ""),
			message: {
				role: "assistant",
				timestamp: 0,
				content: [],
				errorMessage: "providerfailure",
				stopReason: "error",
			},
		},
	];
	const { root, path, search, setSessions } = await fixture(entries);
	const codePath = join(root, "code.jsonl");
	await Bun.write(codePath, lines(entries));
	setSessions([
		{ id: "session", path },
		{ id: "code", path: codePath },
	]);
	await search.refresh();
	expect((await search.query({ query: "reasoningsecret" })).hits).toHaveLength(2);
	await search.close();
	const db = new Database(join(root, "search.sqlite"));
	db.run("ALTER TABLE files DROP COLUMN experience");
	db.close();
	const migrated = new TranscriptSearch(join(root, "search.sqlite"), async () => [
		{ id: "session", path, experience: "chat" },
		{ id: "code", path: codePath },
	]);
	cleanups.push(() => migrated.close());
	await migrated.refresh();
	expect(migrated.state.status).toBe("idle");
	expect(migrated.parsedEntries).toBe(entries.length);
	for (const query of ["reasoningsecret", "toolsecret", "customsecret"]) {
		expect((await migrated.query({ query, sessionId: "session" })).hits).toHaveLength(0);
		expect((await migrated.query({ query, sessionId: "code" })).hits).toHaveLength(1);
	}
	const grouped = await migrated.query({ query: "sharedneedle" });
	expect(grouped.hits.find((hit) => hit.anchor.sessionId === "session")?.matchCount).toBe(2);
	const first = await migrated.query({ query: "sharedneedle", sessionId: "session", limit: 1 });
	expect(first.hits).toHaveLength(1);
	const second = await migrated.query({
		query: "sharedneedle",
		sessionId: "session",
		limit: 1,
		cursor: first.cursor ?? undefined,
	});
	expect(second.hits).toHaveLength(1);
	expect(second.cursor).toBeNull();
	for (const hit of [...first.hits, ...second.hits]) {
		expect(hit.snippet).toContain("visible");
		expect(hit.snippet).not.toContain("secret");
	}
	expect(
		(await migrated.query({ query: "providerfailure", sessionId: "session" })).hits,
	).toHaveLength(1);
	await migrated.refresh();
	expect(migrated.parsedEntries).toBe(0);
});

test("profile migration unpublishes old Chat hits before yielding to file indexing", async () => {
	const { root, path, search, setSessions } = await fixture([
		header(),
		{
			...message("hidden", ""),
			message: {
				role: "assistant",
				timestamp: 0,
				content: [{ type: "thinking", thinking: "oldreasoningsecret" }],
			},
		},
	]);
	const codePath = join(root, "code.jsonl");
	await Bun.write(codePath, lines([header("code"), message("code", "codecachehit")]));
	setSessions([
		{ id: "session", path },
		{ id: "code", path: codePath },
	]);
	await search.refresh();
	await search.close();
	const index = new TranscriptSearchIndex(join(root, "search.sqlite"), async () => [
		{ id: "code", path: codePath },
		{ id: "session", path, experience: "chat" },
	]);
	cleanups.push(() => index.close());
	let signal = () => {};
	const paused = new Promise<void>((resolve) => {
		signal = resolve;
	});
	let resume = () => {};
	const timer = globalThis.setTimeout;
	const pause = spyOn(globalThis, "setTimeout").mockImplementationOnce(((
		handler: () => void,
		delay?: number,
	) => {
		resume = handler;
		signal();
		return timer(() => {}, delay);
	}) as typeof timer);
	const refresh = index.refresh();
	try {
		await paused;
		pause.mockRestore();
		expect(index.state.status).toBe("indexing");
		expect((await index.query({ query: "oldreasoningsecret" })).hits).toHaveLength(0);
		expect((await index.query({ query: "codecachehit" })).hits).toHaveLength(1);
	} finally {
		pause.mockRestore();
		resume();
		await refresh;
	}
});

test("cached search waits for initial metadata validation without waiting for a delayed list", async () => {
	const { root, path, search, setSessions } = await fixture([
		header(),
		{
			...message("hidden", ""),
			message: {
				role: "assistant",
				timestamp: 0,
				content: [{ type: "thinking", thinking: "legacyreasoningsecret" }],
			},
		},
	]);
	const codePath = join(root, "code.jsonl");
	await Bun.write(codePath, lines([header("code"), message("code", "codecachehit")]));
	setSessions([
		{ id: "session", path },
		{ id: "code", path: codePath },
	]);
	await search.refresh();
	await search.close();
	const db = new Database(join(root, "search.sqlite"));
	db.run("ALTER TABLE files DROP COLUMN experience");
	db.close();
	let release = (_sessions: SearchSession[]) => {};
	const metadata = new Promise<SearchSession[]>((resolve) => {
		release = resolve;
	});
	const reopened = new TranscriptSearch(join(root, "search.sqlite"), () => metadata);
	cleanups.push(() => reopened.close());
	const before = await reopened.query({ query: "legacyreasoningsecret" });
	expect(before).toEqual({
		state: { status: "indexing", completed: 0, total: 0 },
		hits: [],
		cursor: null,
	});
	const refresh = reopened.refresh();
	try {
		for (const query of ["legacyreasoningsecret", "codecachehit"]) {
			const waiting = await reopened.query({ query });
			expect(waiting.state.status).toBe("indexing");
			expect(waiting.hits).toHaveLength(0);
			expect(waiting.cursor).toBeNull();
		}
	} finally {
		release([
			{ id: "code", path: codePath },
			{ id: "session", path, experience: "chat" },
		]);
		await refresh;
	}
	expect((await reopened.query({ query: "legacyreasoningsecret" })).hits).toHaveLength(0);
	expect((await reopened.query({ query: "codecachehit" })).hits).toHaveLength(1);
	expect(reopened.parsedEntries).toBe(2);
});
