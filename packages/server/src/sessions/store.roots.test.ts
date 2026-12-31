import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "./store.ts";

/*
 * Conversations from before the move to base Pi live under omp's directory,
 * while the host writes under base Pi's. Both are listed. Only one is written.
 */

const line = (object: Record<string, unknown>) => JSON.stringify(object);

async function transcript(
	dir: string,
	name: string,
	options: { title?: string; messages?: number } = {},
): Promise<string> {
	await mkdir(dir, { recursive: true });
	const path = join(dir, name);
	const lines: string[] = [];
	if (options.title !== undefined) {
		lines.push(
			line({
				type: "title",
				v: 1,
				title: options.title,
				updatedAt: "2026-07-01T12:00:00.000Z",
				pad: " ".repeat(32),
			}),
		);
	}
	lines.push(
		line({
			type: "session",
			version: 3,
			id: name.replace(/\.jsonl$/, ""),
			timestamp: "2026-07-01T12:00:00.000Z",
			cwd: "/work/a",
		}),
	);
	for (let index = 0; index < (options.messages ?? 1); index += 1) {
		lines.push(
			line({
				type: "message",
				id: `m${index}`,
				parentId: index === 0 ? null : `m${index - 1}`,
				timestamp: "2026-07-01T12:00:00.001Z",
				message: { role: index % 2 === 0 ? "user" : "assistant", content: "hi" },
			}),
		);
	}
	await writeFile(path, `${lines.join("\n")}\n`);
	return path;
}

describe("listing more than one root", () => {
	test("concurrent full listings share a scan but settled results are not cached", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-listing-"));
		const project = join(base, "-project");
		await transcript(project, "first.jsonl");
		const store = new SessionStore({ sessionsRoot: base, readInWorker: true });
		try {
			const first = store.list();
			expect(store.list()).toBe(first);
			const filtered = store.list({ cwd: "/elsewhere" });
			expect(filtered).not.toBe(first);
			const complete = store.list({ requireComplete: true });
			expect(complete).not.toBe(first);
			expect((await first).sessions).toHaveLength(1);
			expect((await filtered).sessions).toHaveLength(0);
			expect((await complete).sessions).toHaveLength(1);
			await transcript(project, "second.jsonl");
			const next = store.list();
			expect(next).not.toBe(first);
			expect((await next).sessions).toHaveLength(2);
		} finally {
			store.close();
		}
	});

	test("sessions from every root appear, newest first", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-roots-"));
		const writable = join(base, "pi-sessions");
		const readOnly = join(base, "omp-sessions");
		const current = await transcript(join(writable, "-project"), "current.jsonl", { messages: 2 });
		const older = await transcript(join(readOnly, "-project"), "older.jsonl", {
			title: "from before the move",
			messages: 3,
		});

		const store = new SessionStore({ sessionsRoot: writable, extraRoots: [readOnly] });
		const { sessions, skippedProjects } = await store.list();

		expect(skippedProjects).toBe(0);
		expect(new Set(sessions.map((entry) => entry.path))).toEqual(new Set([current, older]));
		const olderSummary = sessions.find((entry) => entry.path === older);
		expect(olderSummary?.title).toBe("from before the move");
		expect(olderSummary?.messageCount).toBe(3);
	});

	test("a root that does not exist is not an error", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-roots-"));
		const writable = join(base, "pi-sessions");
		await transcript(join(writable, "-project"), "current.jsonl");

		const store = new SessionStore({
			sessionsRoot: writable,
			extraRoots: [join(base, "never-existed")],
		});
		await expect(store.list()).resolves.toMatchObject({ skippedProjects: 0 });
		expect((await store.list()).sessions).toHaveLength(1);
	});

	test("no roots at all is empty rather than a failure", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-roots-"));
		const store = new SessionStore({
			sessionsRoot: join(base, "missing"),
			extraRoots: [join(base, "also-missing")],
		});
		await expect(store.list()).resolves.toEqual({ sessions: [], skippedProjects: 0 });
	});
});

describe("one conversation, chosen by a rule rather than by luck", () => {
	/*
	 * Two files can carry the same id in the same root: a project directory
	 * renamed, a copy made by hand, a restore from a backup. Whichever the
	 * filesystem happened to enumerate first used to win, so `find`, attach and
	 * delete could aim at a different file from one run to the next.
	 */
	test("within one root the newest wins, every time", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-roots-"));
		const writable = join(base, "pi-sessions");
		const older = await transcript(join(writable, "-project-a"), "same.jsonl", { messages: 1 });
		const newer = await transcript(join(writable, "-project-b"), "same.jsonl", { messages: 2 });
		await utimes(older, new Date(1_000_000), new Date(1_000_000));
		await utimes(newer, new Date(2_000_000), new Date(2_000_000));

		const store = new SessionStore({ sessionsRoot: writable });
		for (let attempt = 0; attempt < 3; attempt += 1) {
			const { sessions } = await store.list();
			expect(sessions).toHaveLength(1);
			expect(sessions[0]?.path).toBe(newer);
		}
	});

	test("a writable copy still beats a newer read-only original", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-roots-"));
		const writable = join(base, "pi-sessions");
		const readOnly = join(base, "omp-sessions");
		const copy = await transcript(join(writable, "-project"), "same.jsonl", { messages: 1 });
		const original = await transcript(join(readOnly, "-project"), "same.jsonl", { messages: 1 });
		// The original is the newer file, and it still loses: it is the one we
		// never write to, so it cannot be the live conversation.
		await utimes(copy, new Date(1_000_000), new Date(1_000_000));
		await utimes(original, new Date(9_000_000), new Date(9_000_000));

		const store = new SessionStore({ sessionsRoot: writable, extraRoots: [readOnly] });
		const { sessions } = await store.list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.path).toBe(copy);
	});

	test("two files of the same age fall back to the path, so the answer is stable", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-roots-"));
		const writable = join(base, "pi-sessions");
		const first = await transcript(join(writable, "-project-a"), "same.jsonl", { messages: 1 });
		const second = await transcript(join(writable, "-project-b"), "same.jsonl", { messages: 1 });
		await utimes(first, new Date(5_000_000), new Date(5_000_000));
		await utimes(second, new Date(5_000_000), new Date(5_000_000));

		const store = new SessionStore({ sessionsRoot: writable });
		const { sessions } = await store.list();
		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.path).toBe([first, second].sort()[0]);
	});
});

describe("which sessions may be written to", () => {
	/*
	 * The host cannot open an omp transcript at all, so attaching to one would
	 * spawn a process only to fail. The supervisor asks this before it tries.
	 */
	test("only the writable root counts", () => {
		const store = new SessionStore({
			sessionsRoot: "/roots/pi/sessions",
			extraRoots: ["/roots/omp/sessions"],
		});

		expect(store.isWritable("/roots/pi/sessions/-project/a.jsonl")).toBe(true);
		expect(store.isWritable("/roots/omp/sessions/-project/a.jsonl")).toBe(false);
		expect(store.isWritable("/somewhere/else/a.jsonl")).toBe(false);
		expect(store.deletionRoots).toEqual(["/roots/pi/sessions", "/roots/omp/sessions"]);
	});

	test("a path that merely starts with the root's name is not inside it", () => {
		const store = new SessionStore({ sessionsRoot: "/roots/pi/sessions" });
		expect(store.isWritable("/roots/pi/sessions-elsewhere/a.jsonl")).toBe(false);
	});

	test("traversal out of the root does not count as inside it", () => {
		const store = new SessionStore({ sessionsRoot: "/roots/pi/sessions" });
		expect(store.isWritable("/roots/pi/sessions/../omp/a.jsonl")).toBe(false);
	});
});

describe("a helper's own transcript is not a conversation", () => {
	/*
	 * The subagents extension gives every helper a session of its own in the same
	 * store, so the sidebar filled with work nobody started. Base Pi writes a parent
	 * for a fork as well, so the parent alone cannot tell them apart: the extension
	 * also names a helper before it has said anything.
	 */
	async function child(
		dir: string,
		name: string,
		named: boolean,
		parentSession = "/roots/pi/sessions/-project/parent.jsonl",
	): Promise<void> {
		await mkdir(dir, { recursive: true });
		const lines = [
			line({
				type: "session",
				version: 3,
				id: name.replace(/\.jsonl$/, ""),
				timestamp: "2026-07-01T12:00:00.000Z",
				cwd: "/work/a",
				parentSession,
			}),
		];
		if (named) lines.push(line({ type: "session_info", id: "s", name: "general-purpose#a1" }));
		lines.push(
			line({
				type: "message",
				id: "m0",
				parentId: null,
				timestamp: "2026-07-01T12:00:00.001Z",
				message: { role: "user", content: "do the work" },
			}),
		);
		if (!named) lines.push(line({ type: "session_info", id: "s", name: "my branch" }));
		await writeFile(join(dir, name), `${lines.join("\n")}\n`);
	}

	test("a machine-named child is left out, a forked one is kept", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-children-"));
		const root = join(base, "sessions");
		await transcript(join(root, "-project"), "parent.jsonl", { messages: 2 });
		await child(join(root, "-project"), "helper.jsonl", true);
		await child(join(root, "-project"), "fork.jsonl", false);

		const store = new SessionStore({ sessionsRoot: root });
		const { sessions } = await store.list();
		const ids = sessions.map((session) => session.id).sort();

		expect(ids).toEqual(["fork", "parent"]);
	});

	/*
	 * A hidden transcript is still read to find out that it is hidden.
	 *
	 * Keeping only the listed paths threw those reads away, so every refresh read
	 * every helper again. A store holding gigabytes of them spent the whole listing
	 * doing it, which is what made the sidebar slow.
	 */
	test("the scan of a hidden helper is kept for the next listing", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-children-"));
		const root = join(base, "sessions");
		const cachePath = join(base, "session-scans.json");
		await transcript(join(root, "-project"), "parent.jsonl", { messages: 2 });
		await child(join(root, "-project"), "helper.jsonl", true);

		const store = new SessionStore({ sessionsRoot: root, scanCachePath: cachePath });
		await store.list();

		const cached = JSON.parse(await readFile(cachePath, "utf8")) as {
			entries: Record<string, unknown>;
		};
		const paths = Object.keys(cached.entries);
		expect(paths).toContain(join(root, "-project", "helper.jsonl"));
		expect(paths).toContain(join(root, "-project", "parent.jsonl"));
	});

	/*
	 * Hidden from every listing means nothing else can find them, so a delete needs
	 * its own way in. It claims exactly what the listing rejects.
	 */
	test("finds the helpers one conversation left behind, and nobody else's", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-helper-find-"));
		const root = join(base, "sessions");
		const parent = join(root, "-project", "parent.jsonl");
		await transcript(join(root, "-project"), "parent.jsonl", { messages: 2 });
		await transcript(join(root, "-project"), "other.jsonl", { messages: 1 });
		await child(join(root, "-project"), "helper.jsonl", true, parent);
		await child(join(root, "-project"), "fork.jsonl", false, parent);
		await child(
			join(root, "-project"),
			"stranger.jsonl",
			true,
			join(root, "-project", "other.jsonl"),
		);

		const store = new SessionStore({ sessionsRoot: root });
		const found = await store.helperTranscriptsOf(parent);

		expect(found).toEqual([join(root, "-project", "helper.jsonl")]);
	});

	/*
	 * The claim is destructive, so it asks for more than the listing does. A fork of a
	 * conversation that had said nothing yet, renamed before its own first message,
	 * satisfies everything the listing asks. Deleting it with the parent would take
	 * somebody's conversation, so the extension's own name shape is required too.
	 */
	test("does not claim a fork that was named before it said anything", async () => {
		const base = mkdtempSync(join(tmpdir(), "mica-early-fork-"));
		const root = join(base, "sessions");
		const parent = join(root, "-project", "parent.jsonl");
		await transcript(join(root, "-project"), "parent.jsonl", { messages: 2 });

		/* Named at birth, parented, and named the way a person names a branch. */
		await mkdir(join(root, "-project"), { recursive: true });
		await writeFile(
			join(root, "-project", "early-fork.jsonl"),
			`${[
				line({
					type: "session",
					version: 3,
					id: "early-fork",
					timestamp: "2026-07-01T12:00:00.000Z",
					cwd: "/work/a",
					parentSession: parent,
				}),
				line({ type: "session_info", id: "s", name: "my branch" }),
				line({
					type: "message",
					id: "m0",
					parentId: null,
					timestamp: "2026-07-01T12:00:00.001Z",
					message: { role: "user", content: "carry on" },
				}),
			].join("\n")}\n`,
		);

		const store = new SessionStore({ sessionsRoot: root });
		expect(await store.helperTranscriptsOf(parent)).toEqual([]);
	});
});
