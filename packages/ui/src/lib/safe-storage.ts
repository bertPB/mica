/**
 * localStorage that never throws.
 *
 * It throws in a private window, and when the quota is full, and when a browser has
 * storage disabled outright. None of those is a reason for the file panel to fail to
 * open — losing which folders were unfolded is a small thing, and a blank panel is not.
 *
 * The same idea as OpenChamber's `createDeferredSafeJSONStorage`, without the deferred
 * part: mica has one runtime and no hydration timing to work around.
 */
import type { StateStorage } from "zustand/middleware";

export function safeStorage(backing: Storage | undefined = globalThis.localStorage): StateStorage {
	return {
		getItem: (name) => {
			try {
				return backing?.getItem(name) ?? null;
			} catch {
				return null;
			}
		},
		setItem: (name, value) => {
			try {
				backing?.setItem(name, value);
			} catch {
				// Full, or disabled. What is held in memory still works for this session.
			}
		},
		removeItem: (name) => {
			try {
				backing?.removeItem(name);
			} catch {
				// Nothing to do about it, and nothing depends on it having worked.
			}
		},
	};
}
