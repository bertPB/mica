/**
 * Slash commands.
 *
 * omp advertises these itself, and the list is already filtered to what can run
 * outside its terminal UI: `buildAvailableSlashCommands` skips any builtin with no
 * `handle`, which drops the 35 TUI-only ones (`/tree`, `/hotkeys`, `/plan`, …). So
 * this list is authoritative — mica does not keep an allowlist of its own.
 *
 * The list is not fixed. Skills, extensions, project `.omp/commands` files, and MCP
 * prompts all contribute, so it varies per session and can change while a session is
 * open (`/reload-plugins`, `/move`). That is what the `commands.updated` event is for.
 */
import { z } from "zod";

/**
 * Where a command came from, straight from omp.
 *
 * This decides what a client can expect to see when the command runs, which is why
 * it is carried through rather than dropped as trivia:
 *
 * - `builtin` — runs inside omp and reports back as terminal text. **That text does
 *   not survive the RPC boundary** (see `commandOutputIsVisible` below), so only the
 *   state change it causes is observable.
 * - `skill`, `custom`, `file`, `mcp_prompt` — expand into a prompt and run a real
 *   turn, so the result streams in like any other reply.
 * - `extension` — an extension's own handler; what it reports depends on the
 *   extension.
 */
export const SlashCommandSourceSchema = z.enum([
	"builtin",
	"skill",
	"extension",
	"custom",
	"mcp_prompt",
	"file",
]);
export type SlashCommandSource = z.infer<typeof SlashCommandSourceSchema>;

const SlashSubcommandSchema = z.object({
	name: z.string(),
	description: z.string().optional(),
	/** e.g. "<name> [--scope project|user]". */
	usage: z.string().optional(),
});

export const SlashCommandSchema = z.object({
	/** Without the leading slash, as omp reports it. */
	name: z.string(),
	description: z.string().optional(),
	aliases: z.array(z.string()).optional(),
	/**
	 * Argument hint, e.g. `<title>` or `[on|off|status]`.
	 *
	 * Its presence is the signal that the command expects arguments — a client should
	 * offer the command for editing rather than running it straight away, or `/rename`
	 * runs with no title and silently does nothing.
	 */
	hint: z.string().optional(),
	subcommands: z.array(SlashSubcommandSchema).optional(),
	source: SlashCommandSourceSchema,
});
export type SlashCommand = z.infer<typeof SlashCommandSchema>;

/**
 * Whether running this command reports anything a client can display.
 *
 * omp's builtins answer through a `command_output` frame, which is **not in
 * `rpc-types.ts` and is dropped by `RpcClient.#handleLine`**. Verified against a
 * real child, where `/context`, `/tools`,
 * `/dirs`, `/rename` and `/fast status` each produced exactly one `command_output`
 * frame and nothing else. So a builtin's text is genuinely unavailable to us.
 *
 * Commands that expand into a prompt run a normal turn instead, and their reply
 * streams in like any other. Clients use this to set expectations honestly rather
 * than leaving the user staring at a chat that did not change.
 */
export function commandOutputIsVisible(source: SlashCommandSource): boolean {
	return source !== "builtin" && source !== "extension";
}

/** True for text a client should route as a slash command rather than a prompt. */
export function isSlashCommandText(text: string): boolean {
	return text.trimStart().startsWith("/");
}
