import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const modulePath = "@tintinweb/pi-subagents/src/workflow/task.ts";
const {
	completeWorkflowTask,
	createWorkflowTask,
	persistWorkflowTask,
	resolveResumeTarget,
	restoreWorkflowTasks,
	MAX_RECOVERY_SNAPSHOT_BYTES,
} = await import(modulePath);

test("restores task handles and settled values without admitting interrupted work", async () => {
	const dir = mkdtempSync(join(tmpdir(), "workflow-recovery-"));
	try {
		const task = createWorkflowTask({
			id: "wf_abcdef123456",
			script: "export default 1",
			journalPath: join(dir, "wf_abcdef123456.workflow.jsonl"),
			args: { input: 1 },
		});
		await persistWorkflowTask(task);
		const [interrupted] = restoreWorkflowTasks(dir);
		if (!interrupted) throw new Error("Missing restored task");
		expect(interrupted.id).toBe(task.id);
		expect(interrupted.status).toBe("failed");
		expect(interrupted.error).toContain("side effects may have occurred");
		expect(resolveResumeTarget(task.id, new Map([[task.id, interrupted]]))).toMatchObject({
			ok: false,
		});
		task.status = "completed";
		task.value = { result: "saved" };
		await persistWorkflowTask(task);
		const [settled] = restoreWorkflowTasks(dir);
		if (!settled) throw new Error("Missing settled task");
		expect(settled.status).toBe("completed");
		expect(settled.value).toEqual(task.value);
		expect(settled.args).toEqual(task.args);
		expect(settled.script).toBe(task.script);
		expect(settled.control).toBeUndefined();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const journalModule = "@tintinweb/pi-subagents/src/workflow/journal.ts";
const recoveryModule = "@tintinweb/pi-subagents/src/mica-workflow-recovery.ts";
const runtimeModule = "@tintinweb/pi-subagents/src/workflow/runtime.ts";
const bridgeModule = "@tintinweb/pi-subagents/src/mica-workflow-integration.ts";
const outputModule = "@tintinweb/pi-subagents/src/output-file.ts";
const {
	appendJournal,
	journalKey,
	MAX_UNTRACKED_SOURCE_BYTES,
	readJournal,
	sourceBoundary,
	validateRecoveryPrefix,
} = await import(journalModule);
const { previewWorkflowRecovery } = await import(recoveryModule);
const { runWorkflow } = await import(runtimeModule);
const { createWorkflowBridge } = await import(bridgeModule);
const { sessionTaskDir } = await import(outputModule);

const metadata = {
	version: 1,
	model: "test/model",
	effort: "off",
	definitionHash: "definition",
	policyHash: "policy",
	cwd: "/test",
	inputsHash: "schema-gate",
	source: { head: "head", statusHash: "clean" },
};

test("validates only the leading chain and reports metadata changes", async () => {
	const entries = [0, 1, 2].map((index) => ({
		index,
		key: journalKey({ prompt: String(index) }),
		input: { prompt: String(index) },
		recovery: metadata,
		ok: true,
		text: "saved",
	}));
	expect((await validateRecoveryPrefix(entries, async () => metadata)).reusableSteps).toEqual([
		0, 1, 2,
	]);
	for (const [field, value] of Object.entries({
		definitionHash: "new",
		model: "new",
		effort: "high",
		policyHash: "new",
		cwd: "/new",
		inputsHash: "new",
		source: { head: "new", statusHash: "dirty" },
	})) {
		const preview = await validateRecoveryPrefix(entries, async (input: { prompt: string }) =>
			input.prompt === "1" ? { ...metadata, [field]: value } : metadata,
		);
		expect(preview.reusableSteps).toEqual([0]);
		expect(preview.invalidated[0]).toEqual({ step: 1, reason: `${field} changed` });
		expect(preview.invalidated[1].reason).toContain("Upstream prefix");
	}
	const legacy = await validateRecoveryPrefix(
		[{ ...entries[0], recovery: undefined }],
		async () => metadata,
	);
	expect(legacy.legacy).toBe(true);
	expect(legacy.reusableSteps).toEqual([]);
	expect(
		(await validateRecoveryPrefix(entries, async () => ({ ...metadata, source: "unknown" })))
			.reusableSteps,
	).toEqual([]);
});

test("torn last line preserves settled prefix and missing scripts are reported", async () => {
	const dir = mkdtempSync(join(tmpdir(), "workflow-torn-"));
	try {
		const path = join(dir, "wf_abcdef.workflow.jsonl");
		appendJournal(path, {
			index: 0,
			key: journalKey({ prompt: "work" }),
			input: { prompt: "work" },
			recovery: metadata,
			ok: false,
			pending: "agent",
		});
		appendJournal(path, {
			index: 0,
			key: journalKey({ prompt: "work" }),
			input: { prompt: "work" },
			recovery: metadata,
			ok: true,
			text: "saved",
		});
		appendFileSync(path, '{"index":1');
		expect(readJournal(path)).toHaveLength(1);
		const task = createWorkflowTask({
			id: "wf_abcdef",
			script: "saved",
			scriptPath: join(dir, "missing.js"),
			journalPath: path,
		});
		const preview = await previewWorkflowRecovery(task, { recoveryMetadata: async () => metadata });
		expect(preview.reusableSteps).toEqual([]);
		expect(preview.invalidated[0].reason).toBe("Missing workflow script");
		expect(sourceBoundary(dir)).toBe("unknown");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("new workflow host recovers prefix, requires gate acknowledgement and resumes idempotently without replay usage", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "workflow-restart-"));
	const sessionId = "root-recovery";
	const dir = sessionTaskDir(cwd, sessionId);
	mkdirSync(dir, { recursive: true });
	const id = "wf_abcdef123456";
	const script =
		'export const meta = { name: "recovery", description: "test" }; const first = await agent("first"); const second = await agent("second", { gate: "check" }); return [first, second];';
	const scriptPath = join(dir, `${id}.js`);
	const journalPath = join(dir, `${id}.workflow.jsonl`);
	writeFileSync(scriptPath, script);
	let spawned = 0;
	let gates = 0;
	let usage = 0;
	const gateStarted = Promise.withResolvers<void>();
	const gateFinish = Promise.withResolvers<{ ok: boolean; output: string }>();
	const host = {
		recoveryMetadata: async () => metadata,
		spawnAgent: async () => {
			spawned++;
			usage++;
			return { ok: true, text: "answer", tokens: 10 };
		},
		abortAgent: () => {},
		runGate: async () => {
			gates++;
			gateStarted.resolve();
			return gateFinish.promise;
		},
	};
	const original = createWorkflowTask({ id, script, scriptPath, journalPath });
	await persistWorkflowTask(original);
	const originalRun = runWorkflow({
		script,
		host,
		journal: { append: (entry: unknown) => appendJournal(journalPath, entry) },
	});
	try {
		await gateStarted.promise;
		expect(spawned).toBe(2);
		const tasks = new Map();
		const events = new EventEmitter();
		const hooks = new Map<string, (event: unknown, context: unknown) => void>();
		const context = {
			cwd,
			sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
		};
		let resumedRun: Promise<unknown> | undefined;
		let finishResume: (() => void) | undefined;
		const resumedFinished = new Promise<void>((resolve) => {
			finishResume = resolve;
		});
		createWorkflowBridge(
			{
				events,
				on: (name: string, callback: (event: unknown, context: unknown) => void) =>
					hooks.set(name, callback),
				appendEntry: () => {},
			},
			tasks,
			{
				host: () => ({
					...host,
					runGate: async () => {
						gates++;
						return { ok: true, output: "passed" };
					},
				}),
				run: async (_context: unknown, task: { script: string; replay: unknown[] }) => {
					resumedRun = runWorkflow({
						script: task.script,
						host: {
							...host,
							runGate: async () => {
								gates++;
								return { ok: true, output: "passed" };
							},
						},
						journal: {
							entries: task.replay,
							append: (entry: unknown) => appendJournal(journalPath, entry),
						},
					});
					completeWorkflowTask(task, await resumedRun);
					finishResume?.();
				},
			},
		);
		hooks.get("session_start")?.({}, context);
		const request = (mode?: "continue" | "discard") =>
			new Promise<Record<string, unknown>>((resolve, reject) =>
				events.emit("mica:workflow-recovery", { runId: id, mode, resolve, reject }),
			);
		await expect(request("continue")).rejects.toThrow("Preview current");
		expect(gates).toBe(1);
		const preview = await request();
		expect(preview.reusableSteps).toEqual([0]);
		expect(preview.interrupted).toMatchObject([{ step: 1, kind: "gate" }]);
		expect(gates).toBe(1);
		const [a, b] = await Promise.all([request("continue"), request("continue")]);
		expect(a.id).toBe(id);
		expect(b.id).toBe(id);
		await resumedFinished;
		const result = (await resumedRun) as { replayedCount: number; status: string };
		expect(result.status).toBe("completed");
		expect(result.replayedCount).toBe(1);
		expect(spawned).toBe(3);
		expect(usage).toBe(3);
		expect(gates).toBe(2);
		const discarded = await request("discard");
		expect(discarded.status).toBe("discarded");
		await expect(request("continue")).rejects.toThrow("discarded");
		expect(spawned).toBe(3);
	} finally {
		gateFinish.resolve({ ok: false, output: "interrupted" });
		await originalRun;
		rmSync(dir, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("git boundaries detect changed HEAD and porcelain source state", () => {
	const cwd = mkdtempSync(join(tmpdir(), "workflow-source-"));
	try {
		execFileSync("git", ["init", "--quiet"], { cwd });
		const commit = () =>
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Test",
					"-c",
					"user.email=test@example.com",
					"commit",
					"--allow-empty",
					"-m",
					"boundary",
					"--quiet",
				],
				{ cwd },
			);
		writeFileSync(join(cwd, "source.ts"), "original");
		execFileSync("git", ["add", "source.ts"], { cwd });
		commit();
		const first = sourceBoundary(cwd);
		writeFileSync(join(cwd, "source.ts"), "changed");
		expect(sourceBoundary(cwd)).not.toEqual(first);
		const dirty = sourceBoundary(cwd);
		writeFileSync(join(cwd, "source.ts"), "changed-again");
		const dirtyAgain = sourceBoundary(cwd);
		expect(dirtyAgain.statusHash).toBe(dirty.statusHash);
		expect(dirtyAgain.diffHash).not.toBe(dirty.diffHash);
		execFileSync("git", ["add", "source.ts"], { cwd });
		expect(sourceBoundary(cwd).indexHash).not.toBe(dirtyAgain.indexHash);
		writeFileSync(join(cwd, "untracked"), "first");
		const untracked = sourceBoundary(cwd);
		writeFileSync(join(cwd, "untracked"), "other");
		expect(sourceBoundary(cwd).statusHash).toBe(untracked.statusHash);
		expect(sourceBoundary(cwd).untrackedHash).not.toBe(untracked.untrackedHash);
		writeFileSync(join(cwd, "large"), Buffer.alloc(MAX_UNTRACKED_SOURCE_BYTES + 1));
		expect(sourceBoundary(cwd)).toBe("unknown");
		rmSync(join(cwd, "large"));
		rmSync(join(cwd, "source.ts"));
		commit();
		expect(sourceBoundary(cwd)).not.toEqual(first);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("queued and live workers are previewed as interrupted after restart", async () => {
	const dir = mkdtempSync(join(tmpdir(), "workflow-queued-"));
	try {
		const scriptPath = join(dir, "workflow.js");
		writeFileSync(scriptPath, "saved");
		const task = createWorkflowTask({
			id: "wf_123456abcdef",
			script: "saved",
			scriptPath,
			journalPath: join(dir, "wf_123456abcdef.workflow.jsonl"),
		});
		task.workflowProgress = [0, 1].map((index) => ({
			type: "workflow_agent",
			index,
			label: String(index),
			state: "start",
			agentId: `wf-agent-${index}`,
			agentType: "general-purpose",
			queuedAt: 1,
			...(index ? { startedAt: 2 } : {}),
		}));
		await persistWorkflowTask(task);
		const [restored] = restoreWorkflowTasks(dir);
		expect(restored.status).toBe("failed");
		const preview = await previewWorkflowRecovery(restored, {
			recoveryMetadata: async () => metadata,
		});
		expect(preview.interrupted.map((entry: { step: number }) => entry.step)).toEqual([0, 1]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("replay admission serializes validation but leaves invalidated live calls concurrent", async () => {
	const script =
		'export const meta = { name: "parallel", description: "recovery" }; return await Promise.all([agent("first"), agent("second")]);';
	const entries = ["first", "second"].map((prompt, index) => ({
		index,
		key: journalKey({ prompt }),
		input: { prompt },
		recovery: metadata,
		ok: true,
		text: "cached",
	}));
	const validationStarted = Promise.withResolvers<void>();
	const releaseValidation = Promise.withResolvers<void>();
	let checks = 0;
	let live = 0;
	const liveBoth = Promise.withResolvers<void>();
	const releaseLive = Promise.withResolvers<void>();
	const result = runWorkflow({
		script,
		journal: { entries },
		host: {
			recoveryMetadata: async () => {
				checks++;
				if (checks === 1) {
					validationStarted.resolve();
					await releaseValidation.promise;
					return { ...metadata, definitionHash: "changed" };
				}
				return metadata;
			},
			spawnAgent: async () => {
				live++;
				if (live === 2) liveBoth.resolve();
				await releaseLive.promise;
				return { ok: true, text: "live" };
			},
			abortAgent: () => {},
		},
	});
	await validationStarted.promise;
	await Bun.sleep(30);
	expect(checks).toBe(1);
	releaseValidation.resolve();
	await liveBoth.promise;
	releaseLive.resolve();
	const settled = await result;
	expect(settled.replayedCount).toBe(0);
	expect(settled.value).toEqual(["live", "live"]);
});

test("a definition removed during replay settles the workflow as failed", async () => {
	const result = await runWorkflow({
		script:
			'export const meta = { name: "removed", description: "definition" }; return await agent("work");',
		journal: {
			entries: [
				{
					index: 0,
					key: journalKey({ prompt: "work" }),
					input: { prompt: "work" },
					recovery: metadata,
					ok: true,
					text: "saved",
				},
			],
		},
		host: {
			recoveryMetadata: async () => {
				throw new Error("Definition removed");
			},
			spawnAgent: async () => {
				throw new Error("Unexpected spawn");
			},
			abortAgent: () => {},
		},
	});
	expect(result.status).toBe("failed");
	expect(result.error).toContain("Definition removed");
});

test("recovery publications coalesce into a compact bounded atomic snapshot", async () => {
	const dir = mkdtempSync(join(tmpdir(), "workflow-size-"));
	try {
		const task = createWorkflowTask({
			id: "wf_123456abcdef",
			script: "saved",
			journalPath: join(dir, "wf_123456abcdef.workflow.jsonl"),
		});
		const progress = {
			type: "workflow_agent",
			index: 0,
			state: "start",
			label: "worker",
			queuedAt: 1,
		};
		task.workflowProgress = Array.from({ length: 20000 }, () => ({
			...progress,
			resultPreview: "x".repeat(2048),
		}));
		task.logs = Array.from({ length: 10000 }, () => "log".repeat(2048));
		const first = persistWorkflowTask(task);
		task.status = "completed";
		task.value = { saved: true };
		const last = persistWorkflowTask(task);
		expect(last).toBe(first);
		await last;
		const path = `${task.journalPath}.recovery.json`;
		expect(statSync(path).size).toBeLessThan(32768);
		const saved = JSON.parse(readFileSync(path, "utf8")).task;
		expect(saved.workflowProgress).toHaveLength(1);
		expect(saved.logs).toHaveLength(32);
		expect(saved.status).toBe("completed");
		expect(saved.value).toEqual({ saved: true });
		task.args = "x".repeat(MAX_RECOVERY_SNAPSHOT_BYTES + 1);
		await persistWorkflowTask(task);
		expect(statSync(path).size).toBeLessThanOrEqual(MAX_RECOVERY_SNAPSHOT_BYTES);
		const [restored] = restoreWorkflowTasks(dir);
		expect(restored.recoveryUnavailable).toContain("size limit");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("initial publication persists the manifest before admitting the first agent", async () => {
	const dir = mkdtempSync(join(tmpdir(), "workflow-admission-"));
	try {
		const task = createWorkflowTask({
			id: "wf_123456abcdef",
			script:
				'export const meta = { name: "initial", description: "test" }; return await agent("first");',
			journalPath: join(dir, "wf_123456abcdef.workflow.jsonl"),
		});
		const bridge = createWorkflowBridge(
			{ events: new EventEmitter(), on: () => {}, appendEntry: () => {} },
			new Map([[task.id, task]]),
		);
		bridge.publish(task);
		let admitted = false;
		const result = await runWorkflow({
			script: task.script,
			host: {
				spawnAgent: async () => {
					const saved = JSON.parse(readFileSync(`${task.journalPath}.recovery.json`, "utf8"));
					expect(saved.task.id).toBe(task.id);
					expect(saved.task.script).toBe(task.script);
					admitted = true;
					return { ok: true, text: "answer" };
				},
				abortAgent: () => {},
			},
		});
		expect(result.status).toBe("completed");
		expect(admitted).toBe(true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
