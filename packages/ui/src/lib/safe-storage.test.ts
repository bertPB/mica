import { describe, expect, test } from "bun:test";
import { safeStorage } from "./safe-storage.ts";

/** A localStorage that behaves like a browser's in the ways that matter. */
function fakeStorage(over: Partial<Storage> = {}): Storage {
	const held = new Map<string, string>();
	return {
		getItem: (key: string) => held.get(key) ?? null,
		setItem: (key: string, value: string) => void held.set(key, value),
		removeItem: (key: string) => void held.delete(key),
		clear: () => held.clear(),
		key: () => null,
		length: 0,
		...over,
	} as Storage;
}

describe("storage that cannot take the panel down", () => {
	test("a value written comes back", () => {
		const storage = safeStorage(fakeStorage());
		storage.setItem("k", "v");
		expect(storage.getItem("k")).toBe("v");
	});

	test("a key never written reads as nothing", () => {
		expect(safeStorage(fakeStorage()).getItem("missing")).toBeNull();
	});

	/*
	 * localStorage throws in a private window and when the quota is full. Neither is a
	 * reason for the file panel to fail to open, so every operation swallows.
	 */
	test("a write that throws is swallowed", () => {
		const storage = safeStorage(
			fakeStorage({
				setItem: () => {
					throw new Error("QuotaExceededError");
				},
			}),
		);
		expect(() => storage.setItem("k", "v")).not.toThrow();
	});

	test("a read that throws reads as nothing", () => {
		const storage = safeStorage(
			fakeStorage({
				getItem: () => {
					throw new Error("SecurityError");
				},
			}),
		);
		expect(storage.getItem("k")).toBeNull();
	});

	test("a remove that throws is swallowed", () => {
		const storage = safeStorage(
			fakeStorage({
				removeItem: () => {
					throw new Error("SecurityError");
				},
			}),
		);
		expect(() => storage.removeItem("k")).not.toThrow();
	});

	test("no storage at all still gives a working object", () => {
		// Server-side rendering, or a browser with storage disabled entirely.
		const storage = safeStorage(undefined);
		expect(() => storage.setItem("k", "v")).not.toThrow();
		expect(storage.getItem("k")).toBeNull();
	});
});
