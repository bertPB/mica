import { describe, expect, test } from "bun:test";
import { callKey, RememberedApprovals, rememberedCallKey } from "./remembered.ts";

describe("identifying one exact call", () => {
	test("the same call keys the same", () => {
		expect(callKey("bash", { command: "bun test" })).toBe(callKey("bash", { command: "bun test" }));
	});

	test("a command described in other words is still the same call", () => {
		const key = (tool: string, input?: object) => rememberedCallKey(tool, input, { scope: "/w" });
		for (const tool of ["bash", "powershell"]) {
			const known = key(tool, { command: "bun test", description: "Running the tests" });
			expect(key(tool, { command: "bun test", description: "Testing again" })).toBe(known);
			expect(key(tool, { command: "bun test" })).toBe(known);
			expect(key(tool, { command: "rm x", description: "Running the tests" })).not.toBe(known);
		}
		expect(key("bash")).toBe(key("bash"));
		expect(key("mcp", { description: "a" })).not.toBe(key("mcp", { description: "b" }));
	});

	test("argument order does not make it a different call", () => {
		// A model serializes its arguments in whatever order it likes. Without this an
		// approval would hold or not hold at random.
		expect(callKey("bash", { command: "ls", cwd: "/w" })).toBe(
			callKey("bash", { cwd: "/w", command: "ls" }),
		);
	});

	test("nested argument order does not either", () => {
		expect(callKey("t", { opts: { a: 1, b: 2 } })).toBe(callKey("t", { opts: { b: 2, a: 1 } }));
	});

	test("a different command is a different call", () => {
		expect(callKey("bash", { command: "bun test" })).not.toBe(
			callKey("bash", { command: "rm -rf /" }),
		);
	});

	test("the same arguments to a different tool is a different call", () => {
		expect(callKey("read", { path: "/w/a" })).not.toBe(callKey("write", { path: "/w/a" }));
	});

	test("list order is part of the call, because tools read it that way", () => {
		expect(callKey("t", { paths: ["a", "b"] })).not.toBe(callKey("t", { paths: ["b", "a"] }));
	});

	test("an extra argument is a different call", () => {
		// Approving `rm x` must not silently cover `rm x --recursive`.
		expect(callKey("bash", { command: "rm x" })).not.toBe(
			callKey("bash", { command: "rm x", force: true }),
		);
	});

	test("no arguments at all still keys", () => {
		expect(callKey("t", undefined)).toBe(callKey("t", undefined));
		expect(callKey("t", undefined)).not.toBe(callKey("t", {}));
	});

	/**
	 * Two different calls must never collide, or approving one would silently approve
	 * the other — the whole failure this feature has to avoid.
	 */
	test("values of different types do not collide", () => {
		const keys = [
			callKey("t", { v: "1" }),
			callKey("t", { v: 1 }),
			callKey("t", { v: true }),
			callKey("t", { v: null }),
			callKey("t", { v: [1] }),
			callKey("t", { v: { "0": 1 } }),
		];
		expect(new Set(keys).size).toBe(keys.length);
	});

	test("a key that tries to look like another key does not collide", () => {
		expect(callKey("t", { 'a":1,"b': 2 })).not.toBe(callKey("t", { a: 1, b: 2 }));
	});
});

describe("what a session has agreed to", () => {
	test("a remembered call is recognised again", () => {
		const held = new RememberedApprovals();
		held.remember("s1", callKey("bash", { command: "bun test" }));
		expect(held.has("s1", callKey("bash", { command: "bun test" }))).toBe(true);
	});

	test("one session's decisions do not apply to another", () => {
		const held = new RememberedApprovals();
		held.remember("s1", callKey("bash", { command: "bun test" }));
		expect(held.has("s2", callKey("bash", { command: "bun test" }))).toBe(false);
	});

	test("the same call twice is still one decision", () => {
		const held = new RememberedApprovals();
		held.remember("s1", callKey("bash", { command: "ls" }));
		held.remember("s1", callKey("bash", { command: "ls" }));
		expect(held.count("s1")).toBe(1);
	});

	test("forgetting takes only that session's decisions", () => {
		const held = new RememberedApprovals();
		held.remember("s1", "a");
		held.remember("s2", "b");
		held.forget("s1");
		expect(held.count("s1")).toBe(0);
		expect(held.count("s2")).toBe(1);
	});

	test("a session that agreed to nothing has agreed to nothing", () => {
		expect(new RememberedApprovals().count("s1")).toBe(0);
	});
});

test("identity includes execution scope, effective operation, source and destination versions", () => {
	const input = { path: "a.ts", content: "new" };
	const identity = {
		scope: "/work/a",
		effectiveOperation: input,
		version: { source: "v1", destination: "absent" },
	};
	const key = callKey("write", input, identity);
	expect(key).not.toBe(callKey("write", input, { ...identity, scope: "/work/b" }));
	expect(key).not.toBe(
		callKey("write", input, { ...identity, effectiveOperation: { ...input, content: "other" } }),
	);
	expect(key).not.toBe(
		callKey("write", input, { ...identity, version: { ...identity.version, source: "v2" } }),
	);
	expect(key).not.toBe(
		callKey("write", input, {
			...identity,
			version: { ...identity.version, destination: "exists" },
		}),
	);
});

test("RTK approval identity follows effective execution, not the original spelling", () => {
	const original = { command: "git status" };
	const rewritten = { scope: "/w", effectiveOperation: { command: "rtk git status" } };
	expect(callKey("bash", original, rewritten)).toBe(
		callKey("bash", { command: "rtk git status" }, rewritten),
	);
	expect(callKey("bash", original, rewritten)).not.toBe(
		callKey("bash", original, { scope: "/w", effectiveOperation: original }),
	);
});
