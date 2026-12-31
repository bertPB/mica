import { describe, expect, test } from "bun:test";
import { commandOutputIsVisible, isSlashCommandText, SlashCommandSchema } from "@mica/protocol";
import { toSlashCommands } from "./mapper.ts";

describe("mapping omp's advertised commands", () => {
	test("carries name, description, hint, aliases, and source", () => {
		const mapped = toSlashCommands([
			{
				name: "rename",
				description: "Rename the session",
				aliases: ["title"],
				input: { hint: "<title>" },
				source: "builtin",
			},
		]);

		expect(mapped).toEqual([
			{
				name: "rename",
				description: "Rename the session",
				aliases: ["title"],
				hint: "<title>",
				source: "builtin",
			},
		]);
		// The wire shape has to survive validation at the client end.
		expect(SlashCommandSchema.parse(mapped[0])).toBeTruthy();
	});

	test("an unrecognized source is dropped rather than guessed at", () => {
		/*
		 * `source` is what tells a client whether to expect any visible result. A wrong
		 * guess would set the wrong expectation, which is worse than omitting the row.
		 */
		expect(toSlashCommands([{ name: "future", source: "telepathy" }])).toEqual([]);
	});

	test("entries with no usable name are skipped", () => {
		expect(
			toSlashCommands([{ source: "builtin" }, { name: "", source: "builtin" }, null, 7]),
		).toEqual([]);
	});

	test("an absent hint stays absent instead of becoming an empty string", () => {
		// The palette treats "has a hint" as "needs arguments", so an empty string here
		// would make every argument-free command ask for arguments.
		const [mapped] = toSlashCommands([{ name: "context", source: "builtin", input: {} }]);
		expect(mapped && "hint" in mapped).toBe(false);
	});

	test("subcommands come through with their usage text", () => {
		const [mapped] = toSlashCommands([
			{
				name: "mcp",
				source: "builtin",
				subcommands: [
					{ name: "add", description: "Add a server", usage: "<name> [--scope project|user]" },
					{ name: 42 },
				],
			},
		]);
		expect(mapped?.subcommands).toEqual([
			{ name: "add", description: "Add a server", usage: "<name> [--scope project|user]" },
		]);
	});

	test("non-string aliases are filtered out, not passed through", () => {
		const [mapped] = toSlashCommands([
			{ name: "usage", source: "builtin", aliases: ["cost", 3, null] },
		]);
		expect(mapped?.aliases).toEqual(["cost"]);
	});
});

describe("what a client can expect to see", () => {
	test("builtin output is not visible, because RPC drops it", () => {
		/*
		 * omp answers its builtins with a `command_output` frame. That type is absent
		 * from `rpc-types.ts` and `RpcClient.#handleLine` returns before any listener
		 * sees it, confirmed against a real child.
		 */
		expect(commandOutputIsVisible("builtin")).toBe(false);
		expect(commandOutputIsVisible("extension")).toBe(false);
	});

	test("commands that expand into a prompt run a real turn, so they are visible", () => {
		for (const source of ["skill", "custom", "file", "mcp_prompt"] as const) {
			expect(commandOutputIsVisible(source)).toBe(true);
		}
	});
});

describe("recognizing slash-command text", () => {
	test("leading whitespace does not hide a command", () => {
		expect(isSlashCommandText("  /context")).toBe(true);
	});

	test("a slash inside a sentence is not a command", () => {
		// Otherwise mentioning a path would trigger a state resync on every message.
		expect(isSlashCommandText("look in /usr/bin")).toBe(false);
		expect(isSlashCommandText("")).toBe(false);
	});
});
