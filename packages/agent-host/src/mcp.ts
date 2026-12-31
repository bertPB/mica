import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionExperience } from "@mica/protocol";
import { type loadMcpConfig, readConfigFile } from "pi-mcp-adapter/config";
import { MCP_RESOLVE_CONFIG_EVENT, type McpResolveConfigRequest } from "pi-mcp-adapter/types";
import { resolveMcpConfig } from "./mcp-config.ts";
import { projectTrusted } from "./project-trust.ts";

export const MCP_CONFIG_EXTENSION_PATH = join(import.meta.dir, "mcp.ts");
export const MCP_CONFIG_CONTEXT_EVENT = "mica:child-config-context";
export const MCP_CONFIG_REVISION_EVENT = "mica:mcp-config-revision";
type ConfigContext = { configCwd: string; agentDir: string; experience?: SessionExperience };

export function installMcpConfigBridge(
	events: ExtensionAPI["events"],
	context: ConfigContext,
): void {
	let revision: string | undefined;
	events.on(MCP_CONFIG_REVISION_EVENT, (request) => {
		(request as { provide(revision: string | undefined): void }).provide(revision);
	});
	events.on(MCP_RESOLVE_CONFIG_EVENT, (data) => {
		const request = data as McpResolveConfigRequest;
		if (request.version !== 1 || typeof request.provide !== "function") return;
		const chat = context.experience === "chat";
		const folder = { cwd: context.configCwd, agentDir: context.agentDir };
		const resolved = resolveMcpConfig({ ...folder, globalOnly: chat || !projectTrusted() });
		// Clients compare this with the whole configuration, trusted or not.
		revision = chat ? resolved.revision : resolveMcpConfig(folder).revision;
		const config =
			context.experience === "chat" ? chatMcpConfig(context.agentDir) : resolved.config;
		/*
		 * One `mcp__<server>` tool per server repeats what the `mcp` gateway already reaches,
		 * and no agent definition here grants a single server, so each was a declaration
		 * every request paid for.
		 */
		request.provide(
			{ ...config, settings: { ...config.settings, namespaceProxyTools: false } },
			revision,
			context.experience === undefined
				? undefined
				: {
						backgroundTasks: true,
						proxyOnly: context.experience === "chat",
					},
		);
	});
}

export function chatMcpConfig(agentDir: string): ReturnType<typeof loadMcpConfig> {
	const config = resolveMcpConfig({
		cwd: join(agentDir, ".mica", "chat"),
		agentDir,
		globalOnly: true,
	}).config;
	let selected: Record<string, string[]> = {};
	try {
		const value = JSON.parse(readConfigFile(join(agentDir, "settings.json")))?.mica?.chatMcpTools;
		if (value && typeof value === "object" && !Array.isArray(value)) selected = value;
	} catch {}
	const mcpServers: typeof config.mcpServers = {};
	for (const [name, patterns] of Object.entries(selected)) {
		const server = config.mcpServers[name];
		if (
			!server ||
			!Array.isArray(patterns) ||
			!patterns.length ||
			!patterns.every((pattern) => typeof pattern === "string" && pattern.length > 0)
		)
			continue;
		mcpServers[name] = {
			...server,
			includeToolsAlso: patterns,
			directTools: false,
			exposeResources: false,
		};
	}
	return { mcpServers, settings: config.settings, imports: config.imports };
}

export default function mcpConfigExtension(pi: Pick<ExtensionAPI, "events">): void {
	pi.events.emit(MCP_CONFIG_CONTEXT_EVENT, {
		provide(context: ConfigContext) {
			installMcpConfigBridge(pi.events, context);
		},
	});
}
