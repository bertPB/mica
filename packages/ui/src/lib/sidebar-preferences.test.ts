import { describe, expect, test } from "bun:test";
import type { StateStorage } from "zustand/middleware";
import {
	createSidebarPreferencesStore,
	normalizeSidebarPreferences,
	SIDEBAR_PREFERENCE_DEFAULTS,
	SIDEBAR_PREFERENCES_STORAGE_KEY,
	SIDEBAR_PREFERENCES_VERSION,
} from "./sidebar-preferences.ts";

function memoryStorage(initial: Record<string, string> = {}): {
	storage: StateStorage;
	values: Map<string, string>;
} {
	const values = new Map(Object.entries(initial));
	return {
		values,
		storage: {
			getItem: (name) => values.get(name) ?? null,
			setItem: (name, value) => {
				values.set(name, value);
			},
			removeItem: (name) => {
				values.delete(name);
			},
		},
	};
}

describe("sidebar preference storage", () => {
	test("defaults to hiding archived sessions", () => {
		const { storage } = memoryStorage();
		const store = createSidebarPreferencesStore(storage);
		expect(store.getState().showArchived).toBe(false);
		expect(store.getState()).toMatchObject(SIDEBAR_PREFERENCE_DEFAULTS);
	});

	test("migrates without persisting retired settings", () => {
		const { storage, values } = memoryStorage({
			[SIDEBAR_PREFERENCES_STORAGE_KEY]: JSON.stringify({
				version: 5,
				state: {
					showRecent: false,
					stickyHeaders: false,
					showWorktreesWithoutSessions: true,
					showTooltipPath: true,
					showArchived: true,
				},
			}),
		});
		const store = createSidebarPreferencesStore(storage);
		expect(store.getState().showArchived).toBe(true);
		expect(JSON.parse(values.get(SIDEBAR_PREFERENCES_STORAGE_KEY) ?? "null").state).toEqual({
			...SIDEBAR_PREFERENCE_DEFAULTS,
			showArchived: true,
		});
	});

	test("persists each display choice with a version", () => {
		const { storage, values } = memoryStorage();
		const store = createSidebarPreferencesStore(storage);
		store.getState().setProjectOrder("manual");
		store.getState().setGrouping("by-worktree");
		store.getState().setShowArchived(true);
		store.getState().setManualProjectOrder(["/work/web", "/work/api", "/work/web"]);
		store.getState().setPinnedSessionIds(["session-new", "session-old", "session-new"]);

		const stored = JSON.parse(values.get(SIDEBAR_PREFERENCES_STORAGE_KEY) ?? "null");
		expect(stored.version).toBe(SIDEBAR_PREFERENCES_VERSION);
		expect(stored.state).toEqual({
			projectOrder: "manual",
			grouping: "by-worktree",
			showArchived: true,
			manualProjectOrder: ["/work/web", "/work/api"],
			pinnedSessionIds: ["session-new", "session-old"],
		});

		const restored = createSidebarPreferencesStore(storage);
		expect(restored.getState()).toMatchObject(stored.state);
	});

	test("normalizes valid stored values", () => {
		expect(
			normalizeSidebarPreferences({
				projectOrder: "alphabetic",
				grouping: "by-worktree",
				showArchived: true,
				stickyHeaders: true,
				showWorktreesWithoutSessions: false,
				showTooltipPath: true,
				manualProjectOrder: ["/work/api", "/work/api"],
				pinnedSessionIds: ["session-2", 5, "session-2"],
			}),
		).toEqual({
			projectOrder: "alphabetic",
			grouping: "by-worktree",
			showArchived: true,
			manualProjectOrder: ["/work/api"],
			pinnedSessionIds: ["session-2"],
		});
	});

	test("normalizes stale or invalid stored values", () => {
		expect(
			normalizeSidebarPreferences({
				projectOrder: "unknown",
				grouping: "tree",
				stickyHeaders: true,
				showWorktreesWithoutSessions: "yes",
				showTooltipPath: "sure",
				manualProjectOrder: ["/work/api", 4, "/work/api"],
				pinnedSessionIds: ["stale-session", 4, "stale-session"],
			}),
		).toEqual({
			...SIDEBAR_PREFERENCE_DEFAULTS,
			manualProjectOrder: ["/work/api"],
			pinnedSessionIds: ["stale-session"],
		});
	});
});
