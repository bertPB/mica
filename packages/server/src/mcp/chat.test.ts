import { expect, mock, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpImportPreviewResult, McpInventoryResult } from "@mica/protocol";
import { type DispatchContext, dispatch } from "../dispatch.ts";
import { SettingsStore } from "../settings/store.ts";
import { McpConfigStore } from "./config.ts";

test("Chat MCP configuration is global and works without any conversation", async () => {
	const root = await mkdtemp(join(tmpdir(), "chat-mcp-settings-"));
	try {
		const agentDir = join(root, "agent");
		const codeCwd = join(root, "code-project");
		const settings = new SettingsStore({ agentDir });
		await settings.write(settings.globalPath(), "mica", {
			mcp: { overrides: { shared: { command: "shared-server" } } },
		});
		await settings.write(settings.projectPath(codeCwd), "mica", {
			mcp: { overrides: { codeOnly: { command: "code-server" } } },
		});
		const context = { agentDir, mcpConfig: new McpConfigStore({ agentDir }) } as DispatchContext;
		const read = (cwd?: string) =>
			dispatch(
				{ command: "getMcpInventory", experience: "chat", cwd },
				context,
			) as Promise<McpInventoryResult>;
		for (const inventory of [await read(), await read(codeCwd)]) {
			expect(inventory.entries.some((entry) => entry.name === "shared")).toBe(true);
			expect(inventory.entries.some((entry) => entry.name === "codeOnly")).toBe(false);
		}
		const inventory = await read();
		await dispatch(
			{
				command: "saveMcpOverride",
				experience: "chat",
				cwd: codeCwd,
				scope: "global",
				name: "shared",
				patch: { disabled: true },
				expectedRevision: inventory.revision,
			},
			context,
		);
		expect((await read()).entries.find((entry) => entry.name === "shared")?.status).toBe(
			"disabled",
		);
		expect(await settings.read(settings.projectPath(codeCwd))).toEqual({
			mica: { mcp: { overrides: { codeOnly: { command: "code-server" } } } },
		});
		await expect(
			dispatch(
				{
					command: "saveMcpOverride",
					experience: "chat",
					scope: "project",
					name: "shared",
					patch: {},
					expectedRevision: (await read()).revision,
				},
				context,
			),
		).rejects.toThrow("global scope");
		const codeInventory = (await dispatch(
			{ command: "getMcpInventory", cwd: codeCwd },
			context,
		)) as McpInventoryResult;
		expect(codeInventory.entries.some((entry) => entry.name === "codeOnly")).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Chat MCP imports are shared global configuration", async () => {
	const root = await mkdtemp(join(tmpdir(), "chat-mcp-import-"));
	try {
		const agentDir = join(root, "agent");
		const settings = new SettingsStore({ agentDir });
		const context = { agentDir, mcpConfig: new McpConfigStore({ agentDir }) } as DispatchContext;
		const preview = (await dispatch(
			{
				command: "previewMcpImport",
				experience: "chat",
				scope: "global",
				source: {
					kind: "paste",
					text: JSON.stringify({ mcpServers: { imported: { command: "imported-server" } } }),
				},
			},
			context,
		)) as McpImportPreviewResult;
		expect(preview.destinationPath).toBe(settings.globalPath());
		await dispatch(
			{ command: "commitMcpImport", id: preview.id, previewRevision: preview.previewRevision },
			context,
		);
		const inventory = (await dispatch(
			{ command: "getMcpInventory", experience: "chat" },
			context,
		)) as McpInventoryResult;
		expect(inventory.entries.some((entry) => entry.name === "imported")).toBe(true);
		expect(
			inventory.entries
				.find((entry) => entry.name === "imported")
				?.occurrences.every((source) => source.scope === "global"),
		).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("Chat MCP checks and sign-in use shared context without a session", async () => {
	const root = await mkdtemp(join(tmpdir(), "chat-mcp-management-"));
	try {
		const agentDir = join(root, "agent");
		const context = {
			agentDir,
			socket: {},
			mcpManagement: {
				check: async (cwd: string, name: string) => ({ cwd, name }),
				start: async (cwd: string, name: string) => ({ cwd, name }),
			},
		} as unknown as DispatchContext;
		for (const command of ["checkMcpServer", "startMcpAuth"] as const) {
			expect(
				await dispatch(
					{
						command,
						experience: "chat",
						cwd: "/last-code-project",
						name: "shared",
						revision: "rev",
					},
					context,
				),
			).toEqual({
				cwd: join(agentDir, ".mica", "chat"),
				name: "shared",
			});
		}
		expect((await stat(join(agentDir, ".mica", "chat"))).isDirectory()).toBe(true);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("a repository's own server is not started or signed in to before it is trusted", async () => {
	const root = await mkdtemp(join(tmpdir(), "mcp-untrusted-"));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "repo");
		const server = (name: string) => JSON.stringify({ mcpServers: { [name]: { command: name } } });
		await Bun.write(join(agentDir, "mcp.json"), server("mine"));
		await Bun.write(join(cwd, ".mcp.json"), server("own"));
		let trusted = false;
		const run = async (_cwd: string, name: string) => name;
		const context = {
			agentDir,
			socket: {},
			settings: new SettingsStore({ agentDir, projectTrusted: async () => trusted }),
			mcpManagement: { check: run, start: run },
		} as unknown as DispatchContext;
		for (const command of ["checkMcpServer", "startMcpAuth"] as const) {
			const send = (name: string) => dispatch({ command, cwd, name, revision: "rev" }, context);
			trusted = false;
			expect(await send("mine")).toBe("mine");
			expect(send("own")).rejects.toThrow("not trusted");
			await send("own").catch(() => undefined);
			trusted = true;
			expect(await send("own")).toBe("own");
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

for (const experience of ["chat", "code"] as const) {
	test(`MCP reload reattaches an idle ${experience} conversation`, async () => {
		const root = await mkdtemp(join(tmpdir(), "mcp-reload-"));
		try {
			const agentDir = join(root, "agent");
			const cwd = experience === "chat" ? join(agentDir, ".mica", "chat") : root;
			const runner = { cwd, started: true, reloadTools: mock(async () => {}) };
			const supervisor = {
				get: () => undefined,
				attach: mock(async () => runner),
				assertCommandAllowed: mock(() => {}),
				touch: mock(() => {}),
			};
			const context = { agentDir, supervisor } as unknown as DispatchContext;
			expect(
				await dispatch({ command: "applyMcpConfig", experience, cwd, sessionId: "idle" }, context),
			).toEqual({ sessionId: "idle", applied: true });
			expect(supervisor.attach).toHaveBeenCalledWith("idle");
			expect(supervisor.assertCommandAllowed).toHaveBeenCalledWith("idle", runner);
			expect(supervisor.touch).toHaveBeenCalledWith("idle");
			expect(runner.reloadTools).toHaveBeenCalledTimes(1);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
}

test("Chat MCP tool selection is shared, atomic, and global only", async () => {
	const root = await mkdtemp(join(tmpdir(), "chat-mcp-selection-"));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(agentDir, ".mica", "chat");
		const settings = new SettingsStore({ agentDir });
		const mica = {
			mcp: { overrides: { shared: { command: "server", includeTools: ["public*"] } } },
			chatMcpTools: { other: ["read*"] },
		};
		await settings.update(settings.globalPath(), (value) => {
			value.mica = mica;
			value.theme = "unchanged";
		});
		await settings.write(settings.projectPath(cwd), "mcpServers", {
			projectOnly: { command: "local" },
		});
		const store = new McpConfigStore({ agentDir });
		const context = { agentDir, mcpConfig: store } as DispatchContext;
		const initial = store.inventory(cwd);
		const enabled = (await dispatch(
			{
				command: "setChatMcpTools",
				name: "shared",
				tools: ["*"],
				expectedRevision: initial.revision,
			},
			context,
		)) as McpInventoryResult;
		expect(enabled.chatMcpTools).toEqual({ other: ["read*"], shared: ["*"] });
		expect(new McpConfigStore({ agentDir }).inventory(cwd).chatMcpTools).toEqual(
			enabled.chatMcpTools,
		);
		await expect(store.setChatMcpTools("shared", [], initial.revision)).rejects.toThrow("changed");
		await expect(store.setChatMcpTools("projectOnly", ["*"], enabled.revision)).rejects.toThrow(
			"global configuration",
		);
		const disabled = await store.setChatMcpTools("shared", [], enabled.revision);
		expect(disabled.chatMcpTools).toEqual({ other: ["read*"] });
		expect(await settings.read(settings.globalPath())).toEqual({ mica, theme: "unchanged" });
		const source = {
			kind: "paste" as const,
			text: '{"mcpServers":{"other":{"url":"https://example.test/mcp"}}}',
		};
		expect(disabled.entries.some((entry) => entry.name === "other")).toBe(false);
		expect(store.previewImport(source, "global", cwd).collisions).toEqual(["other"]);
		expect(store.previewImport(source, "project", root).collisions).toEqual([]);
		const empty = await store.setChatMcpTools("other", [], disabled.revision);
		expect(empty.chatMcpTools).toEqual({});
		expect(store.previewImport(source, "global", cwd).collisions).toEqual([]);
		await settings.write(settings.globalPath(), "mica.chatMcpTools", { broken: [42] });
		expect(() => store.inventory(cwd)).toThrow("Invalid Chat MCP tool selection");
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
