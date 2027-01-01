import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UiPreferencesStore } from "./store.ts";

describe("UiPreferencesStore", () => {
	test("reads a missing file as empty", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		try {
			const store = new UiPreferencesStore(join(root, "mica", "ui.json"));
			expect(store.hiddenModels()).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("reads invalid JSON as empty", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			await mkdir(join(root, "mica"), { recursive: true });
			await writeFile(path, "not json");
			expect(new UiPreferencesStore(path).hiddenModels()).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("reads a wrong-shaped value as empty", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			await mkdir(join(root, "mica"), { recursive: true });
			await writeFile(path, JSON.stringify({ hiddenModels: "not an array" }));
			expect(new UiPreferencesStore(path).hiddenModels()).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("writes and reads back hidden models", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await expect(store.setHiddenModels(["anthropic/claude-sonnet-5"])).resolves.toEqual([
				"anthropic/claude-sonnet-5",
			]);
			expect(store.hiddenModels()).toEqual(["anthropic/claude-sonnet-5"]);
			expect(new UiPreferencesStore(path).hiddenModels()).toEqual(["anthropic/claude-sonnet-5"]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	test("writes and reads shared archived sessions", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await store.setHiddenModels(["anthropic/claude-sonnet-5"]);
			await expect(store.setSessionArchived("session-1", true)).resolves.toBe(true);
			expect(store.archivedSessionIds()).toEqual(["session-1"]);

			const restored = new UiPreferencesStore(path);
			expect(restored.hiddenModels()).toEqual(["anthropic/claude-sonnet-5"]);
			expect(restored.archivedSessionIds()).toEqual(["session-1"]);

			await expect(restored.setSessionArchived("session-1", false)).resolves.toBe(false);
			expect(new UiPreferencesStore(path).archivedSessionIds()).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("persists unseen results and removes them when viewed", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await store.setUnseenSessionResult("session-1", "finished");
			expect(store.unseenSessionResults()).toEqual({ "session-1": "finished" });

			const restored = new UiPreferencesStore(path);
			expect(restored.unseenSessionResults()).toEqual({ "session-1": "finished" });
			await expect(restored.markSessionViewed("session-1")).resolves.toBe(true);
			await expect(restored.markSessionViewed("session-1")).resolves.toBe(false);
			expect(new UiPreferencesStore(path).unseenSessionResults()).toEqual({});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
	test("serializes concurrent preference writes", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await Promise.all([
				store.setHiddenModels(["anthropic/claude-sonnet-5"]),
				store.setSessionArchived("session-1", true),
				store.setSessionArchived("session-2", true),
				store.setSessionLeaf("session-1", "entry-7"),
				store.setUnseenSessionResult("session-1", "finished"),
			]);

			const restored = new UiPreferencesStore(path);
			expect(restored.hiddenModels()).toEqual(["anthropic/claude-sonnet-5"]);
			expect(restored.archivedSessionIds()).toEqual(["session-1", "session-2"]);
			expect(restored.sessionLeaf("session-1")).toBe("entry-7");
			expect(restored.unseenSessionResults()).toEqual({ "session-1": "finished" });
			await restored.markSessionViewed("session-1");
			const viewed = new UiPreferencesStore(path);
			expect(viewed.sessionLeaf("session-1")).toBe("entry-7");
			expect(viewed.unseenSessionResults()).toEqual({});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("keeps failed writes out of memory and later files", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await mkdir(path, { recursive: true });
			await expect(store.setSessionArchived("session-1", true)).rejects.toThrow();
			expect(store.archivedSessionIds()).toEqual([]);

			await rm(path, { recursive: true, force: true });
			await store.setHiddenModels(["anthropic/claude-sonnet-5"]);
			expect(new UiPreferencesStore(path).archivedSessionIds()).toEqual([]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("normalises duplicates and blank entries before writing", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await store.setHiddenModels([
				"  openai/gpt-5.6 ",
				"",
				"anthropic/claude-sonnet-5",
				"openai/gpt-5.6",
				"   ",
			]);
			expect(store.hiddenModels()).toEqual(["anthropic/claude-sonnet-5", "openai/gpt-5.6"]);
			expect(new UiPreferencesStore(path).hiddenModels()).toEqual([
				"anthropic/claude-sonnet-5",
				"openai/gpt-5.6",
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	/*
	 * The point of storing this at all. A branch or a revert moves which entry a session
	 * reads, and that move appends nothing to the session file, so nothing else on disk
	 * records it.
	 */
	test("a stored leaf outlives the store that wrote it", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			expect(store.sessionLeaf("s1")).toBeUndefined();
			await store.setSessionLeaf("s1", "entry-7");

			expect(new UiPreferencesStore(path).sessionLeaf("s1")).toBe("entry-7");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("forgets a leaf without disturbing another session", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await store.setSessionLeaf("s1", "entry-7");
			await store.setSessionLeaf("s2", "entry-9");
			void store.setSessionLeaf("s1", undefined);
			expect(store.sessionLeaf("s1")).toBeUndefined();
			await store.flush();

			const reread = new UiPreferencesStore(path);
			expect(reread.sessionLeaf("s1")).toBeUndefined();
			expect(reread.sessionLeaf("s2")).toBe("entry-9");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("keeps the hidden models and archives a leaf is written beside", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			const store = new UiPreferencesStore(path);
			await store.setHiddenModels(["anthropic/claude-sonnet-5"]);
			await store.setSessionArchived("s2", true);
			await store.setSessionLeaf("s1", "entry-7");

			const reread = new UiPreferencesStore(path);
			expect(reread.hiddenModels()).toEqual(["anthropic/claude-sonnet-5"]);
			expect(reread.archivedSessionIds()).toEqual(["s2"]);
			expect(reread.sessionLeaf("s1")).toBe("entry-7");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("reads a wrong-shaped leaf map as no leaves at all", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
		const path = join(root, "mica", "ui.json");
		try {
			await mkdir(join(root, "mica"), { recursive: true });
			await writeFile(path, JSON.stringify({ sessionLeaves: { s1: 7, s2: "entry-9" } }));

			const store = new UiPreferencesStore(path);
			expect(store.sessionLeaf("s1")).toBeUndefined();
			expect(store.sessionLeaf("s2")).toBe("entry-9");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

test("approval gate persists across reload and deleted sessions are cleaned up", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
	const path = join(root, "ui.json");
	try {
		const first = new UiPreferencesStore(path);
		await first.setApprovalGate("s1", true);
		await first.setHiddenModels(["hidden"]);
		const reloaded = new UiPreferencesStore(path);
		expect(reloaded.approvalGate("s1")).toBe(true);
		expect(reloaded.approvalGate("s2")).toBe(false);
		await reloaded.removeSessionArchive("s1");
		expect(new UiPreferencesStore(path).approvalGate("s1")).toBe(false);
		expect(reloaded.hiddenModels()).toEqual(["hidden"]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("normalizes folders in order and persists empty folders after deletion", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-preferences-"));
	const path = join(root, "ui.json");
	try {
		await writeFile(
			path,
			JSON.stringify({
				sessionFolders: [
					{ id: "z", name: " Plans ", experience: "code", sessionIds: ["s1", "", " s1 "] },
					{ id: "bad", name: "Invalid", experience: "other", sessionIds: [] },
					{ id: "a", name: "Ideas", experience: "chat", sessionIds: ["s1"] },
				],
			}),
		);
		const store = new UiPreferencesStore(path);
		const expected = [
			{ id: "z", name: "Plans", experience: "code" as const, sessionIds: ["s1"] },
			{ id: "a", name: "Ideas", experience: "chat" as const, sessionIds: [] },
		];
		expect(store.sessionFolders()).toEqual(expected);
		await store.setHiddenModels(["hidden"]);
		expect(new UiPreferencesStore(path).sessionFolders()).toEqual(expected);
		await store.removeSessionArchive("s1");
		expect(new UiPreferencesStore(path).sessionFolders()).toEqual(
			expected.map((folder) => ({ ...folder, sessionIds: [] })),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
