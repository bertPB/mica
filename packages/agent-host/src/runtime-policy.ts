import { isAbsolute, relative, resolve } from "node:path";

export type RuntimePolicy = {
	rootSessionId: string;
	mode: "normal" | "read-only";
	allowedTools: readonly string[] | null;
	cwd: string;
	canSpawn: boolean;
	canSchedule: boolean;
	canRunGates: boolean;
	canCreateWorktrees: boolean;
};

export type RuntimeOperation =
	| { kind: "tool"; name: string; cwd: string }
	| { kind: "spawn" | "schedule" | "gate" | "worktree"; cwd: string };

function within(scope: string, cwd: string): boolean {
	const path = relative(resolve(scope), resolve(cwd));
	return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith("../"));
}

export function authorize(policy: RuntimePolicy, operation: RuntimeOperation): void {
	if (!within(policy.cwd, operation.cwd)) throw new Error("Execution cwd is outside policy scope");
	const allowed =
		operation.kind === "tool"
			? policy.allowedTools === null || policy.allowedTools.includes(operation.name)
			: operation.kind === "spawn"
				? policy.canSpawn
				: operation.kind === "schedule"
					? policy.canSchedule
					: operation.kind === "gate"
						? policy.canRunGates
						: policy.canCreateWorktrees;
	if (!allowed)
		throw new Error(
			`Execution policy denies ${operation.kind === "tool" ? operation.name : operation.kind}`,
		);
}
