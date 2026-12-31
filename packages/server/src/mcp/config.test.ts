import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsStore } from "../settings/store.ts";
import { McpConfigStore } from "./config.ts";

test("snapshot preview, stale writes, secrets, reset and unrelated fields", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-store-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	const store = new McpConfigStore({ agentDir });
	const settings = new SettingsStore({ agentDir });
	try {
		await settings.write(settings.globalPath(), "unknown", { preserved: true });
		const preview = store.previewImport(
			{
				kind: "paste",
				text: JSON.stringify({
					mcpServers: {
						example: { command: "test", env: { KEY: "private-value" }, unknown: true },
					},
				}),
			},
			"global",
			cwd,
		);
		const result = await store.commitImport(preview.id, preview.previewRevision);
		expect(JSON.stringify(result)).not.toContain("private-value");
		expect(result.entries.some((e) => e.name === "example")).toBe(true);
		await expect(
			store.saveOverride("example", { disabled: true }, "global", cwd, preview.previewRevision),
		).rejects.toThrow("changed");
		const changed = await store.saveOverride(
			"example",
			{ disabled: true },
			"global",
			cwd,
			result.revision,
		);
		expect(changed.entries.find((e) => e.name === "example")?.status).toBe("disabled");
		const reset = await store.resetOverride("example", "global", cwd, changed.revision);
		expect(reset.entries.find((e) => e.name === "example")?.status).toBe("ok");
		expect((await settings.read(settings.globalPath())).unknown).toEqual({ preserved: true });
		const stale = store.previewImport({ kind: "upload", text: '{"mcpServers":{}}' }, "global", cwd);
		await settings.write(settings.globalPath(), "other", true);
		await expect(store.commitImport(stale.id, stale.previewRevision)).rejects.toThrow("changed");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("override fields distinguish replacement, removal and inheritance", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-override-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir);
	await mkdir(cwd);
	const store = new McpConfigStore({ agentDir });
	const settings = new SettingsStore({ agentDir });
	try {
		const preview = store.previewImport(
			{
				kind: "paste",
				text: JSON.stringify({ mcpServers: { example: { command: "base", args: ["base"] } } }),
			},
			"global",
			cwd,
		);
		const imported = await store.commitImport(preview.id, preview.previewRevision);
		const replaced = await store.saveOverride(
			"example",
			{ command: "replacement", args: null },
			"global",
			cwd,
			imported.revision,
		);
		expect(replaced.entries.find((e) => e.name === "example")?.effective).toEqual({
			command: "replacement",
		});
		expect(await settings.read(settings.globalPath())).toMatchObject({
			mica: { mcp: { overrides: { example: { command: "replacement", args: null } } } },
		});
		const inherited = await store.saveOverride(
			"example",
			{ command: { $inherit: true } },
			"global",
			cwd,
			replaced.revision,
		);
		expect(inherited.entries.find((e) => e.name === "example")?.effective).toEqual({
			command: "base",
		});
		expect(await settings.read(settings.globalPath())).toMatchObject({
			mica: { mcp: { overrides: { example: { args: null } } } },
		});
		const restored = await store.saveOverride(
			"example",
			{ args: { $inherit: true } },
			"global",
			cwd,
			inherited.revision,
		);
		expect(restored.entries.find((e) => e.name === "example")?.effective).toEqual({
			command: "base",
			args: ["base"],
		});
		const persisted = await settings.read(settings.globalPath());
		expect((persisted.mica as { mcp: { overrides: unknown } }).mcp.overrides).toEqual({});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("inventory bounds source reads and aggregate JSON while retaining schema-valid structure", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-bounds-"));
	try {
		const agentDir = join(root, "agent");
		await mkdir(agentDir);
		const store = new McpConfigStore({ agentDir });
		await Bun.write(join(agentDir, "mcp.json"), " ".repeat(1024 * 1024 + 1));
		expect(store.inventory(root).problems).toContainEqual(
			expect.objectContaining({ kind: "size-limit" }),
		);
		await Bun.write(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: Object.fromEntries(
					Array.from({ length: 20 }, (_, i) => [
						`server-${i}`,
						{ command: "unused", description: "x".repeat(40_000) },
					]),
				),
			}),
		);
		const inventory = store.inventory(root);
		expect(Buffer.byteLength(JSON.stringify(inventory))).toBeLessThan(1024 * 1024);
		expect(inventory.entries).toHaveLength(20);
		expect(JSON.stringify(inventory)).toContain('"truncated":true');
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("nested OAuth secret replacement preserves fields and supports removal and inheritance", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-oauth-patch-"));
	try {
		const agentDir = join(root, "agent");
		await mkdir(agentDir);
		await Bun.write(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					demo: {
						url: "https://example.com",
						oauth: { clientId: "base", scope: "read", clientSecret: "original-secret" },
					},
				},
			}),
		);
		const store = new McpConfigStore({ agentDir });
		let inventory = store.inventory(root);
		inventory = await store.saveOverride(
			"demo",
			{ oauth: { scope: "write" } },
			"global",
			root,
			inventory.revision,
		);
		inventory = await store.saveOverride(
			"demo",
			{ oauth: { clientSecret: "replacement-secret" } },
			"global",
			root,
			inventory.revision,
		);
		expect(inventory.entries[0]?.effective?.oauth).toEqual({
			clientId: "base",
			scope: "write",
			clientSecret: { present: true },
		});
		expect(JSON.stringify(inventory)).not.toContain("replacement-secret");
		inventory = await store.saveOverride(
			"demo",
			{ oauth: { clientSecret: null } },
			"global",
			root,
			inventory.revision,
		);
		expect(inventory.entries[0]?.effective?.oauth).toEqual({ clientId: "base", scope: "write" });
		inventory = await store.saveOverride(
			"demo",
			{ oauth: { clientSecret: { $inherit: true } } },
			"global",
			root,
			inventory.revision,
		);
		expect(inventory.entries[0]?.effective?.oauth).toEqual({
			clientId: "base",
			scope: "write",
			clientSecret: { present: true },
		});
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("oversized native names do not abort inventory", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-name-limit-"));
	try {
		await Bun.write(
			join(root, "mcp.json"),
			JSON.stringify({
				mcpServers: { ["x".repeat(513)]: { command: "unused" }, valid: { command: "unused" } },
			}),
		);
		const inventory = new McpConfigStore({ agentDir: root }).inventory(root);
		expect(inventory.entries.map((entry) => entry.name)).toEqual(["valid"]);
		expect(inventory.problems).toContainEqual(
			expect.objectContaining({ kind: "validation", message: expect.stringContaining("metadata") }),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("cumulative imports reject oversized persisted settings without losing entries", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-settings-limit-"));
	try {
		const store = new McpConfigStore({ agentDir: root });
		for (let i = 0; i < 5; i++) {
			const preview = store.previewImport(
				{
					kind: "paste",
					text: JSON.stringify({
						mcpServers: {
							[`server-${i}`]: { command: "unused", description: "x".repeat(220_000) },
						},
					}),
				},
				"global",
				root,
			);
			if (i < 4) await store.commitImport(preview.id, preview.previewRevision);
			else {
				const before = await Bun.file(join(root, "settings.json")).text();
				await expect(store.commitImport(preview.id, preview.previewRevision)).rejects.toThrow(
					"1 MiB persisted settings limit",
				);
				expect(await Bun.file(join(root, "settings.json")).text()).toBe(before);
				expect(store.inventory(root).entries).toHaveLength(4);
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
