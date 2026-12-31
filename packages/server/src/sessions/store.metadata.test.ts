import { describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "./store.ts";

const header = JSON.stringify({
	type: "session",
	version: 3,
	id: "session-meta",
	timestamp: "2026-08-25T00:00:00.000Z",
	cwd: "/work",
});
const change = (id: string, parentId: string | null, model: string, at: number) =>
	JSON.stringify({
		type: "model_change",
		id,
		parentId,
		timestamp: new Date(at).toISOString(),
		model,
	});
const message = (id: string, parentId: string, role: "user" | "assistant", at: number) =>
	JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: new Date(at).toISOString(),
		message: { role, content: [{ type: "text", text: id }], timestamp: at },
	});

test("disk listings and cold lookup recover Chat experience", async () => {
	const root = await mkdtemp(join(tmpdir(), "mica-chat-metadata-"));
	const project = join(root, "project");
	const path = join(project, "session.jsonl");
	await mkdir(project);
	await writeFile(
		path,
		`${header}\n${JSON.stringify({ type: "custom", customType: "mica-experience", data: { experience: "chat" } })}\n`,
	);
	const store = new SessionStore({ sessionsRoot: root });
	try {
		expect((await store.list()).sessions[0]?.experience).toBe("chat");
		expect((await store.find("session-meta"))?.experience).toBe("chat");
	} finally {
		store.close();
		await rm(root, { recursive: true, force: true });
	}
});
describe("model metadata read off a transcript", () => {
	test("is answered from the last parse until the file changes, then re-read", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-store-metadata-"));
		const path = join(root, "session.jsonl");
		try {
			await writeFile(
				path,
				[
					header,
					change("m1", null, "anthropic/claude-sonnet-5", 1_000),
					message("u1", "m1", "user", 2_000),
					"",
				].join("\n"),
			);
			const store = new SessionStore();
			expect(await store.readPersistedModel(path)).toEqual({
				provider: "anthropic",
				id: "claude-sonnet-5",
			});
			// The opening model is where the conversation started, not a switch.
			expect(await store.readModelChanges(path)).toHaveLength(0);

			// The same file again: the same answer, whatever the parse would say.
			expect(await store.readPersistedModel(path)).toEqual({
				provider: "anthropic",
				id: "claude-sonnet-5",
			});

			await appendFile(
				path,
				`${[message("a1", "u1", "assistant", 3_000), change("m2", "a1", "openai/gpt-5", 4_000)].join("\n")}\n`,
			);
			// A write moves size and mtime; either alone is enough to re-read.
			await utimes(path, new Date(5_000_000), new Date(5_000_000));
			expect(await store.readPersistedModel(path)).toEqual({ provider: "openai", id: "gpt-5" });
			const changes = await store.readModelChanges(path);
			expect(changes).toHaveLength(1);
			expect(changes[0]).toMatchObject({
				from: { provider: "anthropic", id: "claude-sonnet-5" },
				to: { provider: "openai", id: "gpt-5" },
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("a file that is not there reads as no metadata rather than a failure", async () => {
		const store = new SessionStore();
		expect(await store.readPersistedModel("/nowhere/session.jsonl")).toBeNull();
		expect(await store.readModelChanges("/nowhere/session.jsonl")).toEqual([]);
	});

	test("a model re-applied without a level change keeps the level in effect", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-store-effort-"));
		const path = join(root, "session.jsonl");
		const thinking = (id: string, parentId: string, level: string, at: number) =>
			JSON.stringify({
				type: "thinking_level_change",
				id,
				parentId,
				timestamp: new Date(at).toISOString(),
				thinkingLevel: level,
			});
		try {
			await writeFile(
				path,
				[
					header,
					change("m1", null, "anthropic/claude-opus-5", 1_000),
					thinking("t1", "m1", "medium", 1_000),
					message("u1", "t1", "user", 2_000),
					change("m2", "u1", "anthropic/claude-opus-5", 3_000),
					thinking("t2", "m2", "high", 3_000),
					message("u2", "t2", "user", 4_000),
					// A reopen writes the model again; Pi skips the unchanged level.
					change("m3", "u2", "anthropic/claude-opus-5", 5_000),
					message("u3", "m3", "user", 6_000),
					"",
				].join("\n"),
			);
			const changes = await new SessionStore().readModelChanges(path);
			expect(changes.map((entry) => [entry.id, entry.thinkingLevel ?? null])).toEqual([
				["m2", "high"],
			]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	/*
	 * A session with no host has no table, so its settled helpers come from here. A
	 * record on a branch the reader left counts: the work it describes still finished.
	 */
	test("reads every settled helper the file records", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-store-runs-"));
		const path = join(root, "session.jsonl");
		const record = (id: string, parentId: string, data: Record<string, unknown>) =>
			JSON.stringify({
				type: "custom",
				customType: "subagents:record",
				id,
				parentId,
				timestamp: new Date(3_000).toISOString(),
				data,
			});
		try {
			await writeFile(
				path,
				[
					header,
					message("u1", "", "user", 1_000),
					record("r1", "u1", {
						id: "a1",
						status: "completed",
						result: "done",
						startedAt: 0,
						completedAt: 60_000,
					}),
					// Written just before the reader branched back to u1.
					record("r2", "r1", { id: "a2", status: "steered", result: "partial" }),
					message("u2", "u1", "user", 4_000),
					"",
				].join("\n"),
			);
			const runs = await new SessionStore().readAgentRuns(path);
			expect(Object.keys(runs).sort()).toEqual(["a1", "a2"]);
			expect(runs.a1).toMatchObject({
				state: "completed",
				durationMs: 60_000,
				resultPreview: "done",
			});
			expect(runs.a2?.state).toBe("steered");
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("a file that is not there reads as no helpers", async () => {
		expect(await new SessionStore().readAgentRuns("/nowhere/session.jsonl")).toEqual({});
	});
});
