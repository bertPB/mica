import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/** Gives non-terminal clients the same reload command Pi exposes interactively. */
export function createReloadExtension(): InlineExtension {
	return {
		name: "mica-reload",
		hidden: true,
		factory: (pi) => {
			pi.registerCommand("reload", {
				description: "Reload extensions, skills, prompts and MCP servers",
				handler: async (_args, context) => {
					await context.reload();
				},
			});
		},
	};
}
