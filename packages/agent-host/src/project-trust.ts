import type { InlineExtension } from "@earendil-works/pi-coding-agent";

/** Offers the command. The server asks the question, because a person answers it there. */
export function trustCommandExtension(): InlineExtension {
	return {
		name: "mica-trust",
		hidden: true,
		factory: (pi) => {
			pi.registerCommand("trust", {
				description: "Choose whether this repository's extensions and MCP servers load",
				handler: async () => {},
			});
		},
	};
}

/**
 * Whether the files of this host's folder may configure or extend a session.
 *
 * Kept on `globalThis` because the bundled extensions that read the folder themselves
 * load before they are given anything to ask, and are patched to look here. One host
 * serves one folder, so one answer holds for all of its sessions. Unset means that no
 * host is running, and the extensions then behave as they do under Pi's own CLI.
 */
const TRUST = Symbol.for("mica:project-trusted");
const host = globalThis as { [TRUST]?: boolean };

export function projectTrusted(): boolean {
	return host[TRUST] !== false;
}

export function setProjectTrusted(trusted: boolean | undefined): void {
	if (trusted === undefined) delete host[TRUST];
	else host[TRUST] = trusted;
}
