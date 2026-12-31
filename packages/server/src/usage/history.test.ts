import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deletedSessionsPath, recordDeletedSession } from "./deleted-sessions.ts";
import { readUsageHistory } from "./history.ts";

function message(timestamp: string, model: string, usage: Record<string, unknown>): string {
	return JSON.stringify({
		type: "message",
		timestamp,
		message: { role: "assistant", provider: "anthropic", model, usage },
	});
}

const usage = (output: number, cost: number) => ({
	input: 1,
	output,
	reasoning: 0,
	cacheRead: 2,
	cacheWrite: 3,
	cost: { total: cost },
});

async function root(): Promise<string> {
	const base = await mkdtemp(join(tmpdir(), "usage-history-"));
	const project = join(base, "--project--");
	await mkdtemp(project).catch(() => undefined);
	await Bun.write(join(project, ".keep"), "");
	return base;
}

describe("readUsageHistory", () => {
	test("includes deleted rows, skips live duplicates, and tolerates bad lines", async () => {
		const base = await root();
		const transcript = join(base, "--project--", "deleted.jsonl");
		await writeFile(
			transcript,
			[
				JSON.stringify({ type: "session", id: "deleted", cwd: "/work" }),
				message(new Date().toISOString(), "opus", usage(5, 1)),
			].join("\n"),
		);
		const path = deletedSessionsPath(base);
		await recordDeletedSession(path, transcript, "Deleted title");
		await recordDeletedSession(path, transcript, "Deleted title");
		await writeFile(path, `${await Bun.file(path).text()}bad line\n{}\n`);
		const live = await readUsageHistory({ roots: [base], deletedSessionsPath: path });
		expect(live.rows).toHaveLength(1);
		expect(live.rows[0]?.cost).toBe(1);
		await import("node:fs/promises").then(({ rm }) => rm(transcript));
		const deleted = await readUsageHistory({ roots: [base], deletedSessionsPath: path });
		expect(deleted.sessions).toBe(1);
		expect(deleted.rows[0]).toMatchObject({ cost: 1, output: 5, title: "Deleted title" });
		const excluded = await readUsageHistory({
			roots: [base],
			deletedSessionsPath: path,
			days: 1,
			now: Date.now() + 3 * 86_400_000,
		});
		expect(excluded.sessions).toBe(0);
		const continued = join(base, "--project--", "continued.jsonl");
		await writeFile(
			continued,
			[
				JSON.stringify({ type: "session", id: "deleted", cwd: "/work" }),
				message(new Date().toISOString(), "opus", usage(2, 0.5)),
			].join("\n"),
		);
		const imported = await readUsageHistory({ roots: [base], deletedSessionsPath: path });
		expect(imported.rows[0]).toMatchObject({ cost: 1.5, output: 7 });
	});
	test("merges by day and model, and honours the day window", async () => {
		const base = await root();
		const project = join(base, "--project--");
		const today = new Date().toLocaleDateString("en-CA");
		const now = Date.now();
		const stamp = (offsetDays: number) => new Date(now - offsetDays * 86_400_000).toISOString();
		await writeFile(
			join(project, "a.jsonl"),
			[
				JSON.stringify({ type: "session", id: "sess-a", cwd: "/work", timestamp: stamp(0) }),
				message(stamp(0), "opus", usage(10, 1)),
				message(stamp(0), "opus", usage(5, 0.5)),
				message(stamp(0), "haiku", usage(1, 0.01)),
				message(stamp(9), "opus", usage(100, 9)),
				"not json",
			].join("\n"),
			"utf8",
		);

		const all = await readUsageHistory({ roots: [base] });
		expect(all.scanned).toBe(1);
		expect(all.sessions).toBe(1);
		const opusToday = all.rows.find((row) => row.date === today && row.model === "opus");
		expect(opusToday).toMatchObject({
			output: 15,
			cost: 1.5,
			messages: 2,
			sessionId: "sess-a",
			cwd: "/work",
		});
		expect(all.rows.filter((row) => row.date === today)).toHaveLength(2);
		expect(all.rows).toHaveLength(3);

		const recent = await readUsageHistory({ roots: [base], days: 2 });
		expect(recent.rows).toHaveLength(2);
		expect(recent.days).toBe(2);
	});

	test("a session copied into an earlier root counts once, from that root", async () => {
		const writable = await root();
		const original = await root();
		const stamp = new Date().toISOString();
		const header = JSON.stringify({
			type: "session",
			id: "sess-b",
			cwd: "/work",
			timestamp: stamp,
		});
		const before = [header, message(stamp, "opus", usage(10, 1))];
		await writeFile(join(original, "--project--", "b.jsonl"), before.join("\n"), "utf8");
		await writeFile(
			join(writable, "--project--", "b.jsonl"),
			[...before, message(stamp, "opus", usage(5, 0.5))].join("\n"),
			"utf8",
		);

		const result = await readUsageHistory({ roots: [writable, original] });
		expect(result.sessions).toBe(1);
		expect(result.rows).toHaveLength(1);
		expect(result.rows[0]).toMatchObject({ output: 15, cost: 1.5, messages: 2 });
		// Deleting the copy keeps its usage in its place, ahead of the older original.
		const path = deletedSessionsPath(writable);
		await recordDeletedSession(path, join(writable, "--project--", "b.jsonl"));
		await rm(join(writable, "--project--", "b.jsonl"));
		const deleted = await readUsageHistory({
			roots: [writable, original],
			deletedSessionsPath: path,
		});
		expect(deleted.sessions).toBe(1);
		expect(deleted.rows[0]).toMatchObject({ output: 15, cost: 1.5 });
	});
});
