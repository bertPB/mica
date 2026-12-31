import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubRef } from "@mica/protocol";
import { deleteSessionFiles } from "./delete.ts";
import { SessionStore } from "./store.ts";

const roots: string[] = [];
const stores: SessionStore[] = [];
const pull: GitHubRef = { owner: "example", repo: "project", kind: "pull", number: 1 };
const issue: GitHubRef = { ...pull, kind: "issues" };

afterEach(async () => {
	for (const store of stores.splice(0)) store.close();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "mica-github-"));
	roots.push(root);
	const project = join(root, "project");
	await mkdir(project);
	return {
		root,
		store(readInWorker = false, extraRoots: string[] = []) {
			const store = new SessionStore({ sessionsRoot: root, readInWorker, extraRoots });
			stores.push(store);
			return store;
		},
		async transcript(
			id: string,
			{ chat = false, parentSessionPath }: { chat?: boolean; parentSessionPath?: string } = {},
		) {
			const path = join(project, `${id}.jsonl`);
			const lines: unknown[] = [
				{
					type: "session",
					version: 3,
					id,
					cwd: root,
					timestamp: new Date().toISOString(),
					parentSessionPath,
				},
			];
			if (chat)
				lines.push({
					type: "custom",
					customType: "mica-experience",
					data: { experience: "chat" },
				});
			await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
			return path;
		},
	};
}

test("GitHub links are canonical, explicit, and persist across stores and worker listings", async () => {
	const f = await fixture();
	const path = await f.transcript("code");
	const store = f.store();
	const otherRepo = { ...pull, repo: "other" };
	const before = await stat(path);
	await Promise.all([
		store.setGitHubLink("code", { ...pull, owner: "Example", repo: "PROJECT" }, true),
		store.setGitHubLink("code", issue, true),
		store.setGitHubLink("code", pull, true),
		store.setGitHubLink("code", otherRepo, true),
	]);
	await f.transcript("fork", { parentSessionPath: path });
	const reopened = f.store(true);
	const { sessions } = await reopened.list({ cwd: f.root });
	expect(sessions.find(({ id }) => id === "code")?.githubLinks).toEqual([pull, issue, otherRepo]);
	expect(await reopened.githubLinks("fork")).toEqual([]);
	expect(await reopened.setGitHubLink("code", pull, false)).toEqual([issue, otherRepo]);
	expect((await store.findByPath(path))?.githubLinks).toEqual([issue, otherRepo]);
	expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
	await deleteSessionFiles(f.root, { path });
	await expect(stat(join(path.slice(0, -6), "github-links.json"))).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect(await reopened.githubLinks("code")).toEqual([]);
});

test("a GitHub write supersedes an in-flight workspace scan", async () => {
	const f = await fixture();
	await f.transcript("code");
	const store = f.store();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const original = store.githubLinksForPath.bind(store);
	let first = true;
	store.githubLinksForPath = async (path) => {
		const links = await original(path);
		if (first) {
			first = false;
			entered.resolve();
			await release.promise;
		}
		return links;
	};
	const options = { cwd: f.root };
	const stale = store.list(options);
	try {
		expect(store.list(options)).toBe(stale);
		await entered.promise;
		await store.setGitHubLink("code", pull, true);
		const fresh = store.list(options);
		expect(fresh).not.toBe(stale);
		expect((await fresh).sessions[0]?.githubLinks).toEqual([pull]);
	} finally {
		release.resolve();
		await stale;
	}
});

test("GitHub link mutation rejects missing and Chat sessions", async () => {
	const f = await fixture();
	await f.transcript("chat", { chat: true });
	const store = f.store();
	expect(await store.githubLinks("chat")).toEqual([]);
	await expect(store.setGitHubLink("chat", pull, true)).rejects.toMatchObject({
		code: "invalid_state",
	});
	await expect(store.setGitHubLink("missing", pull, false)).rejects.toMatchObject({
		code: "session_not_found",
	});
});

test("Legacy GitHub links stay out of the extra root and survive import", async () => {
	const writable = await fixture();
	const legacy = await fixture();
	const path = await legacy.transcript("legacy");
	const store = writable.store(true, [legacy.root]);
	expect(await store.setGitHubLink("legacy", pull, true)).toEqual([pull]);
	expect(await readdir(join(legacy.root, "project"))).toEqual(["legacy.jsonl"]);
	expect(await store.githubLinks("legacy")).toEqual([pull]);
	const imported = await store.importForContinuation(path);
	expect((await store.findByPath(imported))?.githubLinks).toEqual([pull]);
	await store.removeGitHubLinksForPath(path);
	expect(await store.githubLinksForPath(imported)).toEqual([]);
});

test("Fresh live Code sessions can link before their transcript exists", async () => {
	const f = await fixture();
	const store = f.store();
	const live = {
		id: "fresh",
		path: join(f.root, "project", "fresh.jsonl"),
		experience: "code" as const,
	};
	const sidecar = join(f.root, "project", "fresh", "github-links.json");
	await expect(store.setGitHubLink("wrong-id", pull, true, live)).rejects.toMatchObject({
		code: "session_not_found",
	});
	await expect(
		store.setGitHubLink(live.id, pull, true, {
			...live,
			path: join(f.root, "..", "outside.jsonl"),
		}),
	).rejects.toMatchObject({ code: "session_not_found" });
	await expect(
		store.setGitHubLink(live.id, pull, true, { ...live, experience: "chat" }),
	).rejects.toMatchObject({ code: "invalid_state" });
	expect(await store.setGitHubLink(live.id, pull, false, live)).toEqual([]);
	await expect(stat(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await store.setGitHubLink(live.id, pull, true, live)).toEqual([pull]);
	expect(await store.githubLinksForPath(live.path)).toEqual([pull]);
	await store.removeGitHubLinksForPath(live.path);
	await expect(stat(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
	await store.setGitHubLink(live.id, issue, true, live);
	await f.transcript(live.id);
	expect(await store.githubLinks(live.id)).toEqual([issue]);
	expect(await store.setGitHubLink(live.id, issue, false)).toEqual([]);
	await expect(stat(sidecar)).rejects.toMatchObject({ code: "ENOENT" });
});

test("GitHub links are capped without blocking duplicate attaches or unlinks", async () => {
	const f = await fixture();
	await f.transcript("code");
	const store = f.store();
	const refs = Array.from({ length: 20 }, (_, index) => ({ ...pull, number: index + 1 }));
	await Promise.all(refs.map((ref) => store.setGitHubLink("code", ref, true)));
	expect(await store.setGitHubLink("code", pull, true)).toHaveLength(20);
	await expect(store.setGitHubLink("code", issue, true)).rejects.toMatchObject({
		code: "invalid_state",
	});
	expect(await store.setGitHubLink("code", pull, false)).toHaveLength(19);
	expect(await store.setGitHubLink("code", issue, true)).toHaveLength(20);
});
