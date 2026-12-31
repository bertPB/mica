import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MicaError, type SessionSummary } from "@mica/protocol";
import { type DispatchContext, dispatch, ModelCache } from "../dispatch.ts";

/**
 * A context with only what the file commands touch.
 *
 * `dispatch` reaches for `ctx.store.find` and nothing else on this path, so the rest is
 * deliberately absent — a fuller fake would only hide which parts are actually used.
 */
function contextFor(summary: SessionSummary): DispatchContext {
	return {
		store: { find: async (id: string) => (id === summary.id ? summary : null) },
		models: new ModelCache(),
	} as unknown as DispatchContext;
}

describe("the file commands", () => {
	let base: string;
	let outside: string;
	let summary: SessionSummary;
	let ctx: DispatchContext;

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), "mica-files-dispatch-"));
		const repo = join(base, "repo");
		await mkdir(join(repo, "src"), { recursive: true });
		await writeFile(join(repo, "src", "a.ts"), "export const a = 1;\n");

		const sessionPath = join(base, "sessions", "2026_abc.jsonl");
		await mkdir(join(base, "sessions", "2026_abc", "local"), { recursive: true });
		await writeFile(sessionPath, "");
		await writeFile(join(base, "sessions", "2026_abc", "local", "plan.md"), "# plan\n");

		outside = await mkdtemp(join(tmpdir(), "mica-files-dispatch-outside-"));
		await writeFile(join(outside, "outside.txt"), "outside\n");

		summary = {
			id: "s1",
			path: sessionPath,
			cwd: repo,
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		};
		ctx = contextFor(summary);
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});

	test("listing with no path returns both roots and the artifacts path", async () => {
		const result = (await dispatch({ command: "listFiles", sessionId: "s1" }, ctx)) as {
			roots: { label: string; path: string }[];
			artifactsRoot: string;
		};
		expect(result.roots.map((root) => root.label)).toEqual(["repo", "artifacts"]);
		expect(result.artifactsRoot).toBe(join(summary.path.replace(/\.jsonl$/, ""), "local"));
	});

	test("a refused checkout is not discovered by Files, Git, or a new terminal", async () => {
		const saved = { ...summary, workspaceOriginCwd: summary.cwd };
		const invalid = new MicaError("invalid_request", "the session repository has changed");
		const blocked = {
			...contextFor(saved),
			store: {
				find: async () => saved,
				validateWorkspaceAttachment: async () => {
					throw invalid;
				},
			},
			socket: {},
			hub: { isSubscribed: () => true },
			supervisor: { get: () => null, liveSessions: () => [] },
		} as unknown as DispatchContext;
		const artifactsRoot = join(summary.path.replace(/\.jsonl$/, ""), "local");
		expect(await dispatch({ command: "listFiles", sessionId: saved.id }, blocked)).toEqual({
			roots: [{ label: "artifacts", path: artifactsRoot }],
			artifactsRoot,
		});
		const git = { cwd: saved.cwd, sessionId: saved.id };
		const paths = ["src/a.ts"];
		for (const command of [
			{ command: "gitChanges" },
			{ command: "gitFileDiff", path: "src/a.ts", side: "unstaged" },
			{ command: "gitStage", paths },
			{ command: "gitUnstage", paths },
			{ command: "gitDiscard", paths },
			{ command: "gitCommit", message: "test" },
			{ command: "gitFetch" },
			{ command: "gitPull" },
			{ command: "gitPush" },
			{ command: "gitPublish" },
		] as const) {
			await expect(dispatch({ ...command, ...git }, blocked)).rejects.toThrow(invalid.message);
		}
		for (const path of [saved.cwd, join(saved.cwd, "src")]) {
			await expect(
				dispatch({ command: "listFiles", sessionId: saved.id, path }, blocked),
			).rejects.toThrow(invalid.message);
		}
		for (const [path, name] of [
			[artifactsRoot, "plan.md"],
			[outside, "outside.txt"],
		]) {
			await expect(
				dispatch({ command: "listFiles", sessionId: saved.id, path }, blocked),
			).resolves.toMatchObject({ listing: { entries: [expect.objectContaining({ name })] } });
		}
		await expect(
			dispatch({ command: "gitChanges", cwd: outside, sessionId: saved.id }, blocked),
		).rejects.toThrow("the session working directory has changed");
		await expect(
			dispatch({ command: "openTerminal", sessionId: saved.id, cols: 80, rows: 24 }, blocked),
		).rejects.toThrow(invalid.message);
		await expect(
			dispatch({ command: "gitChanges", cwd: saved.cwd }, blocked),
		).resolves.toMatchObject({ status: "no_repo" });
	});

	test("repo-tree expansion validates a cached path after the cwd symlink is retargeted", async () => {
		const cwd = join(base, "linked-cwd");
		await symlink(summary.cwd, cwd);
		const original = await realpath(cwd);
		const saved = { ...summary, cwd, workspaceOriginCwd: cwd };
		const linked = {
			...contextFor(saved),
			store: {
				find: async () => saved,
				validateWorkspaceAttachment: async () => {
					if ((await realpath(cwd)) !== original) {
						throw new MicaError("invalid_request", "the session repository has changed");
					}
				},
			},
		} as unknown as DispatchContext;
		const listing = { command: "listFiles", sessionId: saved.id, path: original } as const;
		const expansion = { ...listing, scope: "repo-tree" } as const;
		await expect(dispatch(expansion, linked)).resolves.toHaveProperty("listing");
		await rm(cwd);
		await symlink(outside, cwd);
		await expect(dispatch(expansion, linked)).rejects.toThrow("the session repository has changed");
		await expect(dispatch(listing, linked)).resolves.toHaveProperty("listing");
	});

	test("listing a directory returns its entries", async () => {
		const result = (await dispatch(
			{ command: "listFiles", sessionId: "s1", path: summary.cwd },
			ctx,
		)) as { listing: { entries: { name: string }[] } };
		expect(result.listing.entries.map((entry) => entry.name)).toContain("src");
	});

	test("reading a file returns its text", async () => {
		const result = (await dispatch(
			{ command: "readFile", sessionId: "s1", path: join(summary.cwd, "src", "a.ts") },
			ctx,
		)) as { kind: string; content: string };
		expect(result.kind).toBe("text");
		expect(result.content).toContain("export const a");
	});

	test("an artifact reads through the second root", async () => {
		const artifact = join(summary.path.replace(/\.jsonl$/, ""), "local", "plan.md");
		const result = (await dispatch(
			{ command: "readFile", sessionId: "s1", path: artifact },
			ctx,
		)) as {
			kind: string;
			content: string;
		};
		expect(result.content).toContain("# plan");
	});

	test("stat returns size and mtime", async () => {
		const result = (await dispatch(
			{ command: "statFile", sessionId: "s1", path: join(summary.cwd, "src", "a.ts") },
			ctx,
		)) as { size: number; modifiedAt: number };
		expect(result.size).toBeGreaterThan(0);
	});

	test("every command reaches a path outside the roots", async () => {
		const outsideFile = join(outside, "outside.txt");
		const read = (await dispatch(
			{ command: "readFile", sessionId: "s1", path: outsideFile },
			ctx,
		)) as { kind: string; content: string };
		expect(read.kind).toBe("text");
		expect(read.content).toContain("outside");

		const stat = (await dispatch(
			{ command: "statFile", sessionId: "s1", path: outsideFile },
			ctx,
		)) as { size: number; modifiedAt: number };
		expect(stat.size).toBeGreaterThan(0);
		expect(stat.modifiedAt).toBeGreaterThan(0);

		const listing = (await dispatch(
			{ command: "listFiles", sessionId: "s1", path: outside },
			ctx,
		)) as { listing: { entries: { name: string }[] } };
		expect(listing.listing.entries.map((entry) => entry.name)).toEqual(["outside.txt"]);
	});

	test("an unknown session is not found", async () => {
		expect(
			dispatch({ command: "readFile", sessionId: "nope", path: "/anything" }, ctx),
		).rejects.toThrow(/no session/);
	});
});

/**
 * A session that never wrote an artifact.
 *
 * The common case: omp creates that directory on the first artifact, and most sessions
 * never write one. Returning it anyway put a red "no file at …" under an "artifacts"
 * heading on every such session, which teaches a reader to ignore the one place errors
 * appear.
 */
describe("a session with no artifacts", () => {
	let base: string;
	let ctx: DispatchContext;

	beforeAll(async () => {
		base = await mkdtemp(join(tmpdir(), "mica-no-artifacts-"));
		const repo = join(base, "repo");
		await mkdir(repo, { recursive: true });
		const sessionPath = join(base, "sessions", "2026_bare.jsonl");
		await mkdir(join(base, "sessions"), { recursive: true });
		await writeFile(sessionPath, "");
		// Deliberately no <session>/local directory.

		const summary = {
			id: "bare",
			path: sessionPath,
			cwd: repo,
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 0,
			sizeBytes: 0,
		} as SessionSummary;
		ctx = {
			store: { find: async () => summary },
			models: new ModelCache(),
		} as unknown as DispatchContext;
	});

	afterAll(async () => {
		await rm(base, { recursive: true, force: true });
	});

	test("only the repo root is offered, with the artifacts path kept separately", async () => {
		const result = (await dispatch({ command: "listFiles", sessionId: "bare" }, ctx)) as {
			roots: { label: string }[];
			artifactsRoot: string;
		};
		expect(result.roots.map((root) => root.label)).toEqual(["repo"]);
		expect(result.artifactsRoot).toBe(join(base, "sessions", "2026_bare", "local"));
	});
});
