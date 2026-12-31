import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createMarketplaceSync, getMarketplaceInventory } from "./marketplace.ts";

let root: string;
afterEach(async () => rm(root, { force: true, recursive: true }));

async function put(path: string, value: unknown) {
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, JSON.stringify(value));
}

const stateFile = "pi-claude-marketplace/state.json";

test("reads installed and configured inventory separately across scopes without changing files", async () => {
	root = await mkdtemp(join(tmpdir(), "marketplace-inventory-"));
	const agent = join(root, "custom-agent");
	const cwd = join(root, "project");
	const project = join(cwd, ".pi");
	const marketplaceRoot = join(agent, "pi-claude-marketplace", "sources", "market");
	const manifestPath = join(marketplaceRoot, ".claude-plugin", "marketplace.json");
	const globalState = join(agent, stateFile);
	const projectState = join(project, stateFile);
	const globalConfig = join(agent, "claude-plugins.json");
	const localConfig = join(agent, "claude-plugins.local.json");
	const projectConfig = join(project, "claude-plugins.json");
	await put(manifestPath, {
		name: "market",
		plugins: [
			{
				name: "plugin",
				version: "2.0.0",
				description: "Useful tools",
				mcpServers: { env: { KEY: "secret" } },
			},
			{ name: "unknown", version: "2.0.0" },
			{ name: "loose", version: "v2.0.0" },
			{ name: "older", version: "0.9.0" },
			{ name: "equal", version: "1.0.0+build" },
		],
	});
	await put(globalState, {
		schemaVersion: 2,
		marketplaces: {
			market: {
				marketplaceRoot,
				manifestPath,
				lastUpdatedAt: "checked",
				lastChangedAt: "not checked",
				plugins: {
					plugin: {
						version: "1.0.0",
						enabled: false,
						installedAt: "installed",
						updatedAt: "changed",
						resolvedSha: "abcd",
						resources: { prompts: ["review"], mcpServers: ["server"], hooks: ["plugin"] },
						hookEntries: [{ event: "PreToolUse", matcher: "Bash", command: "secret" }],
						compatibility: { unsupported: ["lspServers"] },
					},
					unknown: { version: "abcdef" },
					loose: { version: "1.0.0" },
					older: { version: "1.0.0" },
					equal: { version: "1.0.0" },
				},
			},
		},
	});
	await put(projectState, {
		schemaVersion: 1,
		marketplaces: {
			market: {
				lastChangedAt: "not checked",
				source: "team/repo#release/v1",
				marketplaceRoot,
				manifestPath,
				plugins: {
					plugin: { version: "0.1.0", resources: { hooks: ["legacy-hooks"] } },
				},
			},
		},
	});
	await put(globalConfig, { marketplaces: { market: { source: "wrong/repo" } } });
	await put(localConfig, {
		marketplaces: { market: { source: "https://user:secret@example.com/token?key=secret" } },
	});
	await put(projectConfig, {
		plugins: { "plugin@market": { enabled: false }, "pending@market": { enabled: true } },
	});
	const files = [globalState, projectState, globalConfig, localConfig, projectConfig, manifestPath];
	const snapshot = () => Promise.all(files.map((file) => readFile(file, "utf8")));
	const before = await snapshot();
	const result = await getMarketplaceInventory(agent, cwd);
	expect(result.problems).toEqual([]);
	const [global, scoped] = result.marketplaces;
	expect(global).toMatchObject({
		name: "market",
		scope: "global",
		source: "example.com",
		checkedAt: "checked",
	});
	expect(global?.plugins[0]).toMatchObject({
		version: "1.0.0",
		enabled: false,
		catalogVersion: "2.0.0",
		installedAt: "installed",
		updatedAt: "changed",
		revision: "abcd",
		resources: { commands: ["review"], mcpServers: ["server"], hooks: ["PreToolUse (Bash)"] },
		unsupported: ["lspServers"],
	});
	expect(global?.plugins.slice(1).map((plugin) => plugin.catalogVersion)).toEqual(
		Array(4).fill(undefined),
	);
	expect(scoped).toMatchObject({
		name: "market",
		scope: "project",
		source: "team/repo#release/v1",
	});
	expect(scoped?.checkedAt).toBeUndefined();
	expect(scoped?.plugins[0]).toMatchObject({
		name: "plugin",
		version: "0.1.0",
		enabled: true,
		resources: { hooks: [], hookDetailsUnavailable: true },
	});
	expect(scoped?.plugins[0]?.catalogVersion).toBeUndefined();
	expect(scoped?.plugins[1]).toEqual({ name: "pending", installed: false });
	expect(JSON.stringify(result)).not.toContain("secret");
	expect((await getMarketplaceInventory(agent)).marketplaces).toEqual(
		result.marketplaces.slice(0, 1),
	);
	expect(await snapshot()).toEqual(before);
});

test("isolates malformed inputs and does not read escaped or unexpected catalog files", async () => {
	root = await mkdtemp(join(tmpdir(), "marketplace-inventory-"));
	const cwd = join(root, "project");
	const agent = join(root, "agent");
	const catalog = join(agent, "pi-claude-marketplace", "sources", "market");
	const manifestPath = join(catalog, ".claude-plugin", "marketplace.json");
	const external = join(root, "external.json");
	const invalid = join(cwd, ".pi", stateFile);
	await mkdir(dirname(invalid), { recursive: true });
	await writeFile(invalid, "not JSON secret");
	await put(join(cwd, ".pi", "claude-plugins.json"), {
		marketplaces: { project: { source: "owner/repo" } },
		plugins: { "configured@project": {} },
	});
	await put(external, { name: "market", plugins: [{ name: "plugin", version: "2.0.0" }] });
	await mkdir(dirname(manifestPath), { recursive: true });
	await symlink(external, manifestPath);
	await put(join(agent, stateFile), {
		schemaVersion: 2,
		marketplaces: {
			market: { marketplaceRoot: catalog, manifestPath, plugins: { plugin: { version: "1.0.0" } } },
		},
	});
	const result = await getMarketplaceInventory(agent, cwd);
	expect(result.problems.map(({ scope }) => scope)).toEqual(["global", "project"]);
	expect(result.unreadableScopes).toEqual(["project"]);
	expect(result.marketplaces[0]?.registered).toBe(true);
	expect(result.marketplaces[0]?.plugins[0]?.version).toBe("1.0.0");
	expect(result.marketplaces[0]?.plugins[0]?.catalogVersion).toBeUndefined();
	expect(result.marketplaces[1]).toEqual({
		name: "project",
		scope: "project",
		source: "owner/repo",
		plugins: [{ name: "configured", installed: undefined }],
	});
	expect(JSON.stringify(result.problems)).not.toContain("secret");
	await rm(invalid);
	await symlink(join(root, "missing-state.json"), invalid);
	const dangling = await getMarketplaceInventory(agent, cwd);
	expect(dangling.problems).toEqual(result.problems);
	expect(dangling.unreadableScopes).toEqual(["project"]);
	expect(dangling.marketplaces[1]).toEqual(result.marketplaces[1]);
});

test("syncs path marketplaces and installed plugins in their own scope", async () => {
	root = await mkdtemp(join(tmpdir(), "marketplace-sync-"));
	const agent = join(root, "agent");
	const storage = join(root, "pi-storage");
	await mkdir(storage);
	await symlink(storage, agent, "dir");
	const cwd = join(root, "project");
	const source = join(root, "catalog");
	const manifestPath = join(source, ".claude-plugin", "marketplace.json");
	let trusted = false;
	const { sync, stop } = createMarketplaceSync(agent, async () => trusted);
	const resolvedSource = join(source, "plugin");
	const old = "2020-01-01T00:00:00.000Z";
	const manifest = {
		name: "market",
		owner: { name: "fixture" },
		plugins: [{ name: "plugin", source: "./plugin", version: "2.0.0" }],
	};
	await put(manifestPath, manifest);
	await put(join(resolvedSource, ".claude-plugin", "plugin.json"), {
		name: "plugin",
		version: "2.0.0",
	});
	await mkdir(join(resolvedSource, "skills", "sample"), { recursive: true });
	await writeFile(
		join(resolvedSource, "skills", "sample", "SKILL.md"),
		"---\nname: sample\ndescription: Test skill\n---\nSample skill\n",
	);
	for (const scope of ["user", "project"]) {
		const directory = scope === "user" ? agent : join(cwd, ".pi");
		await put(join(directory, "claude-plugins.json"), {
			schemaVersion: 1,
			marketplaces: { market: { source, autoupdate: scope === "project" } },
			plugins: {},
		});
		await put(join(directory, stateFile), {
			schemaVersion: 2,
			marketplaces: {
				market: {
					name: "market",
					source,
					scope,
					addedFromCwd: cwd,
					manifestPath,
					marketplaceRoot: source,
					lastUpdatedAt: old,
					plugins: {
						plugin: {
							version: "1.0.0",
							resolvedSource,
							enabled: true,
							installedAt: old,
							updatedAt: old,
							resources: { skills: [], prompts: [], agents: [], mcpServers: [], hooks: [] },
							compatibility: { installable: true, notes: [], supported: [], unsupported: [] },
						},
					},
				},
			},
		});
	}
	const catalog = { type: "catalog", scope: "project", marketplace: "market" } as const;
	expect((await sync({ cwd, target: { type: "due" } })).inventory.marketplaces).toMatchObject([
		{ scope: "global", checkedAt: expect.not.stringMatching(old) },
		{ scope: "project", checkedAt: old },
	]);
	expect(sync({ cwd, target: catalog })).rejects.toThrow("not trusted");
	trusted = true;
	const due = await sync({ cwd, target: { type: "due" } });
	expect(due.problems).toEqual([]);
	expect(due.changedPlugins).toBe(true);
	expect(due.inventory.marketplaces.map((row) => row.plugins[0]?.version)).toEqual([
		"1.0.0",
		"2.0.0",
	]);
	expect(due.inventory.marketplaces.every((row) => row.checkedAt && row.checkedAt !== old)).toBe(
		true,
	);
	expect(await sync({ cwd, target: { type: "due" } })).toEqual({
		...due,
		changedPlugins: false,
	});
	const target = {
		type: "plugin",
		scope: "global",
		marketplace: "market",
		plugin: "plugin",
	} as const;
	await put(join(agent, "claude-plugins.json"), {
		schemaVersion: 1,
		marketplaces: { market: { source, autoupdate: true } },
		plugins: { "invalid-reference": { enabled: true } },
	});
	await put(
		join(agent, "pi-claude-marketplace/sources/market/.claude-plugin/marketplace.json"),
		null,
	);
	const refreshed = await sync({
		cwd,
		target: { type: "catalog", scope: "global", marketplace: "market" },
	});
	expect(refreshed.problems).toEqual([]);
	expect(refreshed.inventory.problems).toHaveLength(2);
	expect(refreshed.changedPlugins).toBe(false);
	expect(refreshed.inventory.marketplaces[0]?.plugins[0]?.version).toBe("1.0.0");
	const checkout = join(agent, "pi-claude-marketplace/sources/market");
	await mkdir(join(checkout, ".git"));
	await writeFile(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
	await mkdir(join(checkout, ".agents"));
	await symlink("../.claude-plugin", join(checkout, ".agents", "skills"));
	for (const path of [
		"agents",
		"mcp.json",
		"pi-claude-marketplace/skills-staging",
		"pi-claude-marketplace/cache",
	]) {
		const destination = join(agent, path);
		await symlink(source, destination);
		const blocked = await sync({ cwd, target });
		expect(blocked.problems).toHaveLength(1);
		expect(blocked.changedPlugins).toBe(false);
		await rm(destination);
	}
	const manual = await sync({ cwd, target });
	expect(manual.problems).toEqual([]);
	expect(manual.changedPlugins).toBe(true);
	expect(manual.inventory.marketplaces[0]?.plugins[0]?.version).toBe("2.0.0");
	const noop = await sync({ cwd, target });
	expect(noop.problems).toEqual([]);
	expect(noop.changedPlugins).toBe(false);
	const missing = await sync({ cwd, target: { ...target, plugin: "missing" } });
	expect(missing.problems).toEqual([
		{ scope: "global", message: "The requested marketplace or installed plugin was not found." },
	]);
	expect(missing.changedPlugins).toBe(false);
	const projectStateFile = join(cwd, ".pi", stateFile);
	const projectState = JSON.parse(await readFile(projectStateFile, "utf8"));
	projectState.marketplaces.market.lastUpdatedAt = old;
	await put(projectStateFile, projectState);
	await writeFile(manifestPath, "private invalid data");
	const failed = await sync({
		cwd,
		target: { type: "catalog", scope: "project", marketplace: "market" },
	});
	expect(failed.problems).toEqual([
		{ scope: "project", message: "Could not sync the marketplace." },
	]);
	expect(failed.changedPlugins).toBe(false);
	await put(manifestPath, manifest);
	expect((await sync({ cwd, target: { type: "due" } })).problems).toEqual(failed.problems);
	const retry = await sync({
		cwd,
		target: { type: "catalog", scope: "project", marketplace: "market" },
	});
	expect(retry.problems).toEqual([]);
	expect((await sync({ cwd, target: { type: "due" } })).problems).toEqual([]);
	const admitted = sync({ cwd, target });
	let finished = false;
	void admitted.then(() => {
		finished = true;
	});
	await stop();
	expect(finished).toBe(true);
	await expect(sync({ cwd, target })).rejects.toThrow("Marketplace sync is stopping");
}, 20_000);
