import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import { safeStorage } from "./safe-storage.ts";
import type { ProjectOrder } from "./sessions.ts";

export const SIDEBAR_PREFERENCES_STORAGE_KEY = "mica.sidebar.v1";
export const SIDEBAR_PREFERENCES_VERSION = 6;

export type SidebarGrouping = "flat" | "by-worktree";

export type SidebarPreferences = {
	projectOrder: ProjectOrder;
	grouping: SidebarGrouping;
	showArchived: boolean;
	manualProjectOrder: string[];
	pinnedSessionIds: string[];
};

export const SIDEBAR_PREFERENCE_DEFAULTS: SidebarPreferences = {
	projectOrder: "recent",
	grouping: "flat",
	showArchived: false,
	manualProjectOrder: [],
	pinnedSessionIds: [],
};

export type SidebarPreferenceStore = SidebarPreferences & {
	setProjectOrder: (order: ProjectOrder) => void;
	setGrouping: (grouping: SidebarGrouping) => void;
	setShowArchived: (show: boolean) => void;
	setManualProjectOrder: (keys: readonly string[]) => void;
	setPinnedSessionIds: (ids: readonly string[]) => void;
	resetSidebarPreferences: () => void;
};

const PROJECT_ORDERS = new Set<ProjectOrder>(["manual", "alphabetic", "newest", "recent"]);
const GROUPINGS = new Set<SidebarGrouping>(["flat", "by-worktree"]);

function uniqueStrings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((entry): entry is string => typeof entry === "string"))];
}

/** Keep valid stored fields and replace invalid or old values with safe defaults. */
export function normalizeSidebarPreferences(value: unknown): SidebarPreferences {
	if (!value || typeof value !== "object") return { ...SIDEBAR_PREFERENCE_DEFAULTS };
	const record = value as Record<string, unknown>;
	return {
		projectOrder: PROJECT_ORDERS.has(record.projectOrder as ProjectOrder)
			? (record.projectOrder as ProjectOrder)
			: SIDEBAR_PREFERENCE_DEFAULTS.projectOrder,
		grouping: GROUPINGS.has(record.grouping as SidebarGrouping)
			? (record.grouping as SidebarGrouping)
			: SIDEBAR_PREFERENCE_DEFAULTS.grouping,
		showArchived:
			typeof record.showArchived === "boolean"
				? record.showArchived
				: SIDEBAR_PREFERENCE_DEFAULTS.showArchived,
		manualProjectOrder: uniqueStrings(record.manualProjectOrder),
		pinnedSessionIds: uniqueStrings(record.pinnedSessionIds),
	};
}

export function createSidebarPreferencesStore(storage: StateStorage = safeStorage()) {
	return create<SidebarPreferenceStore>()(
		persist<SidebarPreferenceStore, [], [], SidebarPreferences>(
			(set) => ({
				...SIDEBAR_PREFERENCE_DEFAULTS,
				setProjectOrder: (projectOrder) => set({ projectOrder }),
				setGrouping: (grouping) => set({ grouping }),
				setShowArchived: (showArchived) => set({ showArchived }),
				setManualProjectOrder: (manualProjectOrder) =>
					set({ manualProjectOrder: uniqueStrings(manualProjectOrder) }),
				setPinnedSessionIds: (pinnedSessionIds) =>
					set({ pinnedSessionIds: uniqueStrings(pinnedSessionIds) }),
				resetSidebarPreferences: () => set({ ...SIDEBAR_PREFERENCE_DEFAULTS }),
			}),
			{
				name: SIDEBAR_PREFERENCES_STORAGE_KEY,
				version: SIDEBAR_PREFERENCES_VERSION,
				storage: createJSONStorage(() => storage),
				migrate: (persisted) => normalizeSidebarPreferences(persisted),
				merge: (persisted, current) => ({
					...current,
					...normalizeSidebarPreferences(persisted),
				}),
				partialize: (state) => ({
					projectOrder: state.projectOrder,
					grouping: state.grouping,
					showArchived: state.showArchived,
					manualProjectOrder: state.manualProjectOrder,
					pinnedSessionIds: state.pinnedSessionIds,
				}),
			},
		),
	);
}

export const useSidebarPreferences = createSidebarPreferencesStore();
