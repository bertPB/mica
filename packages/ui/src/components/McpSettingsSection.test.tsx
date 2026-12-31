/**
 * The adapter reports this same state to its own terminal panel. These check it now
 * has somewhere to be seen, because finding out what is connected used to mean
 * running `/mcp` and watching nothing happen.
 */
import { describe, expect, test } from "bun:test";
import type { McpServerStatus, McpStatus } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import type { MicaClient } from "../lib/client.ts";
import { logFor, McpSettingsSection } from "./McpSettingsSection.tsx";

const server = (over: Partial<McpServerStatus> = {}): McpServerStatus => ({
	name: "github",
	status: "connected",
	toolCount: 12,
	disabled: false,
	listenState: "active",
	...over,
});

const status = (servers: McpServerStatus[]): McpStatus => ({
	servers,
	totalTools: servers.reduce((total, entry) => total + entry.toolCount, 0),
	totalResources: 0,
	connectedCount: servers.filter((entry) => entry.status === "connected").length,
	disabledCount: servers.filter((entry) => entry.disabled).length,
});

describe("the MCP servers a conversation can reach", () => {
	test("offers import before any conversation exists", () => {
		const client = { send: async () => ({}) } as unknown as MicaClient;
		const html = renderToStaticMarkup(
			<McpSettingsSection status={undefined} client={client} cwd="/project" />,
		);
		expect(html).toContain("Import servers");
		expect(html).toContain("loading-line");
		expect(html).not.toContain("Open a conversation");
	});
	test("lists configured servers without a session", () => {
		const html = renderToStaticMarkup(
			<McpSettingsSection
				status={undefined}
				configured={[
					{ name: "global-server", source: "global", command: "example-mcp" },
					{ name: "project-server", source: "project", url: "https://example.com/mcp" },
					{ name: "plugin-server", source: "plugin" },
				]}
			/>,
		);
		for (const text of [
			"global-server",
			"project-server",
			"plugin-server",
			"example-mcp",
			"https://example.com/mcp",
			"Status shown once a conversation starts.",
		]) {
			expect(html).toContain(text);
		}
		expect(html).not.toContain("Reconnect");
	});
	test("names each one with where it stands", () => {
		const html = renderToStaticMarkup(
			<McpSettingsSection
				status={status([server(), server({ name: "linear", status: "needs-auth", toolCount: 0 })])}
			/>,
		);

		expect(html).toContain("github");
		expect(html).toContain("Connected");
		expect(html).toContain("linear");
		// The one state that is a button rather than an error, once auth lands.
		expect(html).toContain("Needs sign-in");
	});

	test("counts tools in the singular when there is one", () => {
		const html = renderToStaticMarkup(
			<McpSettingsSection status={status([server({ toolCount: 1 })])} />,
		);

		expect(html).toContain("1 tool");
		expect(html).not.toContain("1 tools");
	});

	test("says when a list may be out of date", () => {
		const html = renderToStaticMarkup(
			<McpSettingsSection status={status([server({ status: "cached", catalogStale: true })])} />,
		);

		expect(html).toContain("may be out of date");
	});

	test("says how long ago a server failed, in minutes once it is past one", () => {
		const html = renderToStaticMarkup(
			<McpSettingsSection
				status={status([server({ status: "failed", failedAgoSeconds: 185, toolCount: 0 })])}
			/>,
		);

		expect(html).toContain("Failed 3m ago");
	});

	test("distinguishes no servers from no conversation", () => {
		expect(renderToStaticMarkup(<McpSettingsSection status={status([])} />)).toContain(
			"No MCP servers are configured",
		);
		expect(renderToStaticMarkup(<McpSettingsSection status={undefined} />)).toContain(
			"Open a conversation",
		);
	});

	test("gives each server its own log lines, and shared ones to all", () => {
		const at = 0;
		const log = [
			{ level: "error" as const, message: "MCP: Failed to connect to github: ENOENT", at },
			{ level: "info" as const, message: "MCP: Reconnected to github-enterprise (3 tools)", at },
			{ level: "error" as const, message: "MCP initialization failed: bad config", at },
		];
		const names = ["github", "github-enterprise"];

		expect(logFor(log, "github", names).map((entry) => entry.message)).toEqual([
			"MCP: Failed to connect to github: ENOENT",
			"MCP initialization failed: bad config",
		]);
		expect(logFor(log, "github-enterprise", names)).toHaveLength(2);
	});
});
