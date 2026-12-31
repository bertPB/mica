/**
 * Trimming what a tool card would otherwise say twice.
 */
import {
	CommandOutputMetadataSchema,
	hashlinePaths,
	SCREEN_TOOL_NAME,
	SERVER_MACHINE,
} from "@mica/protocol";
import { summarizeHubCall } from "./hub-output.ts";
import { asScreenDetails, screenSummary } from "./screen-output.ts";
import type { ToolActivity } from "./timeline.ts";

export function chatToolActivity(
	name: string,
	args: Record<string, unknown>,
	servers: readonly string[],
): string {
	if (
		[
			"browser_run",
			"browser_snapshot",
			"browser_screenshot",
			"web_search",
			"fetch_content",
			"get_search_content",
		].includes(name)
	)
		return "Browsing";
	if (name === "mcpScript") return "Using integrations";
	const target =
		typeof args.tool === "string"
			? args.tool
			: typeof args.describe === "string"
				? args.describe
				: name;
	const server = [...servers]
		.sort((a, b) => b.length - a.length)
		.find(
			(server) =>
				args.server === server ||
				args.connect === server ||
				args.name === server ||
				target.startsWith(`${server}_`),
		);
	if (server) return `Using ${server}`;
	return name === "mcp" ? "Using integrations" : "Thinking";
}

export function commandOutputMetadata(details: unknown) {
	const value =
		details && typeof details === "object" && "commandOutput" in details
			? details.commandOutput
			: undefined;
	const parsed = CommandOutputMetadataSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}
/**
 * Drop a trailing `Original command: …` echo when the card already shows that command.
 *
 * omp's tool guards refuse a call and quote it back — "Blocked: use the `read` tool …
 * Original command: pwd && git -C …". The card prints the command it ran directly
 * above, so the echo repeats a line already on screen, and for a long pipeline it is
 * the bulk of the block.
 *
 * Only removed when the quoted text **matches** what is being displayed. That is what
 * makes this a de-duplication rather than a guess at someone else's error format: if
 * the wording changes, or the echo quotes something different from what the card shows,
 * nothing is hidden. The label itself is matched loosely because it is a label; the
 * command is matched exactly because it is the evidence.
 */
export function withoutEchoedCommand(output: string, shown: string | undefined): string {
	if (!shown) return output;
	const marker = output.lastIndexOf("Original command:");
	if (marker < 0) return output;

	const echoed = output.slice(marker + "Original command:".length).trim();
	if (echoed !== shown.trim()) return output;

	return output.slice(0, marker).trimEnd();
}

/**
 * The first line of some output, for a collapsed summary.
 *
 * Tool failures are usually front-loaded — "Blocked: use the `read` tool …", the first
 * line of a traceback — so one line is enough to know whether it needs opening.
 */
export function firstLine(text: string, max = 100): string {
	const line = text.trimStart().split("\n", 1)[0]?.trim() ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function runsCommand(toolName: string): boolean {
	return toolName === "bash" || toolName === "powershell";
}

/** What a command that is still running has printed so far, how far a copy is, or who has the screen. */
export function liveOutput(activity: ToolActivity | undefined): string | undefined {
	return activity?.status === "running" &&
		!activity.output &&
		(runsCommand(activity.toolName) ||
			activity.toolName === "copy_file" ||
			activity.toolName === SCREEN_TOOL_NAME)
		? partialResultText(activity.partialResult)
		: undefined;
}

/** Where a project thread's call runs, or a copy goes, leaving out the thread's home. */
export function callPlace(
	toolName: string,
	args: Record<string, unknown>,
	home: string = SERVER_MACHINE,
	details?: unknown,
): string | undefined {
	const away = (key: string) => {
		// An agent with one machine to operate does not name it.
		const machine =
			stringArgument(args, key)?.trim() ?? asScreenDetails(toolName, details)?.machine;
		return machine?.toLowerCase() === home.toLowerCase() ? undefined : machine;
	};
	if (toolName === "copy_file") {
		const [from, to] = [away("fromMachine"), away("toMachine")];
		if (from && to) return `${from} to ${to}`;
		return to ? `to ${to}` : from && `from ${from}`;
	}
	return ["powershell", "start_job", SCREEN_TOOL_NAME].includes(toolName)
		? away("machine")
		: undefined;
}

const ESCAPES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences start with one.
	/\u001b(?:\[[0-?]*[ -/]*(?:[@-~]|$)|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

/**
 * The lines a terminal would show, without colours.
 *
 * A progress bar goes back to the start of its line, with a carriage return or an escape to the
 * first column, and writes over it. Only its last state is kept.
 */
export function terminalLines(text: string): string[] {
	return text
		.replaceAll("\u001b[1G", "\r")
		.replace(ESCAPES, "")
		.replace(/\n$/, "")
		.split("\n")
		.map((line) => line.replace(/\r+$/, "").split("\r").at(-1) ?? "");
}

/** The text a running tool has reported so far, from a `tool.update` partial result. */
export function partialResultText(partial: unknown): string | undefined {
	if (typeof partial !== "object" || partial === null || !("content" in partial)) return undefined;
	const { content } = partial;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.flatMap((part: unknown) =>
			typeof part === "object" &&
			part !== null &&
			"type" in part &&
			part.type === "text" &&
			"text" in part &&
			typeof part.text === "string"
				? [part.text]
				: [],
		)
		.join("");
	return text === "" ? undefined : text;
}

/**
 * The tool calls whose failure the agent has already moved past.
 *
 * A failed call is worth reading while it is the latest thing that happened. Once the
 * agent has carried on — asked something else, answered — the failure is history and
 * the outcome is further down the page, so it can fold away to one line.
 *
 * Structural on purpose. Pairing a failure with its retry does not work here: omp's
 * guards exist to send the agent to a *different* tool, so `bash` being refused is
 * followed by `read` or `grep`, and matching on tool name would miss the common case
 * entirely. "Did anything happen afterwards" needs no such guessing.
 *
 * A result that is still the last message stays open — that is the one being waited on.
 *
 * Nothing folds while the turn is still running. Otherwise a failure appears, is read,
 * and collapses under the reader the instant the agent's next message starts — content
 * disappearing mid-read is worse than the clutter this removes. Once the turn is over,
 * the whole exchange settles at once.
 */
export function movedPast(
	messages: readonly { role: string; toolCallId?: string }[],
	streaming = false,
): Set<string> {
	const past = new Set<string>();
	if (streaming) return past;
	for (let index = 0; index < messages.length - 1; index += 1) {
		const message = messages[index];
		if (message?.role !== "toolResult" || !message.toolCallId) continue;
		past.add(message.toolCallId);
	}
	return past;
}

/** One helper a `task` call asked for. */
export type SpawnRequest = { name?: string; agent?: string; task?: string };

/**
 * The helpers a `task` call asked for.
 *
 * Its arguments are `{ context, tasks: [...], i }`, and dumping that as JSON puts the
 * assignment on screen as an escaped blob — while `i` is already shown as the step's
 * intent and `context` is preamble the helpers share. The list is the part worth
 * reading, so it is pulled out and rendered as a list.
 *
 * Returns nothing when the shape is not what is expected, so an omp change falls back
 * to the raw dump rather than silently showing less than there is.
 */
export function spawnRequests(args: Record<string, unknown>): SpawnRequest[] | undefined {
	const tasks = args.tasks;
	if (!Array.isArray(tasks) || tasks.length === 0) return undefined;
	const requests: SpawnRequest[] = [];
	for (const entry of tasks) {
		if (!entry || typeof entry !== "object") return undefined;
		const { name, agent, task } = entry as Record<string, unknown>;
		requests.push({
			...(typeof name === "string" ? { name } : {}),
			...(typeof agent === "string" ? { agent } : {}),
			...(typeof task === "string" ? { task } : {}),
		});
	}
	return requests;
}

/**
 * Arguments worth dumping, minus what the card already says.
 *
 * omp threads a short intent through most tools as `i` — "Waiting for timed subagent" —
 * and the card shows it beside the tool name. Leaving it in the dump prints it twice,
 * two lines apart. `intent` and `description` are the same field under other names.
 *
 * Returns nothing when that leaves an empty object, so a tool whose only argument was
 * its intent shows no dump at all rather than an empty brace pair.
 */
export function argsWorthShowing(
	args: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const rest: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(args)) {
		if (key === "i" || key === "intent" || key === "description") continue;
		rest[key] = value;
	}
	return Object.keys(rest).length > 0 ? rest : undefined;
}

/** The first of these keys holding some text. */
export const stringArgument = (
	args: Record<string, unknown>,
	...keys: string[]
): string | undefined => {
	for (const key of keys) {
		const value = args[key];
		if (typeof value === "string" && value.trim() !== "") return value;
	}
	return undefined;
};

/**
 * What one `mcp` call was for.
 *
 * The adapter gives the model a single tool and asks it to say what it wants in the
 * arguments, so the arguments are the only place a reader can learn which server
 * and which of its tools were involved. A successful call attaches no structured
 * details at all; the adapter only sends those when something failed.
 *
 * The names it returns are `<server>_<tool>`, so `chrome_devtools_take_screenshot`
 * reads as the server and the thing it did without any unpacking.
 */
function summarizeMcpCall(args: Record<string, unknown>): string | undefined {
	const tool = stringArgument(args, "tool");
	if (tool) return tool;
	const search = stringArgument(args, "search");
	if (search) return `search ${search}`;
	const describe = stringArgument(args, "describe");
	if (describe) return `describe ${describe}`;
	/* No argument at all is the status call, which is how the model finds its bearings. */
	return Object.keys(args).length === 0 ? "status" : undefined;
}

/**
 * One-line summary of what a tool was asked to do.
 *
 * The card prints it as the step's argument, and the helper record prints the same
 * string in its own card header, which is why it lives here rather than in either.
 */
export function toolArgumentSummary(
	name: string,
	args: Record<string, unknown>,
	details?: unknown,
): string | undefined {
	switch (name) {
		case "bash":
			return stringArgument(args, "command", "cmd");
		case "powershell":
			return stringArgument(args, "command");
		case "read":
			return stringArgument(args, "path", "file_path", "filePath");
		case "edit": {
			const direct = stringArgument(args, "path", "file_path", "filePath");
			if (direct) return direct;
			const input = stringArgument(args, "input", "_input", "patch");
			const paths = input ? hashlinePaths(input) : [];
			return paths.length > 0 ? paths.join(", ") : undefined;
		}
		case "write":
			return stringArgument(args, "path", "file_path", "filePath");
		case "grep":
		case "ast_grep":
			return stringArgument(args, "pattern", "query");
		case "copy_file":
			return stringArgument(args, "from");
		case "glob":
			return stringArgument(args, "pattern", "glob");
		case "web_search":
			return stringArgument(args, "query");
		case "task":
			return stringArgument(args, "description", "prompt");
		case "hub":
			return summarizeHubCall(args);
		case "mcp":
			return summarizeMcpCall(args);
		case SCREEN_TOOL_NAME:
			return screenSummary(args, asScreenDetails(name, details));
		default:
			return stringArgument(
				args,
				"command",
				"cmd",
				"code",
				"path",
				"file_path",
				"filePath",
				"query",
				"pattern",
				"glob",
				"input",
				"_input",
				"patch",
			);
	}
}
