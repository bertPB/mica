import { expect, test } from "bun:test";
import { unknownToolHint } from "./session.ts";

test("unknown tools explain read-only restrictions and casing", () => {
	const hint = (name: string, active: string[], withheld: string[] = []) =>
		unknownToolHint(name, active, withheld);
	expect(hint("Bash", ["read"], ["bash"])).toBe(
		"`bash` is not available in read-only mode. Available tools: read.",
	);
	expect(hint("Bash", ["bash"])).toContain("Use `bash` instead of `Bash`");
	expect(hint("Explore", ["read"])).toBe("Tool `Explore` not found. Available tools: read.");
});

test("agent hints read the registry at lookup time", async () => {
	const path = "@tintinweb/pi-subagents/src/agent-types.ts";
	const { setDefaultsDisabled, isDefaultsDisabled, registerAgents } = await import(path);
	const previous = isDefaultsDisabled();
	const hint = () => unknownToolHint("Explore", ["Agent"], []);
	try {
		setDefaultsDisabled(true);
		registerAgents(new Map());
		expect(hint()).not.toContain("subagent_type");
		setDefaultsDisabled(false);
		registerAgents(new Map());
		expect(hint()).toContain('subagent_type: "Explore"');
	} finally {
		setDefaultsDisabled(previous);
		registerAgents(new Map());
	}
});
