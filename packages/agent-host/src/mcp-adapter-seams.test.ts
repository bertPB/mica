import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMcpAdapter } from "pi-mcp-adapter";
import { mergeServerMaps } from "pi-mcp-adapter/config";
import { completeAuthFromInput, McpServerManager, startAuth } from "pi-mcp-adapter/management";
import { MCP_RESOLVE_CONFIG_EVENT, type McpResolveConfigRequest } from "pi-mcp-adapter/types";

describe("adapter integration seams", () => {
	test("embedded task recovery requires a start on the active branch and rejects outcomes on sibling branches", async () => {
		const adapterRoot = join(Bun.resolveSync("pi-mcp-adapter/package.json", import.meta.dir), "..");
		const { pendingTasksFromBranch } = await import(join(adapterRoot, "task-entries.ts"));
		const start = {
			type: "custom",
			customType: "mcp-task-v1",
			data: {
				version: 1,
				kind: "pending",
				sessionId: "session",
				key: "reports/1",
				server: "reports",
				tool: "report",
				reference: {
					endpointId: "endpoint",
					generation: "v2",
					taskId: "1",
					originalOperation: "tools/call",
				},
			},
		};
		const outcome = {
			type: "custom_message",
			customType: "mcp-task-result",
			details: { task: { server: "reports", id: "1" } },
		};
		expect(pendingTasksFromBranch([], "session", [start])).toEqual([]);
		expect(pendingTasksFromBranch([start], "session", [start])).toHaveLength(1);
		expect(pendingTasksFromBranch([start], "session", [start, outcome])).toEqual([]);
		expect(pendingTasksFromBranch([start], "session")).toHaveLength(1);
	});

	test("inspection retains Claude project occurrences and diagnostics without changing loading", () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-seams-"));
		const cwd = join(home, "project");
		mkdirSync(cwd);
		mkdirSync(join(home, ".claude"));
		writeFileSync(join(home, ".claude", "mcp.json"), "{broken");
		writeFileSync(
			join(home, ".claude", "claude_desktop_config.json"),
			JSON.stringify({ mcpServers: { duplicate: { command: "third" } } }),
		);
		writeFileSync(
			join(home, ".claude.json"),
			JSON.stringify({
				mcpServers: { duplicate: { command: "global" }, invalid: 42 },
				projects: {
					[cwd]: {
						disabledMcpServers: ["duplicate"],
						mcpServers: { duplicate: { command: "project", enabled: false } },
					},
					[join(home, "unrelated")]: { mcpServers: { secret: { command: "never" } } },
				},
			}),
		);
		try {
			const child = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`
        import { inspectMcpConfig, loadMcpConfig } from "pi-mcp-adapter/config";
        console.log(JSON.stringify({ inventory: inspectMcpConfig(undefined, ${JSON.stringify(cwd)}), config: loadMcpConfig(undefined, ${JSON.stringify(cwd)}) }));
      `,
				],
				{
					cwd: join(import.meta.dir, ".."),
					env: {
						...process.env,
						HOME: home,
						PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
						PI_MCP_CONFIG_MODE: "",
					},
				},
			);
			expect(child.exitCode).toBe(0);
			const { inventory, config } = JSON.parse(child.stdout.toString());
			expect(inventory.problems).toContainEqual(
				expect.objectContaining({ kind: "parse", path: join(home, ".claude", "mcp.json") }),
			);
			expect(inventory.problems).toContainEqual(
				expect.objectContaining({ kind: "validation", path: join(home, ".claude.json") }),
			);
			const occurrences = inventory.candidates.flatMap(
				(layer: { occurrences: unknown[] }) => layer.occurrences,
			);
			expect(
				occurrences.filter((entry: { name: string }) => entry.name === "duplicate"),
			).toHaveLength(3);
			expect(occurrences).toContainEqual(
				expect.objectContaining({
					projectSelector: cwd,
					enabled: false,
					disabledMcpServers: ["duplicate"],
					raw: { command: "project", enabled: false },
				}),
			);
			expect(occurrences.some((entry: { name: string }) => entry.name === "secret")).toBe(false);
			expect(config.mcpServers).toEqual({});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("credential-safe merging and management helpers are public", () => {
		expect(
			mergeServerMaps(
				{ server: { url: "https://old.example", headers: { Authorization: "secret" } } },
				{ server: { url: "https://new.example" } },
			).server,
		).toEqual({ url: "https://new.example" });
		expect(typeof McpServerManager).toBe("function");
		expect(typeof startAuth).toBe("function");
		expect(typeof completeAuthFromInput).toBe("function");
	});

	test("each factory invocation requests and synchronously consumes loader configuration", () => {
		const factory = createMcpAdapter();
		for (let invocation = 0; invocation < 2; invocation++) {
			let reads = 0;
			const stop = new Error("stop before adapter registration");
			const pi = new Proxy(
				{},
				{
					get(_target, key) {
						if (key === "events")
							return {
								emit(name: string, request: McpResolveConfigRequest) {
									expect(name).toBe(MCP_RESOLVE_CONFIG_EVENT);
									expect(request.version).toBe(1);
									request.provide(
										{
											get mcpServers() {
												reads++;
												return {};
											},
										},
										`revision-${invocation}`,
									);
								},
								on() {
									throw stop;
								},
							};
						return () => {
							throw stop;
						};
					},
				},
			) as ExtensionAPI;
			expect(() => factory(pi)).toThrow(stop);
			expect(reads).toBe(1);
		}
	});

	test("package and plugin diagnostics retain native validation and source scope", () => {
		const home = mkdtempSync(join(tmpdir(), "mcp-source-seams-"));
		const cwd = join(home, "project");
		const agentDir = join(home, ".pi", "agent");
		const projectDir = join(cwd, ".pi");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
		const packageRoot = (name: string, value: unknown, manifestMcp: unknown = "mcp.json") => {
			const root = join(home, name);
			mkdirSync(root);
			json(join(root, "package.json"), { name, pi: { mcp: manifestMcp } });
			if (typeof value === "string") writeFileSync(join(root, "mcp.json"), value);
			else if (value !== undefined) json(join(root, "mcp.json"), value);
			return root;
		};
		const pluginRoot = (
			name: string,
			value: unknown,
			schema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
		) => {
			const root = join(home, name);
			mkdirSync(root);
			json(join(root, "plugin.json"), { name, $schema: schema });
			if (typeof value === "string") writeFileSync(join(root, "mcp.json"), value);
			else json(join(root, "mcp.json"), value);
			return root;
		};
		const validPackage = { mcpServers: { server: { command: "never-started" } } };
		const validPlugin = {
			$schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
			mcpServers: { server: { type: "stdio", command: "never-started" } },
		};
		const globalPackage = packageRoot("global-package", validPackage);
		const projectPackage = packageRoot("project-package", validPackage);
		const parsePackage = packageRoot("parse-package", "{broken");
		const schemaPackage = packageRoot("schema-package", { mcpServers: [] });
		const manifestPackage = packageRoot("manifest-package", undefined, 42);
		const missingPackage = packageRoot("missing-package", undefined);
		const globalPlugin = pluginRoot("global-plugin", validPlugin);
		const projectPlugin = pluginRoot("project-plugin", validPlugin);
		const parsePlugin = pluginRoot("parse-plugin", "{broken");
		const schemaPlugin = pluginRoot("schema-plugin", { ...validPlugin, $schema: "wrong" });
		const manifestPlugin = pluginRoot("manifest-plugin", validPlugin, "wrong");
		const fieldPlugin = pluginRoot("field-plugin", {
			...validPlugin,
			mcpServers: { server: { type: "stdio", command: "never-started", args: [42] } },
		});
		const readPlugin = pluginRoot("read-plugin", validPlugin);
		rmSync(join(readPlugin, "mcp.json"));
		mkdirSync(join(readPlugin, "mcp.json"));
		json(join(agentDir, "settings.json"), { packages: [globalPackage] });
		json(join(projectDir, "settings.json"), {
			packages: [projectPackage, parsePackage, schemaPackage, manifestPackage, missingPackage],
		});
		json(join(agentDir, "mcp.json"), {
			settings: {
				agentPluginPaths: [
					globalPlugin,
					parsePlugin,
					schemaPlugin,
					manifestPlugin,
					fieldPlugin,
					readPlugin,
				],
			},
		});
		const inspect = () => {
			const child = Bun.spawnSync(
				[
					process.execPath,
					"-e",
					`
        import { inspectMcpConfig } from "pi-mcp-adapter/config";
        console.log(JSON.stringify(inspectMcpConfig(undefined, ${JSON.stringify(cwd)})));
      `,
				],
				{
					cwd: join(import.meta.dir, ".."),
					env: {
						...process.env,
						HOME: home,
						PI_CODING_AGENT_DIR: agentDir,
						PI_MCP_CONFIG_MODE: "",
					},
				},
			);
			expect(child.exitCode).toBe(0);
			return JSON.parse(child.stdout.toString());
		};
		try {
			const inventory = inspect();
			for (const [root, scope] of [
				[globalPackage, "global"],
				[projectPackage, "project"],
				[globalPlugin, "global"],
			] as const) {
				expect(inventory.layers).toContainEqual(
					expect.objectContaining({ path: join(root, "mcp.json"), scope }),
				);
			}
			for (const [root, file, kind] of [
				[parsePackage, "mcp.json", "parse"],
				[schemaPackage, "mcp.json", "validation"],
				[manifestPackage, "package.json", "validation"],
				[missingPackage, "mcp.json", "read"],
				[parsePlugin, "mcp.json", "parse"],
				[schemaPlugin, "mcp.json", "validation"],
				[manifestPlugin, "plugin.json", "validation"],
				[fieldPlugin, "mcp.json", "validation"],
				[readPlugin, "mcp.json", "read"],
			] as const) {
				expect(inventory.problems).toContainEqual(
					expect.objectContaining({ path: join(root, file), kind }),
				);
			}
			json(join(projectDir, "mcp.json"), { settings: { agentPluginPaths: [projectPlugin] } });
			json(join(projectDir, "settings.json"), { packages: [projectPackage] });
			expect(inspect().layers).toContainEqual(
				expect.objectContaining({ path: join(projectPlugin, "mcp.json"), scope: "project" }),
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
