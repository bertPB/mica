import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function mcpFixture() {
	const root = mkdtempSync(join(tmpdir(), "mica-mcp-check-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const script = join(root, "server.mjs");
	const pidPath = join(root, "pid");
	writeFileSync(
		script,
		`
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.argv[2], String(process.pid));
createInterface({ input: process.stdin }).on("line", line => {
  if (process.argv[3] === "hang") return;
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result;
  if (request.method === "initialize") result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  else if (request.method === "tools/list") result = { tools: [{ name: "example", description: "fixture", inputSchema: { type: "object", properties: {} } }] };
  else result = {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`,
	);
	const write = (definition: unknown) =>
		writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { demo: definition } }));
	const definition = (mode = "ok") => ({
		command: process.execPath,
		args: [script, pidPath, mode],
	});
	write(definition());
	return {
		root,
		agentDir,
		pidPath,
		write,
		definition,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}
export async function waitUntil(predicate: () => boolean) {
	for (let attempt = 0; attempt < 300; attempt++) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Fixture condition timed out");
}
export async function fixturePid(path: string) {
	// The file exists for a moment before the process id is in it.
	await waitUntil(() => existsSync(path) && readFileSync(path, "utf8") !== "");
	return Number(readFileSync(path, "utf8"));
}
export function pidGone(pid: number) {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
		throw error;
	}
}
