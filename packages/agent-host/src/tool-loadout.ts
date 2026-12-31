import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const LOAD_TOOLS_TOOL = "load_tools";

/** Tools most turns never call, with the line the model reads instead of their declaration. */
const DEFERRED_TOOLS: Record<string, string> = {
	SubagentWorkflow:
		"run a script that orchestrates many subagents (fan-out, staged review, migrations), only when the user asks for a workflow",
	get_workflow_status: "inspect workflow runs",
	web_search: "search the web",
	fetch_content: "fetch a URL, GitHub repository, PDF or video as readable content",
	get_search_content: "read stored content from an earlier web_search or fetch_content",
	artifact: "create or update a versioned artifact (html, react, markdown, svg, mermaid)",
	github_pr: "read a GitHub pull request: description, files, reviews, checks",
	github_link: "attach a GitHub pull request or issue to this session",
	github_watch: "wait for GitHub CI on a run or pull request",
	pi_claude_marketplace_list: "list configured Claude plugin marketplaces",
	pi_claude_marketplace_plugin_list: "list the plugins in a Claude plugin marketplace",
};

/*
 * Adding a declaration mid-conversation keeps the cached prefix only where the provider takes
 * tool changes inline. Anywhere else a load would resend the whole context uncached, so every
 * tool stays declared.
 */
function defersTools(model: Model<Api> | undefined): boolean {
	if (model?.api !== "anthropic-messages") return false;
	const compat = (model as Model<"anthropic-messages">).compat;
	return (
		compat?.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolChanges === true
	);
}

function loadedOnBranch(branch: SessionEntry[]): Set<string> {
	const loaded = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role !== "toolResult" || message.toolName !== LOAD_TOOLS_TOOL) continue;
		const names = (message.details as { loaded?: unknown } | undefined)?.loaded;
		if (Array.isArray(names))
			for (const name of names) if (typeof name === "string") loaded.add(name);
	}
	return loaded;
}

/**
 * Declare rarely used tools only once the model asks for them.
 *
 * `allowed` is the session's current policy (read-only mode), so loading can never
 * hand back a tool that policy withholds. What was loaded is read back from the branch,
 * so it survives a restart, and a tool an extension registers late is withheld again.
 */
export function installToolLoadout(pi: ExtensionAPI, allowed: (name: string) => boolean): void {
	const deferred = () => {
		const registered = new Set(pi.getAllTools().map((tool) => tool.name));
		return Object.keys(DEFERRED_TOOLS).filter((name) => registered.has(name) && allowed(name));
	};

	pi.registerTool({
		name: LOAD_TOOLS_TOOL,
		label: "Load tools",
		description:
			"Load tools listed in the <tools> section of the system prompt. They can be called from your next call on.",
		parameters: Type.Object({ names: Type.Array(Type.String(), { minItems: 1 }) }),
		async execute(_id, { names }) {
			const available = deferred();
			const unknown = names.filter((name) => !available.includes(name));
			if (unknown.length > 0)
				throw new Error(`Not loadable: ${unknown.join(", ")}. Loadable: ${available.join(", ")}`);
			const active = pi.getActiveTools();
			pi.setActiveTools([...active, ...names.filter((name) => !active.includes(name))]);
			return {
				content: [{ type: "text", text: `Loaded ${names.join(", ")}.` }],
				details: { loaded: names },
			};
		},
	});

	pi.on("before_agent_start", (event, ctx) => {
		const active = pi.getActiveTools();
		const names = deferred();
		if (!defersTools(ctx.model)) {
			const missing = names.filter((name) => !active.includes(name));
			const next = [...active, ...missing].filter((name) => name !== LOAD_TOOLS_TOOL);
			if (missing.length > 0 || next.length !== active.length) pi.setActiveTools(next);
			return;
		}
		const loaded = loadedOnBranch(ctx.sessionManager.getBranch());
		const next = [
			...active.filter((name) => !names.includes(name) || loaded.has(name)),
			...names.filter((name) => loaded.has(name) && !active.includes(name)),
		];
		if (names.length > 0 && !next.includes(LOAD_TOOLS_TOOL)) next.push(LOAD_TOOLS_TOOL);
		if (next.length !== active.length || next.some((name) => !active.includes(name)))
			pi.setActiveTools(next);
		if (names.length === 0) return;
		event.systemPromptOptions.sections.tools = [
			`Load these with ${LOAD_TOOLS_TOOL} when a task needs one:`,
			...names.map((name) => `- ${name}: ${DEFERRED_TOOLS[name]}`),
		].join("\n");
	});
}
