import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readDefaultModel } from "../settings/model-roles.ts";
import { SettingsStore } from "../settings/store.ts";
import { ProjectTrust, repositoryOf } from "./project-trust.ts";

let root: string;
let agentDir: string;

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "project-trust-")));
	agentDir = join(root, "agent");
	await mkdir(agentDir);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });

async function put(path: string, content: string): Promise<void> {
	await mkdir(dirname(join(root, path)), { recursive: true });
	await writeFile(join(root, path), content);
}

async function repository(name: string): Promise<string> {
	const path = join(root, name);
	git("init", "-b", "main", path);
	git(
		"-C",
		path,
		"-c",
		"user.name=a",
		"-c",
		"user.email=a@b.c",
		"commit",
		"--allow-empty",
		"-m",
		"a",
	);
	await put(`${name}/.pi/extensions/own.ts`, "");
	return path;
}

const trustWith = (folders: string[] = [], complete = true, onAsk?: (before: number) => void) =>
	new ProjectTrust({
		agentDir,
		adoptedPath: join(root, "state", "adopted"),
		inUse: async (before) => {
			onAsk?.(before);
			return { folders, complete };
		},
	});

test("a repository is asked about once, with everything it brings along", async () => {
	const repo = await repository("repo");
	await put("repo/.mcp.json", '{"mcpServers":{"docs":{"command":"npx","args":["docs-mcp"]}}}');
	await put(
		"repo/.pi/settings.json",
		'{"packages":["npm:own"],"extensions":["tools/x.ts"],"shellPath":"./sh"}',
	);
	await put("repo/.agents/skills/deploy/SKILL.md", "");
	await put("repo/.agents/agents/helper.md", "");
	await put("repo/.pi/workflows/own.js", "");
	const trust = trustWith();

	expect(await trust.trusted(repo)).toBe(false);
	expect(await trust.question(repo)).toEqual({
		repository: repo,
		parts: [
			{ kind: "extensions", items: [{ name: "own.ts" }, { name: "tools/x.ts" }] },
			{ kind: "packages", items: [{ name: "npm:own" }] },
			{ kind: "mcpServers", items: [{ name: "docs", runs: "npx docs-mcp" }] },
			{ kind: "agents", items: [{ name: "helper.md" }] },
			{ kind: "workflows", items: [{ name: "own.js" }] },
			{ kind: "skills", items: [{ name: "deploy" }] },
			{ kind: "settings", items: [{ name: "shellPath" }] },
		],
	});

	await trust.decide(repo, true);
	expect(await trustWith().trusted(repo)).toBe(true);
	expect(await trustWith().question(repo)).toBeUndefined();
	expect(await trustWith().describe(repo)).toMatchObject({ repository: repo });
	await trust.decide(repo, false);
	expect(await trust.trusted(repo)).toBe(false);
	expect(await trust.question(repo)).toBeUndefined();
});

test("a repository that brings nothing along is not asked about, and not trusted for later", async () => {
	const repo = join(root, "plain");
	git("init", repo);
	const trust = trustWith();
	expect(await trust.question(repo)).toBeUndefined();
	expect(await trust.trusted(repo)).toBe(false);
	await put("plain/.pi/extensions/later.ts", "");
	expect(await trust.question(repo)).toBeDefined();
});

test("an answer covers the subfolders and worktrees of a repository, and nothing else in it", async () => {
	const repo = await repository("repo");
	const worktree = join(repo, ".worktrees", "one");
	git("-C", repo, "worktree", "add", worktree);
	const inner = await repository("repo/vendor/inner");
	const trust = trustWith();
	await trust.decide(worktree, true);

	expect(await trust.trusted(repo)).toBe(true);
	expect(await trust.trusted(join(repo, ".pi"))).toBe(true);
	expect(await trust.trusted(worktree)).toBe(true);
	expect(await trust.trusted(inner)).toBe(false);
	expect(await trust.question(inner)).toBeDefined();
});

test("a worktree of a bare repository belongs to it", async () => {
	const repo = await repository("repo");
	const bare = join(root, "bare.git");
	git("clone", "--bare", repo, bare);
	git("-C", bare, "worktree", "add", join(root, "wt"));
	expect(await repositoryOf(join(root, "wt"))).toBe(bare);
});

test("a folder that only claims to be a worktree is a folder of its own", async () => {
	const repo = await repository("repo");
	git("-C", repo, "worktree", "add", join(root, "real"));
	await put("claims/.git", await readFile(join(root, "real", ".git"), "utf8"));
	expect(await repositoryOf(join(root, "real"))).toBe(repo);
	expect(await repositoryOf(join(root, "claims"))).toBe(join(root, "claims"));
});

test("repositories in use before count as trusted, once, and keep an earlier answer", async () => {
	const used = await repository("used");
	const refused = await repository("refused");
	const later = await repository("later");
	await put("agent/trust.json", JSON.stringify({ [refused]: false }));
	const inUse = [join(used, ".pi"), refused, join(root, "gone")];
	expect(await trustWith(inUse).trusted(used)).toBe(true);
	const next = trustWith([later]);
	expect(await next.trusted(refused)).toBe(false);
	expect(await next.trusted(later)).toBe(false);
});

test("repositories in use are looked up again when some were missed, with the first time", async () => {
	const found = await repository("found");
	const missed = await repository("missed");
	const asked: number[] = [];
	const first = trustWith([found], false, (before) => asked.push(before));
	expect(await first.trusted(found)).toBe(true);
	expect(await first.trusted(missed)).toBe(false);
	await Bun.sleep(5);
	const second = trustWith([found, missed], true, (before) => asked.push(before));
	expect(await second.trusted(missed)).toBe(true);
	expect(asked[1]).toBe(asked[0]);
});

test("the setting for a new project answers when nobody has", async () => {
	const repo = await repository("repo");
	const other = await repository("other");
	const trust = trustWith();
	await trust.decide(other, false);
	const set = (value: string) =>
		put("agent/settings.json", JSON.stringify({ defaultProjectTrust: value }));
	await put("repo/.pi/settings.json", '{"defaultProjectTrust":"always"}');
	expect(await trust.trusted(repo)).toBe(false);

	await set("always");
	expect(await trust.trusted(repo)).toBe(true);
	expect(await trust.question(repo)).toBeUndefined();
	expect(await trust.trusted(other)).toBe(false);
	await set("never");
	expect(await trust.trusted(repo)).toBe(false);
	expect(await trust.question(repo)).toBeUndefined();
	await set("ask");
	expect(await trust.question(repo)).toBeDefined();
});

test("nothing loads while the answers cannot be read", async () => {
	const repo = await repository("repo");
	await trustWith().decide(repo, true);
	await put("agent/settings.json", '{"defaultProjectTrust":"always"}');
	await put("agent/trust.json", "{");
	expect(await trustWith().trusted(repo)).toBe(false);
});

test("names are one line of bounded length", async () => {
	const repo = await repository("repo");
	await put(`repo/.pi/settings.json`, JSON.stringify({ [`a\n\u202e${"b".repeat(500)}`]: 1 }));
	const settings = (await trustWith().question(repo))?.parts.find(
		({ kind }) => kind === "settings",
	);
	expect(settings?.items[0]?.name).toMatch(/^a {2}b{197}$/u);
	await Promise.all(Array.from({ length: 40 }, (_, n) => put(`repo/.pi/prompts/${n}.md`, "")));
	const prompts = (await trustWith().question(repo))?.parts.find(({ kind }) => kind === "prompts");
	expect(prompts).toMatchObject({ items: { length: 30 }, more: 10 });
});

test("the model a repository chooses counts only once it is trusted", async () => {
	const repo = await repository("repo");
	await put("repo/.pi/settings.json", '{"defaultProvider":"own","defaultModel":"m"}');
	await put("agent/settings.json", '{"defaultProvider":"mine","defaultModel":"m"}');
	const trust = trustWith();
	const settings = new SettingsStore({ agentDir, projectTrusted: (cwd) => trust.trusted(cwd) });
	expect((await readDefaultModel(settings, repo))?.model.provider).toBe("mine");
	await trust.decide(repo, true);
	expect((await readDefaultModel(settings, repo))?.model.provider).toBe("own");
});
