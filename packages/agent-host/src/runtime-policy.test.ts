import { describe, expect, test } from "bun:test";
import { intersect as intersectPolicy } from "@tintinweb/pi-subagents/src/runtime-policy.ts";
import { authorize, type RuntimePolicy } from "./runtime-policy.ts";

const normal: RuntimePolicy = {
	rootSessionId: "root",
	mode: "normal",
	allowedTools: null,
	cwd: "/project",
	canSpawn: true,
	canSchedule: true,
	canRunGates: true,
	canCreateWorktrees: true,
};
const planning: RuntimePolicy = {
	...normal,
	mode: "read-only",
	allowedTools: ["read", "grep", "glob", "StructuredOutput"],
	canSchedule: false,
	canRunGates: false,
	canCreateWorktrees: false,
};

describe("inherited runtime policy", () => {
	test("a child cannot widen permissions or replace root identity", () => {
		const child = intersectPolicy(planning, {
			...normal,
			rootSessionId: "forged",
		}) as RuntimePolicy;
		expect(child).toMatchObject(planning);
		for (const name of ["bash", "write", "edit", "unknown"]) {
			expect(() => authorize(child, { kind: "tool", name, cwd: "/project" })).toThrow();
		}
		for (const kind of ["schedule", "gate", "worktree"] as const) {
			expect(() => authorize(child, { kind, cwd: "/project" })).toThrow();
		}
		authorize(child, { kind: "tool", name: "read", cwd: "/project/src" });
	});

	test("nested restrictions intersect", () => {
		const child = intersectPolicy(planning, {
			...normal,
			cwd: "/project/src",
			allowedTools: ["read", "bash"],
			canSpawn: false,
		}) as RuntimePolicy;
		const nested = intersectPolicy(child, { ...normal, cwd: "/project/src" }) as RuntimePolicy;
		expect(nested.allowedTools).toEqual(["read"]);
		expect(() => authorize(nested, { kind: "spawn", cwd: "/project/src" })).toThrow();
	});

	test("scope checks reject sibling prefixes and traversal", () => {
		for (const cwd of ["/project-other", "/project/../outside"]) {
			expect(() => authorize(planning, { kind: "tool", name: "read", cwd })).toThrow();
		}
	});

	test("normal tool names remain unrestricted", () => {
		for (const name of ["bash", "write", "edit", "extension-tool"]) {
			authorize(normal, { kind: "tool", name, cwd: "/project" });
		}
	});
});
