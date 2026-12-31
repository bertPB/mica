import { describe, expect, test } from "bun:test";
import { SnapshotStore } from "./snapshots.ts";

describe("SnapshotStore", () => {
	test("hands back the last text", () => {
		const store = new SnapshotStore();
		store.remember("s1", "/a.ts", "one\ntwo\n");
		const held = store.get("s1", "/a.ts");
		expect(held?.text).toBe("one\ntwo\n");
	});

	test("keeps only the newest read of a file", () => {
		const store = new SnapshotStore();
		store.remember("s1", "/a.ts", "first");
		store.remember("s1", "/a.ts", "second");
		expect(store.get("s1", "/a.ts")?.text).toBe("second");
	});

	test("keeps sessions apart", () => {
		const store = new SnapshotStore();
		store.remember("s1", "/a.ts", "mine");
		expect(store.get("s2", "/a.ts")).toBeUndefined();
		expect(store.hasSeen("s2", "/a.ts")).toBe(false);
	});

	test("counts only what it is still holding", () => {
		const store = new SnapshotStore();
		store.remember("s1", "/a.ts", "12345");
		expect(store.size).toBe(5);
		store.remember("s1", "/a.ts", "123");
		expect(store.size).toBe(3);
	});

	test("drops what a session was shown once it is gone", () => {
		const store = new SnapshotStore();
		store.remember("s1", "/a.ts", "mine");
		store.remember("s2", "/b.ts", "theirs");
		store.forget("s1");
		expect(store.get("s1", "/a.ts")).toBeUndefined();
		expect(store.hasSeen("s1", "/a.ts")).toBe(false);
		expect(store.hasSeen("s2", "/b.ts")).toBe(true);
		expect(store.get("s2", "/b.ts")?.text).toBe("theirs");
		expect(store.size).toBe("theirs".length);
	});

	test("drops what was read longest ago when it runs out of room", () => {
		const store = new SnapshotStore({ maxBytes: 20 });
		store.remember("s1", "/a.ts", "0123456789");
		store.remember("s1", "/b.ts", "0123456789");
		store.remember("s1", "/c.ts", "0123456789");
		expect(store.get("s1", "/a.ts")).toBeUndefined();
		expect(store.hasSeen("s1", "/a.ts")).toBe(true);
		expect(store.get("s1", "/c.ts")).toBeDefined();
		expect(store.size).toBeLessThanOrEqual(20);
	});

	test("counts a read as use, so the file being worked on survives", () => {
		const store = new SnapshotStore({ maxBytes: 20 });
		store.remember("s1", "/a.ts", "0123456789");
		store.remember("s1", "/b.ts", "0123456789");
		// Touching `a` makes `b` the oldest, so `b` is the one that goes.
		store.get("s1", "/a.ts");
		store.remember("s1", "/c.ts", "0123456789");
		expect(store.get("s1", "/a.ts")).toBeDefined();
		expect(store.get("s1", "/b.ts")).toBeUndefined();
	});
});
