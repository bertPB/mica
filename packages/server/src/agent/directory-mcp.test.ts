import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listMcpServersForDirectory } from "./directory-mcp.ts";

test("lists global and project MCP configuration with project precedence without starting servers", async () => {
	const root = mkdtempSync(join(tmpdir(), "mica-mcp-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				"mica-global": { command: "nonexistent-command", env: { SECRET: "hidden" } },
				"mica-override": { command: "old-command" },
			},
		}),
	);
	writeFileSync(
		join(cwd, ".pi", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				"mica-override": { url: "https://example.com/mcp" },
			},
		}),
	);
	try {
		const result = await listMcpServersForDirectory(cwd, agentDir);
		expect(result.servers.find((server) => server.name === "mica-global")).toEqual({
			name: "mica-global",
			source: "global",
			command: "nonexistent-command",
			url: undefined,
		});
		expect(result.servers.find((server) => server.name === "mica-override")).toMatchObject({
			name: "mica-override",
			source: "project",
			url: "https://example.com/mcp",
		});
		expect(JSON.stringify(result)).not.toContain("hidden");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
