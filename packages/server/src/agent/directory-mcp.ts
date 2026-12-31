import { redactMcpInventory, resolveMcpConfig } from "@mica/agent-host/mcp-config";
import type { McpServerListResult } from "@mica/protocol";
import { requireDirectory } from "../sessions/git-exec.ts";

export async function listMcpServersForDirectory(
	cwd: string,
	agentDir: string,
): Promise<McpServerListResult> {
	cwd = await requireDirectory(cwd);
	const inventory = redactMcpInventory(resolveMcpConfig({ cwd, agentDir }));
	return {
		servers: Object.entries(inventory.config.mcpServers).map(([name, entry]) => {
			const origin = inventory.entries
				.find((item) => item.name === name)
				?.occurrences.find((item) => item.winner);
			return {
				name,
				source: origin?.scope ?? "plugin",
				command: entry.command,
				url: entry.url,
			};
		}),
	};
}
