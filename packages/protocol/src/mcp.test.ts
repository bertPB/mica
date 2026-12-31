import { expect, test } from "bun:test";
import { ClientCommandSchema as CommandSchema } from "./commands.ts";
import {
	ApplyMcpConfigResultSchema,
	McpAuthResultSchema,
	McpCheckResultSchema,
	McpImportPreviewResultSchema,
	McpInventoryResultSchema,
} from "./mcp.ts";

const id = "00000000-0000-4000-8000-000000000001";
const mutation = { cwd: "/project", scope: "project", expectedRevision: "revision" };
test("MCP managed and diagnostic commands are discriminated and bounded", () => {
	for (const command of [
		{ command: "getMcpInventory", cwd: "/project" },
		{
			command: "previewMcpImport",
			cwd: "/project",
			scope: "global",
			source: { kind: "paste", text: "{}" },
		},
		{ command: "commitMcpImport", id, previewRevision: "revision" },
		{ command: "unlinkMcpSource", ...mutation, source: { id } },
		{
			command: "saveMcpOverride",
			...mutation,
			name: "demo",
			patch: { env: null, command: "new", url: { $inherit: true } },
		},
		{ command: "resetMcpOverride", ...mutation, name: "demo" },
		{ command: "applyMcpConfig", cwd: "/project", sessionId: "session" },
		{ command: "checkMcpServer", cwd: "/project", name: "demo", revision: "revision" },
		{ command: "checkMcpServer", cwd: "/project", name: "demo", revision: "revision", checkId: id },
		{ command: "cancelMcpCheck", checkId: id },
		{ command: "startMcpAuth", cwd: "/project", name: "demo", revision: "revision" },
		{ command: "submitMcpAuth", flowId: id, callbackUrl: "https://callback/?code=value" },
		{ command: "cancelMcpAuth", flowId: id },
	])
		expect(CommandSchema.safeParse(command).success).toBe(true);
	expect(CommandSchema.safeParse({ command: "applyMcpConfig", cwd: "/project" }).success).toBe(
		false,
	);
	expect(
		CommandSchema.safeParse({
			command: "previewMcpImport",
			cwd: "/project",
			scope: "global",
			source: { kind: "upload", text: "x".repeat(256 * 1024 + 1) },
		}).success,
	).toBe(false);
	expect(
		CommandSchema.safeParse({
			command: "saveMcpOverride",
			...mutation,
			name: "demo",
			patch: { command: "x".repeat(256 * 1024) },
		}).success,
	).toBe(false);
});

test("check IDs are client-addressable UUIDs and invalid fields carry edit actions", () => {
	expect(
		CommandSchema.safeParse({
			command: "checkMcpServer",
			cwd: "/project",
			name: "demo",
			revision: "revision",
			checkId: "bad",
		}).success,
	).toBe(false);
	expect(
		McpCheckResultSchema.parse({
			checkId: id,
			revision: "revision",
			status: "failed",
			diagnostics: [
				{ code: "invalid-config", field: "args", action: "edit-config", message: "Invalid args" },
			],
		}).diagnostics[0]?.field,
	).toBe("args");
});

test("MCP results validate inventory, preview and explicit flows", () => {
	expect(
		McpInventoryResultSchema.safeParse({
			config: { mcpServers: {} },
			entries: [],
			candidates: [],
			problems: [],
			revision: "empty",
		}).success,
	).toBe(true);
	expect(
		McpImportPreviewResultSchema.safeParse({
			id,
			previewRevision: "v",
			entries: { demo: { env: { SECRET: { present: true } } } },
			collisions: [],
			destinationPath: "/project/.pi/settings.json",
			resultingPrecedence: [{ name: "demo", wins: true }],
		}).success,
	).toBe(true);
	expect(ApplyMcpConfigResultSchema.parse({ sessionId: "s", applied: true }).applied).toBe(true);
	expect(
		McpCheckResultSchema.parse({
			checkId: id,
			revision: "v",
			status: "failed",
			diagnostics: [{ code: "executable", message: "Missing executable", action: "edit" }],
		}).status,
	).toBe("failed");
	expect(
		McpAuthResultSchema.parse({
			flowId: id,
			revision: "v",
			status: "pending",
			authorizationUrl: "https://auth.example/",
		}).status,
	).toBe("pending");
});
