import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createEventBus,
	DefaultResourceLoader,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { computeServerHash, reconstructToolMetadata } from "pi-mcp-adapter/metadata-cache";
import {
	isToolAllowed,
	MCP_RESOLVE_CONFIG_EVENT,
	type McpResolveConfigRequest,
} from "pi-mcp-adapter/types";
import childExtension, {
	chatMcpConfig,
	installMcpConfigBridge,
	MCP_CONFIG_CONTEXT_EVENT,
	MCP_CONFIG_EXTENSION_PATH,
} from "./mcp.ts";
import { resolveMcpConfig } from "./mcp-config.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "host-mcp-bridge-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const configCwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(join(configCwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { demo: { command: "never-start", disabled: true } } }),
	);
	return { agentDir, configCwd };
}
function request(events: ReturnType<typeof createEventBus>) {
	let result: Parameters<McpResolveConfigRequest["provide"]> | undefined;
	events.emit(MCP_RESOLVE_CONFIG_EVENT, {
		version: 1,
		provide: (...value: Parameters<McpResolveConfigRequest["provide"]>) => {
			result = value;
		},
	});
	return result;
}

test("root configuration is resolved afresh for every adapter request", () => {
	const context = fixture();
	const bus = createEventBus();
	installMcpConfigBridge(bus, context);
	const first = request(bus);
	const config = resolveMcpConfig({ cwd: context.configCwd, agentDir: context.agentDir }).config;
	expect(first).toEqual([
		{ ...config, settings: { ...config.settings, namespaceProxyTools: false } },
		resolveMcpConfig({ cwd: context.configCwd, agentDir: context.agentDir }).revision,
	]);
	writeFileSync(
		join(context.configCwd, ".pi", "settings.json"),
		JSON.stringify({
			mica: { mcp: { overrides: { demo: { command: "repaired", disabled: true } } } },
		}),
	);
	const second = request(bus);
	expect(second?.[0].mcpServers.demo?.command).toBe("repaired");
	expect(second?.[1]).not.toBe(first?.[1]);
});

test("child factories ask their own loader for context and never initialize an adapter", () => {
	const root = fixture();
	const child = fixture();
	const rootBus = createEventBus();
	const childBus = createEventBus();
	installMcpConfigBridge(rootBus, root);
	childBus.on(MCP_CONFIG_CONTEXT_EVENT, (value) => {
		(value as { provide(context: typeof child): void }).provide(child);
	});
	childExtension({ events: childBus });
	expect(request(childBus)?.[1]).toBe(
		resolveMcpConfig({ cwd: child.configCwd, agentDir: child.agentDir }).revision,
	);
	expect(request(rootBus)?.[1]).not.toBe(request(childBus)?.[1]);
	const excluded = createEventBus();
	childExtension({ events: excluded });
	expect(request(excluded)).toBeUndefined();
});

test("the child bridge path precedes the real adapter factory, including after reload", async () => {
	const context = fixture();
	const bus = createEventBus();
	let resolved: Parameters<McpResolveConfigRequest["provide"]> | undefined;
	let requests = 0;
	bus.on(MCP_CONFIG_CONTEXT_EVENT, (value) => {
		(value as { provide(value: typeof context): void }).provide(context);
	});
	bus.on(MCP_RESOLVE_CONFIG_EVENT, (value) => {
		requests++;
		const request = value as McpResolveConfigRequest;
		const provide = request.provide;
		request.provide = (...args) => {
			resolved = args;
			provide(...args);
		};
	});
	const adapter = join(
		dirname(Bun.resolveSync("pi-mcp-adapter/package.json", import.meta.dir)),
		"index.ts",
	);
	const loader = new DefaultResourceLoader({
		cwd: context.configCwd,
		agentDir: context.agentDir,
		eventBus: bus,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		additionalExtensionPaths: [MCP_CONFIG_EXTENSION_PATH, adapter],
	});
	await loader.reload();
	expect(loader.getExtensions().errors).toEqual([]);
	expect(requests).toBe(1);
	expect(resolved?.[1]).toBe(
		resolveMcpConfig({ cwd: context.configCwd, agentDir: context.agentDir }).revision,
	);
	writeFileSync(
		join(context.agentDir, "settings.json"),
		JSON.stringify({ mica: { mcp: { overrides: { demo: { command: "child-repaired" } } } } }),
	);
	await loader.reload();
	expect(requests).toBe(2);
	expect(resolved?.[0].mcpServers.demo?.command).toBe("child-repaired");
	expect(resolved?.[1]).toBe(
		resolveMcpConfig({ cwd: context.configCwd, agentDir: context.agentDir }).revision,
	);
});

test("Chat MCP defaults empty and only opts in global servers with intersected filters", () => {
	const { agentDir, configCwd } = fixture();
	const chatCwd = join(agentDir, ".mica", "chat");
	mkdirSync(join(chatCwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				demo: {
					command: "global-command",
					includeTools: ["get_*"],
					excludeTools: ["get_private"],
					directTools: true,
				},
				unselected: { command: "never-start" },
			},
		}),
	);
	writeFileSync(
		join(chatCwd, ".pi", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				demo: { command: "project-command" },
				projectOnly: { command: "never-start" },
			},
		}),
	);
	expect(chatMcpConfig(agentDir).mcpServers).toEqual({});
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			mica: {
				chatMcpTools: {
					demo: ["get_public", "get_private", "delete", "get_*"],
					projectOnly: ["*"],
					invalid: [],
				},
			},
		}),
	);
	const selected = chatMcpConfig(agentDir);
	expect(Object.keys(selected.mcpServers)).toEqual(["demo"]);
	expect(selected.mcpServers.demo).toMatchObject({
		command: "global-command",
		includeTools: ["get_*"],
		includeToolsAlso: ["get_public", "get_private", "delete", "get_*"],
		excludeTools: ["get_private"],
		directTools: false,
		exposeResources: false,
	});
	expect(resolveMcpConfig({ cwd: chatCwd, agentDir }).config.mcpServers.demo?.command).toBe(
		"project-command",
	);
	const bus = createEventBus();
	installMcpConfigBridge(bus, { agentDir, configCwd, experience: "chat" });
	expect(request(bus)?.[0]).toEqual({
		...selected,
		settings: { ...selected.settings, namespaceProxyTools: false },
	});
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ mica: { chatMcpTools: {} } }));
	expect(request(bus)?.[0].mcpServers).toEqual({});
});

test("the adapter intersects identity-matched groups without widening either allowlist", () => {
	for (const chat of [["get_public*"], ["demo_get_public*"], ["*"]]) {
		const allowed = (tool: string) =>
			isToolAllowed(tool, "demo", "server", ["get_*"], ["demo_get_private"], undefined, chat);
		expect(allowed("get_public")).toBe(true);
		expect(allowed("get_private")).toBe(false);
		expect(allowed("delete_public")).toBe(false);
		expect(allowed("get_other")).toBe(chat[0] === "*");
	}
	expect(isToolAllowed("get_other", "demo", "server", ["get_*"], [])).toBe(true);
	expect(
		isToolAllowed("get_public", "demo", "server", ["demo_get_public*"], [], undefined, ["get_*"]),
	).toBe(true);
});

test("cached metadata and direct specs enforce the additional group for tools and resources", async () => {
	const definition = {
		command: "unused",
		directTools: true,
		includeTools: ["get_*", "read_*"],
		includeToolsAlso: ["demo_get_public*", "read_public*"],
		excludeTools: ["get_private"],
	};
	const entry = {
		configHash: computeServerHash(definition),
		cachedAt: Date.now(),
		tools: ["get_public", "get_private", "get_other", "delete_public"].map((name) => ({ name })),
		resources: ["public", "private"].map((name) => ({ name, uri: `test://${name}` })),
	};
	expect(
		reconstructToolMetadata("demo", entry, "server", definition).map((tool) => tool.originalName),
	).toEqual(["get_public", "read_public"]);
	expect(computeServerHash({ ...definition, includeToolsAlso: ["*"] })).not.toBe(entry.configHash);
	const adapterRoot = dirname(Bun.resolveSync("pi-mcp-adapter/package.json", import.meta.dir));
	const { resolveDirectTools } = await import(join(adapterRoot, "direct-tools.ts"));
	const specs = resolveDirectTools(
		{ mcpServers: { demo: definition } },
		{ version: 1, servers: { demo: entry } },
		"server",
	);
	expect(specs.map((tool: { originalName: string }) => tool.originalName)).toEqual([
		"get_public",
		"read_public",
	]);
});
