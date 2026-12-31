import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { installToolLoadout, LOAD_TOOLS_TOOL } from "./tool-loadout.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;
type Tool = { name: string; execute: (...args: unknown[]) => Promise<{ details: unknown }> };

function setup(allowed: (name: string) => boolean = () => true) {
	const registered = ["read", "bash", "SubagentWorkflow", "web_search", "github_pr"];
	let active = [...registered];
	const branch: unknown[] = [];
	const handlers: Record<string, Handler> = {};
	let loadTools: Tool | undefined;
	const pi = {
		registerTool: (tool: Tool) => {
			loadTools = tool;
			registered.push(tool.name);
		},
		getAllTools: () => registered.map((name) => ({ name })),
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active = names;
		},
		on: (name: string, handler: Handler) => {
			handlers[name] = handler;
		},
	} as unknown as ExtensionAPI;
	installToolLoadout(pi, allowed);
	const start = (compat: Record<string, boolean>, api = "anthropic-messages") => {
		const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
		handlers.before_agent_start?.(event, {
			model: { api, compat },
			sessionManager: { getBranch: () => branch },
		});
		return event.systemPromptOptions.sections;
	};
	const load = async (names: string[]) => {
		const result = await loadTools?.execute("id", { names });
		branch.push({
			type: "message",
			message: { role: "toolResult", toolName: LOAD_TOOLS_TOOL, details: result?.details },
		});
	};
	return {
		start,
		load,
		active: () => active,
		setActive: (names: string[]) => {
			active = names;
		},
	};
}

const native = { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true };

test("a model that takes inline tool changes gets the rare tools as a list to load", async () => {
	const { start, load, active, setActive } = setup();
	const sections = start(native);
	expect(active()).toEqual(["read", "bash", LOAD_TOOLS_TOOL]);
	expect(sections.tools).toContain("- SubagentWorkflow:");
	expect(sections.tools).toContain("- web_search:");
	await load(["web_search"]);
	expect(active()).toContain("web_search");
	start(native);
	expect(active()).toEqual(["read", "bash", LOAD_TOOLS_TOOL, "web_search"]);
	setActive(["read", "bash", LOAD_TOOLS_TOOL]);
	start(native);
	expect(active()).toContain("web_search");
});

test("any other model keeps every tool declared", () => {
	const { start, active } = setup();
	start(native);
	const sections = start({}, "openai-responses");
	expect(sections.tools).toBeUndefined();
	expect(active().sort()).toEqual(["SubagentWorkflow", "bash", "github_pr", "read", "web_search"]);
});

test("loading never returns a tool the session's policy withholds", async () => {
	const { start, load } = setup((name) => name !== "github_pr");
	const sections = start(native);
	expect(sections.tools).not.toContain("github_pr");
	await expect(load(["github_pr"])).rejects.toThrow("Not loadable: github_pr");
});
