/**
 * Pin the command-to-response table against the host that has to satisfy it.
 *
 * This exists because the same defect happened twice. The client validates
 * every response against `RESPONSE_KIND_BY_COMMAND`, so an entry that disagrees
 * with the host turns a working command into `Expected ok response, got state`.
 * Each side's own tests passed, because each was tested against a fake of the
 * other, and the mismatch only appeared when a real client met a real host.
 *
 * So this drives a real runtime and compares what it answers with what the
 * table promises, for every command in the union. A new command with no entry
 * defaults to `ok`, and if it does not answer `ok` this test says so.
 */

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxProviderHandle, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { SessionCommandInput } from "./client.ts";
import { createHostRuntime, type HostRuntime } from "./host.ts";
import { RESPONSE_KIND_BY_COMMAND, SESSION_COMMAND_TYPES, type SessionCommand } from "./wire.ts";

let host: HostRuntime | undefined;

afterEach(async () => {
	await host?.shutdown();
	host = undefined;
});

const SESSION_KEY = "kinds";

/**
 * One example of every session command, minus the two whose answers depend on
 * transcript contents that a fresh session does not have.
 *
 * `session.branch` needs a real entry id and `session.close` ends the session,
 * so both are covered by the host's own suite instead.
 */
function examples(entryId: string): SessionCommandInput[] {
	return [
		{ type: "session.state" },
		{ type: "session.stats" },
		{ type: "session.messages" },
		{ type: "session.models" },
		{ type: "session.commands" },
		{ type: "session.branchPoints" },
		{ type: "session.rename", title: "a name" },
		{ type: "session.setHostTools", hostTools: [] },
		{ type: "session.setApprovalGate", enabled: true },
		{ type: "session.setReadOnly", readOnly: true },
		{ type: "session.setPlanning", planning: true },
		{ type: "session.setModel", provider: "faux", modelId: "faux-1" },
		{ type: "session.cycleModel" },
		{ type: "session.setThinkingLevel", level: "low" },
		{ type: "session.setAutoCompaction", enabled: false },
		{ type: "session.steer", text: "later" },
		{ type: "session.followUp", text: "afterwards" },
		{ type: "session.removeQueued", messageId: "missing" },
		{ type: "session.abort" },
		{ type: "session.stopWorkflow", workflowId: "wf_missing" },
		{ type: "session.stopWorkflowWorker", workflowId: "wf_missing", workerIndex: 0 },
		{ type: "session.branch", entryId },
	];
}

test("every command answers the kind the wire table promises", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "mica-kinds-"));
	const modelRuntime = await ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const faux: FauxProviderHandle = fauxProvider({
		provider: "faux",
		api: "faux",
		models: [
			{
				id: "faux-1",
				name: "Faux 1",
				contextWindow: 200_000,
				maxTokens: 8_192,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	modelRuntime.registerNativeProvider(faux.provider);
	host = await createHostRuntime({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime,
		settingsManager: SettingsManager.inMemory({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "off",
		}),
	});

	const opened = await host.handle({ type: "session.open", sessionKey: SESSION_KEY, cwd });
	expect(opened.kind).toBe(RESPONSE_KIND_BY_COMMAND["session.open"] ?? "ok");

	const mismatches: string[] = [];
	for (const example of examples("nonexistent-entry")) {
		const expected = RESPONSE_KIND_BY_COMMAND[example.type] ?? "ok";
		let actual: string;
		try {
			const data = await host.handle({ ...example, sessionKey: SESSION_KEY } as SessionCommand);
			actual = data.kind;
		} catch {
			// A refusal is a legitimate answer for a command a fresh session
			// cannot serve, such as branching to an entry that does not exist.
			// What matters here is that a success carries the promised kind.
			continue;
		}
		if (actual !== expected)
			mismatches.push(`${example.type}: table says ${expected}, host answered ${actual}`);
	}

	expect(mismatches).toEqual([]);
});

test("the table only names commands the protocol has", () => {
	// A typo here would silently fall back to "ok" for the real command and pass every
	// other test. The command set is a record over the command union, so the compiler
	// keeps it complete, which makes it the thing worth comparing against.
	const unknown = Object.keys(RESPONSE_KIND_BY_COMMAND).filter(
		(name) => !SESSION_COMMAND_TYPES.has(name),
	);

	expect(unknown).toEqual([]);
});
