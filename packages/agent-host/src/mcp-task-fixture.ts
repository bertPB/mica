const VERSION = "2026-07-28";
const TASKS = "io.modelcontextprotocol/tasks";
export const TASK_OUTPUT = "The quarterly report is ready.";

export function serveMcpTask() {
	const createdAt = new Date().toISOString();
	const job = {
		taskId: "report-1",
		createdAt,
		lastUpdatedAt: createdAt,
		ttlMs: 60_000,
		pollIntervalMs: 10,
	};
	const tools = [
		{ name: "generate_report", description: "Generate a report", inputSchema: { type: "object" } },
		{ name: "get_summary", description: "Get a summary", inputSchema: { type: "object" } },
	];
	let calls = 0;
	let polls = 0;
	let complete = false;
	let expired = false;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 405 });
			const { id, method, params } = (await request.json()) as {
				id: number;
				method: string;
				params?: {
					taskId?: string;
					_meta?: Record<string, { extensions?: Record<string, unknown> }>;
				};
			};
			const response = (result: object) =>
				Response.json(
					{ jsonrpc: "2.0", id, result },
					{
						headers: { "MCP-Protocol-Version": VERSION },
					},
				);
			const error = (code: number, message: string) =>
				Response.json({ jsonrpc: "2.0", id, error: { code, message } });
			switch (method) {
				case "server/discover":
					return response({
						resultType: "complete",
						supportedVersions: [VERSION],
						capabilities: { tools: {}, extensions: { [TASKS]: {} } },
						_meta: { "io.modelcontextprotocol/serverInfo": { name: "task-fixture", version: "1" } },
						ttlMs: 0,
						cacheScope: "private",
					});
				case "tools/list":
					return response({ resultType: "complete", tools, ttlMs: 0, cacheScope: "private" });
				case "tools/call":
					if (!params?._meta?.["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[TASKS]) {
						return error(-32021, "Tasks capability required");
					}
					calls += 1;
					return response({ resultType: "task", status: "working", ...job });
				case "tasks/get":
					if (
						expired ||
						calls === 0 ||
						params?.taskId !== job.taskId ||
						request.headers.get("Mcp-Name") !== job.taskId
					) {
						return error(-32602, "Unknown task");
					}
					polls += 1;
					return response(
						complete
							? {
									resultType: "complete",
									status: "completed",
									...job,
									result: {
										resultType: "complete",
										content: [{ type: "text", text: TASK_OUTPUT }],
									},
								}
							: { resultType: "complete", status: "working", ...job },
					);
				default:
					return error(-32601, "Method not found");
			}
		},
	});
	return {
		server,
		complete: () => {
			complete = true;
		},
		expire: () => {
			expired = true;
		},
		calls: () => calls,
		polls: () => polls,
	};
}
