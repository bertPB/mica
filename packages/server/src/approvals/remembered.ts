/**
 * Approvals the user has already given, so the same call is not asked about twice.
 *
 * The gate is unusable without this. omp kills an extension handler at 30 seconds, so
 * a decision has 20 to be made (`broker.ts`), and a real turn makes dozens of calls —
 * an agent running the test suite in a loop asks about the identical command every time
 * round. Supervising that by hand is not a workflow anyone would choose.
 *
 * **Only the exact call is remembered.** Same tool, same arguments. Not "all `bash`",
 * not "anything under this path". Approving `bun test` says nothing about `rm -rf`,
 * and a rule broad enough to be convenient is broad enough to allow something that was
 * never agreed to.
 *
 * omp used to offer a looser policy of its own, `tools.approvalMode`, and that was the
 * right place for it: its own setting, in its own config, rather than a second
 * permission system hidden in a web page. Base Pi has no equivalent. It has no
 * approval setting at all, so there is nothing underneath this to fall back on.
 *
 * Held in memory and per session. Nothing is written to disk, so a decision cannot
 * outlive the run that made it and turn up months later against code it was never
 * looked at.
 */
import { resolve } from "node:path";
import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";

const prepareEditArguments = createEditToolDefinition(process.cwd()).prepareArguments;

/**
 * A stable key for one tool call.
 *
 * Joined on NUL, written as an escape so the source stays text. A tool name cannot
 * contain one, so the separator can never be confused with content — a space could be,
 * and the file briefly held a literal NUL byte, which made git treat the whole module
 * as binary and its diffs unreadable.
 *
 * Object keys are sorted at every depth, because two calls that differ only in the
 * order a model happened to serialize their arguments are the same call, and an
 * approval that only matched one of them would ask again at random.
 *
 * Arrays keep their order: `["a", "b"]` and `["b", "a"]` are genuinely different
 * arguments to every tool that takes a list.
 */
export function callKey(
	toolName: string,
	toolInput: unknown,
	identity?: { scope?: string; effectiveOperation?: unknown; version?: unknown },
): string {
	return `${toolName}\u0000${stable(identity === undefined ? toolInput : { scope: identity.scope, operation: identity.effectiveOperation ?? toolInput, version: identity.version })}`;
}

export function rememberedCallKey(
	toolName: string,
	toolInput: unknown,
	identity: { scope?: string; effectiveOperation?: unknown },
): string {
	let operation = identity.effectiveOperation ?? toolInput;
	if (toolName === "edit") {
		const input = prepareEditArguments?.(operation) as
			| { path?: unknown; edits?: unknown }
			| undefined;
		if (typeof input?.path === "string") {
			operation = {
				path: resolve(identity.scope ?? process.cwd(), input.path),
				edits: input.edits,
			};
		}
	}
	if (toolName === "bash" || toolName === "powershell") {
		// The model words this anew every time, and it does not change what runs.
		const { description: _, ...command } = { ...(operation as Record<string, unknown>) };
		operation = command;
	}
	return callKey(toolName, operation, { scope: identity.scope, effectiveOperation: operation });
}

function stable(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;

	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
}

/** What the user has agreed to, per session. */
export class RememberedApprovals {
	#bySession = new Map<string, Set<string>>();

	/** Record that this exact call may run again without asking. */
	remember(sessionId: string, key: string): void {
		const held = this.#bySession.get(sessionId);
		if (held) held.add(key);
		else this.#bySession.set(sessionId, new Set([key]));
	}

	has(sessionId: string, key: string): boolean {
		return this.#bySession.get(sessionId)?.has(key) === true;
	}

	/** How many distinct calls this session may run unasked. Shown so the gate can be trusted. */
	count(sessionId: string): number {
		return this.#bySession.get(sessionId)?.size ?? 0;
	}

	/**
	 * Drop everything remembered for a session.
	 *
	 * Called when the gate is switched off, and available to a user who wants to start
	 * supervising from scratch. Turning the gate back on is a deliberate act of
	 * supervision, and it should not silently inherit decisions made before it was
	 * turned off — the safe direction for a mistake here is asking too much.
	 */
	forget(sessionId: string): void {
		this.#bySession.delete(sessionId);
	}
}
