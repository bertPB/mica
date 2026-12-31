import { describe, expect, test } from "bun:test";
import type { SlashCommand } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { CommandPalette, chooseCommand, filterCommands } from "./CommandPalette.tsx";

const command = (name: string, extra: Partial<SlashCommand> = {}): SlashCommand => ({
	name,
	source: "builtin",
	...extra,
});

describe("choosing a command", () => {
	test("a command taking arguments is offered for editing, not run", () => {
		/*
		 * `/rename` with no title does nothing at all — omp's handler needs the
		 * argument. Running it straight away would look like a broken palette.
		 */
		expect(chooseCommand(command("rename", { hint: "<title>" }))).toEqual({
			kind: "edit",
			text: "/rename ",
		});
	});

	test("subcommands count as needing arguments too", () => {
		// `/mcp` alone is not a command, it is a namespace.
		expect(chooseCommand(command("mcp", { subcommands: [{ name: "list" }] }))).toEqual({
			kind: "edit",
			text: "/mcp ",
		});
	});
	test("a skill is offered for editing so the composer can attach a skill token", () => {
		expect(chooseCommand(command("skill:team-skills-pr", { source: "skill" }))).toEqual({
			kind: "edit",
			text: "/skill:team-skills-pr ",
		});
	});

	test("a command taking nothing runs immediately", () => {
		expect(chooseCommand(command("context"))).toEqual({ kind: "run", text: "/context" });
	});

	test("an empty subcommand list is not treated as needing arguments", () => {
		expect(chooseCommand(command("fresh", { subcommands: [] })).kind).toBe("run");
	});
});

describe("filtering", () => {
	const commands = [
		command("add-dir", { hint: "<path>" }),
		command("context"),
		command("compact"),
		command("model"),
		command("usage", { aliases: ["cost"] }),
		command("tools", { description: "List the available tools" }),
	];

	test("an empty query keeps everything, in the given order", () => {
		expect(filterCommands(commands, "  ").map((entry) => entry.name)).toEqual(
			commands.map((entry) => entry.name),
		);
	});

	test("a name prefix outranks a match in the middle", () => {
		// "co" appears inside "add-dir"? No — but it does inside neither; the real
		// case is that prefix matches must come first among several hits.
		const names = filterCommands(commands, "co").map((entry) => entry.name);
		expect(names[0]).toBe("compact");
		expect(names).toContain("context");
		// `usage` only matches through its alias "cost", so it ranks below both names.
		expect(names.indexOf("usage")).toBeGreaterThan(names.indexOf("context"));
	});

	test("a leading slash is ignored, so typing /mo works", () => {
		expect(filterCommands(commands, "/mo").map((entry) => entry.name)).toEqual(["model"]);
	});

	test("descriptions match, but rank last", () => {
		const names = filterCommands(commands, "available").map((entry) => entry.name);
		expect(names).toEqual(["tools"]);
	});

	test("no match is an empty list rather than everything", () => {
		// Falling back to the full list would silently run the wrong command on Enter.
		expect(filterCommands(commands, "zzz")).toEqual([]);
	});
});

describe("asking for the list again", () => {
	const render = (commands: SlashCommand[]): string =>
		renderToStaticMarkup(
			<CommandPalette
				commands={commands}
				onRun={() => undefined}
				onEdit={() => undefined}
				onClose={() => undefined}
				onReload={() => undefined}
			/>,
		);

	test("the control is there even when the list looks complete", () => {
		/*
		 * The list can arrive short: the read on subscribe can beat the MCP servers to
		 * it, and each push replaces the whole set. Offering the reload only in the empty
		 * state left the one case that needs it most with no way to ask again.
		 */
		const markup = render([command("context"), command("model")]);

		expect(markup).toContain("Reload");
		expect(markup).not.toContain("No commands yet");
	});

	test("an empty list says so and still offers the control", () => {
		const markup = render([]);

		expect(markup).toContain("No commands yet");
		expect(markup).toContain("Reload");
	});

	test("no control where there is no session to ask", () => {
		// The new-session composer has no session, so a refetch could only lie.
		const markup = renderToStaticMarkup(
			<CommandPalette
				commands={[]}
				onRun={() => undefined}
				onEdit={() => undefined}
				onClose={() => undefined}
			/>,
		);

		expect(markup).toContain("No commands yet");
		expect(markup).not.toContain("Reload");
	});
});
