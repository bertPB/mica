import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logPath = process.argv[2];
const names = ["get_public", "get_private", "get_other", "delete_public"];
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
	const request = JSON.parse(line);
	if (request.id === undefined) return;
	let result: unknown;
	switch (request.method) {
		case "initialize":
			result = {
				protocolVersion: request.params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "chat-filter-fixture", version: "1" },
			};
			break;
		case "tools/list":
			result = { tools: names.map((name) => ({ name, inputSchema: { type: "object" } })) };
			break;
		case "tools/call":
			if (logPath) appendFileSync(logPath, `${request.params.name}\n`);
			result = { content: [{ type: "text", text: `Executed ${request.params.name}` }] };
			break;
		default:
			result = {};
	}
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
});
