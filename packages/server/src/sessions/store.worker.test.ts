import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MicaError } from "@mica/protocol";
import { ReadOnlySessions } from "./read-only-session.ts";
import { SessionStore } from "./store.ts";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function writeSession(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "mica-worker-store-"));
	roots.push(root);
	const path = join(root, "session.jsonl");
	const message = (id: string, parentId: string | null, role: "user" | "assistant", text: string) =>
		JSON.stringify({
			type: "message",
			id,
			parentId,
			timestamp: new Date(Number(id.length) * 1_000).toISOString(),
			message: {
				role,
				content: [{ type: "text", text }],
				timestamp: Number(id.length) * 1_000,
				...(role === "assistant"
					? { usage: { input: 10, output: 2, cacheRead: 5, cacheWrite: 0, cost: { total: 0.1 } } }
					: {}),
			},
		});
	await writeFile(
		path,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				id: "session-1",
				timestamp: "2026-08-25T00:00:00.000Z",
				cwd: "/work",
			}),
			JSON.stringify({
				type: "model_change",
				id: "model-1",
				parentId: null,
				timestamp: "2026-08-25T00:00:00.100Z",
				model: "anthropic/claude-sonnet-5",
			}),
			message("u1", "model-1", "user", "first"),
			message("a1", "u1", "assistant", "answer"),
			message("u2", "a1", "user", "same prompt"),
			message("a2", "u2", "assistant", "old answer"),
			message("u3", "a1", "user", "same prompt"),
			message("a3", "u3", "assistant", "new answer"),
			JSON.stringify({
				type: "message",
				id: "t3",
				parentId: "a3",
				timestamp: new Date(3_000).toISOString(),
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "file body" }],
					isError: false,
					timestamp: 3_000,
				},
			}),
			"",
		].join("\n"),
	);
	return path;
}

describe("transcript worker", () => {
	test("matches in-process history and branch point reads", async () => {
		const path = await writeSession();
		const local = new SessionStore();
		const worker = new SessionStore({ readInWorker: true });
		try {
			const withSwitch = join(path, "..", "switched.jsonl");
			await writeFile(
				withSwitch,
				`${await readFile(path, "utf8")}${JSON.stringify({
					type: "model_change",
					id: "model-2",
					parentId: "t3",
					timestamp: "2026-08-25T00:00:09.000Z",
					model: "openai/gpt-6",
				})}\n`,
			);
			// These reads swallow errors into an empty value, so parity has to be asserted non-empty.
			const changes = await worker.readModelChanges(withSwitch);
			expect(changes.length).toBeGreaterThan(0);
			expect(changes).toEqual(await local.readModelChanges(withSwitch));
			expect(await worker.readPersistedModel(withSwitch)).toEqual(
				await local.readPersistedModel(withSwitch),
			);
			expect(await worker.readAgentRuns(withSwitch)).toEqual(await local.readAgentRuns(withSwitch));
			expect(await worker.readHistory(path)).toEqual(await local.readHistory(path));
			expect(await worker.readBranchPoints(path)).toEqual(await local.readBranchPoints(path));
			expect(await worker.readHistoryPage(path, { limit: 1 })).toEqual(
				await local.readHistoryPage(path, { limit: 1 }),
			);
			expect((await worker.readHistoryPage(path, { limit: 1 })).messages.length).toBeLessThan(
				(await local.readHistory(path)).messages.length,
			);
			expect(await worker.readCompactedHistoryPage(path, { limit: 1 })).toEqual(
				await local.readCompactedHistoryPage(path, { limit: 1 }),
			);
			const found = await worker.readToolResult(path, "call-1");
			expect(found).toEqual(await local.readToolResult(path, "call-1"));
			expect(found?.role).toBe("toolResult");
			expect(await worker.readToolResult(path, "missing")).toBeNull();
		} finally {
			worker.close();
		}
	});
	test("active page cache respects the selected leaf and transcript edits", async () => {
		const path = await writeSession();
		const worker = new SessionStore({ readInWorker: true });
		try {
			const original = await readFile(path, "utf8");
			const latest = await worker.readHistoryPage(path, { limit: 1 });
			const branch = await worker.readHistoryPage(path, { limit: 1 }, "a2");
			expect(JSON.stringify(latest.messages)).toContain("new answer");
			expect(JSON.stringify(branch.messages)).toContain("old answer");
			expect(await worker.readHistoryPage(path, { limit: 1 })).toEqual(latest);
			await writeFile(path, original.replace("new answer", "edited answer"));
			const edited = await worker.readHistoryPage(path, { limit: 1 });
			expect(JSON.stringify(edited.messages)).toContain("edited answer");
		} finally {
			worker.close();
		}
	});
	test("matches in-process stats for a detached session", async () => {
		const path = await writeSession();
		const agentDir = await mkdtemp(join(tmpdir(), "mica-worker-agent-"));
		roots.push(agentDir);
		const local = new ReadOnlySessions({ agentDir, sessionsRoot: agentDir });
		const worker = new SessionStore({ readInWorker: true, agentDir, sessionsRoot: agentDir });
		try {
			const stats = await worker.readStats(path, "/work");
			expect(stats.userMessages).toBe(3);
			expect(stats).toEqual(await local.readStats(path, "/work"));
		} finally {
			worker.close();
		}
	});
	test("starts a fresh worker after its idle timeout", async () => {
		const path = await writeSession();
		const fixed = new Date(1_700_000_000_000);
		await utimes(path, fixed, fixed);
		const worker = new SessionStore({ readInWorker: true, workerIdleTimeoutMs: 10 });
		try {
			expect(await worker.readPersistedModel(path)).toEqual({
				provider: "anthropic",
				id: "claude-sonnet-5",
			});
			const transcript = await readFile(path, "utf8");
			await writeFile(path, transcript.replace("claude-sonnet-5", "claude-sonnet-6"));
			await utimes(path, fixed, fixed);
			await Bun.sleep(30);
			expect(await worker.readPersistedModel(path)).toEqual({
				provider: "anthropic",
				id: "claude-sonnet-6",
			});
		} finally {
			worker.close();
		}
	});

	test("preserves session_not_found errors across the worker boundary", async () => {
		const worker = new SessionStore({ readInWorker: true });
		let thrown: unknown;
		try {
			await worker.readHistory(join(tmpdir(), `mica-missing-${crypto.randomUUID()}.jsonl`));
		} catch (error) {
			thrown = error;
		} finally {
			worker.close();
		}
		expect(thrown).toBeInstanceOf(MicaError);
		expect(thrown).toMatchObject({ code: "session_not_found" });
	});

	test("keeps optional metadata reads tolerant when the worker is unavailable", async () => {
		const worker = new SessionStore({ readInWorker: true });
		worker.close();
		const missing = "/unavailable.jsonl";
		expect(await worker.readBranchPoints(missing)).toEqual([]);
		expect(await worker.readModelChanges(missing)).toEqual([]);
		expect(await worker.readAgentRuns(missing)).toEqual({});
		expect(await worker.readPersistedModel(missing)).toBeNull();
	});
});
