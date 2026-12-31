import { describe, expect, test } from "bun:test";
import { needsDecision } from "./policy.ts";

/**
 * The gate has to be leavable on.
 *
 * mica's hook fires before omp's own gate, so it sees calls omp auto-approves
 * under every mode. Asking about all of them buries the decisions that matter.
 */
describe("calls not worth stopping for", () => {
	test("looking at the project is not a decision", () => {
		for (const tool of ["read", "grep", "glob", "ast_grep", "lsp"]) {
			expect(needsDecision(tool, { path: "/w/a" })).toBe(false);
		}
	});

	test("an agent handing back its own answer is not a decision", () => {
		// Blocking `yield` loses the work that produced the answer and protects nothing.
		expect(needsDecision("yield", { result: { ok: true } })).toBe(false);
	});

	test("waiting for a helper is not a decision, however often it is asked", () => {
		expect(needsDecision("hub", { op: "wait", ids: ["Worker"], timeoutMs: 60_000 })).toBe(false);
		// The noisiest case: a blocked agent polls, and every poll differs by timeout.
		expect(needsDecision("hub", { op: "wait", timeoutMs: 1_000 })).toBe(false);
	});

	test("coordinating with peers is not a decision", () => {
		for (const op of ["jobs", "cancel", "inbox", "list", "ps", "logs", "describe"]) {
			expect(needsDecision("hub", { op })).toBe(false);
		}
	});
});

describe("calls that are still asked about", () => {
	test("running a command", () => {
		expect(needsDecision("bash", { command: "echo hi" })).toBe(true);
	});

	test("changing a file", () => {
		expect(needsDecision("edit", { input: "[a.ts#1]" })).toBe(true);
		expect(needsDecision("write", { path: "/w/a", content: "x" })).toBe(true);
	});

	test("starting or stopping a process, even through hub", () => {
		for (const op of ["start", "stop", "restart", "send"]) {
			expect(needsDecision("hub", { op })).toBe(true);
		}
	});

	test("a hub call whose op cannot be read", () => {
		// A malformed call is not evidence that it is harmless.
		expect(needsDecision("hub", {})).toBe(true);
		expect(needsDecision("hub", { op: 42 })).toBe(true);
		expect(needsDecision("hub", undefined)).toBe(true);
		expect(needsDecision("hub", null)).toBe(true);
	});

	test("leaving the machine", () => {
		// Where an agent sends a query is worth keeping a decision over.
		expect(needsDecision("web_search", { query: "x" })).toBe(true);
		expect(needsDecision("browser", { url: "https://example.com" })).toBe(true);
	});

	test("delegating, because that is where a run stops being followable", () => {
		expect(needsDecision("task", { tasks: [{ name: "Worker" }] })).toBe(true);
	});

	test("anything unrecognised, including every MCP tool", () => {
		expect(needsDecision("mcp__someserver__do_thing", { anything: true })).toBe(true);
		expect(needsDecision("a_tool_a_future_omp_adds", {})).toBe(true);
	});
});
