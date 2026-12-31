import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpImportPreviewResultSchema, McpInventoryResultSchema, MicaError } from "@mica/protocol";
import { type DispatchContext, dispatch } from "./dispatch.ts";
import { McpConfigStore } from "./mcp/config.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "mcp-dispatch-"));
	roots.push(cwd);
	const agentDir = join(cwd, "agent");
	mkdirSync(agentDir);
	writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: {} }));
	return { cwd, ctx: { agentDir, mcpConfig: new McpConfigStore({ agentDir }) } as DispatchContext };
}

test("dispatch exposes redacted inventory and managed mutations without an attached conversation", async () => {
	const { cwd, ctx } = fixture();
	const preview = McpImportPreviewResultSchema.parse(
		await dispatch(
			{
				command: "previewMcpImport",
				cwd,
				scope: "project",
				source: {
					kind: "paste",
					text: JSON.stringify({
						mcpServers: { demo: { command: "original", env: { TOKEN: "private-value" } } },
					}),
				},
			},
			ctx,
		),
	);
	expect(JSON.stringify(preview)).not.toContain("private-value");
	const imported = McpInventoryResultSchema.parse(
		await dispatch(
			{ command: "commitMcpImport", id: preview.id, previewRevision: preview.previewRevision },
			ctx,
		),
	);
	expect(JSON.stringify(imported)).not.toContain("private-value");
	const edited = McpInventoryResultSchema.parse(
		await dispatch(
			{
				command: "saveMcpOverride",
				cwd,
				scope: "project",
				name: "demo",
				patch: { command: "repaired", args: null },
				expectedRevision: imported.revision,
			},
			ctx,
		),
	);
	expect(edited.entries.find((entry) => entry.name === "demo")?.effective?.command).toBe(
		"repaired",
	);
	await expect(
		dispatch(
			{
				command: "resetMcpOverride",
				cwd,
				scope: "project",
				name: "demo",
				expectedRevision: imported.revision,
			},
			ctx,
		),
	).rejects.toMatchObject({ code: "invalid_state" });
	const reset = McpInventoryResultSchema.parse(
		await dispatch(
			{
				command: "resetMcpOverride",
				cwd,
				scope: "project",
				name: "demo",
				expectedRevision: edited.revision,
			},
			ctx,
		),
	);
	const demo = reset.entries.find((entry) => entry.name === "demo");
	expect(demo?.effective?.command).toBe("original");
	const id = demo?.occurrences.find((item) => item.layer.startsWith("snapshot:"))?.layer.slice(9);
	if (!id) throw new Error("snapshot missing");
	const unlinked = McpInventoryResultSchema.parse(
		await dispatch(
			{
				command: "unlinkMcpSource",
				cwd,
				scope: "project",
				source: { id },
				expectedRevision: reset.revision,
			},
			ctx,
		),
	);
	expect(unlinked.entries.some((entry) => entry.name === "demo")).toBe(false);
	expect(
		McpInventoryResultSchema.parse(await dispatch({ command: "getMcpInventory", cwd }, ctx))
			.revision,
	).toBe(unlinked.revision);
	await expect(
		dispatch(
			{
				command: "previewMcpImport",
				cwd,
				scope: "global",
				source: { kind: "discovered", source: { path: "/arbitrary/client/path" }, names: ["demo"] },
			},
			ctx,
		),
	).rejects.toMatchObject({ code: "invalid_state" });
});

test("application requires a matching conversation and checks require socket ownership", async () => {
	let calls = 0;
	const runner = {
		cwd: "/project",
		started: true,
		reloadTools: async () => {
			calls++;
		},
	};
	const ctx = {
		supervisor: {
			get: (id: string) => (id === "s" ? runner : null),
			attach: async () => {
				throw new MicaError("session_not_found", "Conversation not found");
			},
			assertCommandAllowed: () => {},
			touch: () => {},
		},
	} as unknown as DispatchContext;
	await expect(
		dispatch({ command: "applyMcpConfig", sessionId: "s", cwd: "/other" }, ctx),
	).rejects.toMatchObject({ code: "invalid_state" });
	await expect(
		dispatch({ command: "applyMcpConfig", sessionId: "missing", cwd: "/project" }, ctx),
	).rejects.toMatchObject({ code: "session_not_found" });
	expect(calls).toBe(0);
	expect(
		await dispatch({ command: "applyMcpConfig", sessionId: "s", cwd: "/project" }, ctx),
	).toEqual({ sessionId: "s", applied: true });
	expect(calls).toBe(1);
	await expect(
		dispatch(
			{ command: "checkMcpServer", cwd: "/project", name: "demo", revision: "revision" },
			ctx,
		),
	).rejects.toThrow("Socket required");
});
