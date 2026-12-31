/**
 * A run of tool calls, folded to one row.
 *
 * A turn that makes fourteen calls before it says anything used to grow the transcript by
 * fourteen cards. The run draws one row instead: which tool is in flight while it runs,
 * what it did once it stops, and the newest six calls behind that row.
 *
 * The figures come from the messages themselves. A call's duration is the gap between the
 * message that issued it and the message that carried its result.
 */
import {
	asEditDetails,
	changedLines,
	type DiffFile,
	type MessageId,
	parseDiff,
} from "@mica/protocol";
import { pathWithoutReadSelector } from "./file-links.ts";
import type { ToolActivity, ToolResultMessage } from "./timeline.ts";
import {
	callPlace,
	liveOutput,
	stringArgument,
	terminalLines,
	toolArgumentSummary,
} from "./tool-output.ts";
import type { RunCall } from "./turns.ts";

/** How many calls the open ledger shows. The rest sit behind one row at the top. */
export const LEDGER_CAP = 6;
/**
 * Find the saved choice for a group of calls.
 *
 * A live transcript can briefly split a run around a tool result. When the result moves
 * into its card, the rows merge. Keep the choice by call so the merged row keeps it.
 */
export function foldOpenStateForCallIds(
	choices: Readonly<Record<string, boolean>>,
	callIds: readonly string[],
): boolean | undefined {
	let found = false;
	let open = false;
	for (const callId of callIds) {
		const choice = choices[callId];
		if (choice === undefined) continue;
		found = true;
		open ||= choice;
	}
	return found ? open : undefined;
}

/** What a step is shaded as. */
export type StepMark = "read" | "wrote" | "ran" | "asked";

/** Tools that change a file, so their verb is drawn as work rather than as reading. */
const WRITING_TOOLS: Record<string, true> = { write: true, edit: true, ast_edit: true };

/** Tools that run something rather than read it. */
const RUNNING_TOOLS: Record<string, true> = {
	bash: true,
	powershell: true,
	start_service: true,
	stop_service: true,
};

/** Tools that stop and put a question to the reader. */
const ASKING_TOOLS: Record<string, true> = { ask_user: true, ask: true };

/** Tools that look for something rather than open a named file. */
const SEARCH_TOOLS: Record<string, true> = {
	grep: true,
	ast_grep: true,
	glob: true,
	web_search: true,
};

/** Tools whose argument is a path, so the label can shorten it. */
const PATH_TOOLS: Record<string, true> = {
	read: true,
	write: true,
	edit: true,
	ast_edit: true,
};

/** This app's own tools, whose names and arguments say nothing to a reader. */
const TOOL_WORDS: Record<string, { past: string; present: string }> = {
	Agent: { past: "Started a helper", present: "Starting a helper" },
	artifact: { past: "Worked on an artifact", present: "Working on an artifact" },
	browser_run: { past: "Used the browser", present: "Using the browser" },
	browser_screenshot: { past: "Used the browser", present: "Using the browser" },
	browser_snapshot: { past: "Used the browser", present: "Using the browser" },
	copy_file: { past: "Copied a file", present: "Copying" },
	commit_memory: { past: "Saved a memory", present: "Saving a memory" },
	fetch_content: { past: "Read a web page", present: "Reading a web page" },
	propose_plan: { past: "Published a plan", present: "Publishing a plan" },
	screen: { past: "Used the screen", present: "Using the screen" },
	search_history: { past: "Searched the conversation", present: "Searching the conversation" },
	search_memory: { past: "Searched memory", present: "Searching memory" },
	switch_worktree: { past: "Switched checkout", present: "Switching checkout" },
};

/** What a tool is called in a row: words where there are any, else its own name. */
export function toolWords(toolName: string): { past: string; present: string } {
	return TOOL_WORDS[toolName] ?? { past: toolName, present: toolName };
}

/**
 * The files a step touched.
 *
 * A diff names them exactly, which matters for `edit`: its paths live inside the patch
 * rather than in an argument. Without one, a path-shaped argument is the next best thing.
 */
function stepPaths(toolName: string, argument: string | undefined, files: DiffFile[]): string[] {
	if (files.length > 0) return files.map((file) => file.path);
	if (PATH_TOOLS[toolName] !== true || argument === undefined) return [];
	return argument.split(", ").filter((path) => path.length > 0);
}

function markFor(toolName: string, wrote: boolean): StepMark {
	if (ASKING_TOOLS[toolName] === true) return "asked";
	if (wrote) return "wrote";
	if (RUNNING_TOOLS[toolName] === true) return "ran";
	return "read";
}

/** One call in the run. */
export type FoldedStep = {
	toolCallId: string;
	/** The message that issued the call. */
	messageId: MessageId;
	/** The tool id, lowercase. */
	verb: string;
	/**
	 * The model has not named the call yet, so `verb` is a stand-in.
	 *
	 * Kept apart from the display string so a row can say the call is still being
	 * written, rather than printing the stand-in as though it were a tool.
	 */
	preparing: boolean;
	/** The agent's own one-line summary of the call, as it stated its intent. */
	summary?: string;
	/** What the call was aimed at: a path, a command, a pattern. */
	argument?: string;
	/** Where it ran, when that is not the session's home. */
	place?: string;
	/** The result's timestamp minus the issuing message's. */
	durationMs?: number;
	failed: boolean;
	/** The call changed a file. */
	wrote: boolean;
	/** What the step was doing, for its mark. A failure is drawn over this. */
	kind: StepMark;
	/** The files the step touched, from its diff when it has one, else from its argument. */
	paths: string[];
	/** Lines added and removed, when the step carried a diff. */
	changed?: { added: number; removed: number };
	/** No result yet. */
	running: boolean;
};

export type FoldedRun = {
	/** Calls that came back. */
	done: number;
	/** Calls the run issued. */
	total: number;
	/** The whole run: the first call's message to the last result, or to now while live. */
	elapsedMs?: number;
	/** The call in flight, for the running row. Absent once the run settles. */
	current?: FoldedStep;
	/** The newest observed call, including a call that already finished while the agent writes. */
	latest?: FoldedStep;
	/** Whether the final issued action failed, for the settled row's status. */
	endedOnFailure?: boolean;
	/** The newest calls, oldest first, capped at `LEDGER_CAP`. */
	ledger: FoldedStep[];
	/** The calls held back above the ledger, oldest first. */
	hidden: FoldedStep[];
};

function finiteNonNegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** What a step's glyph shows. Reading only covers `read`; any other tool is `other`. */
export type StepGlyph = "asked" | "wrote" | "ran" | "searched" | "read" | "other";

export function stepGlyph(step: FoldedStep): StepGlyph {
	if (step.preparing) return "other";
	if (step.kind !== "read") return step.kind;
	if (SEARCH_TOOLS[step.verb] === true) return "searched";
	return step.verb === "read" ? "read" : "other";
}

/** A command without the `cd <dir> &&` an agent puts in front of almost every call. */
function commandTarget(command: string): string {
	const bare = command.trimStart().replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, "");
	return bare.split("\n")[0] ?? bare;
}

/** A command says little in one line, so what the agent ran it for comes first. */
export function commandPurpose(step: FoldedStep): string | undefined {
	return step.kind === "ran" ? step.summary : undefined;
}

/** How long a command runs before its output shows under its row. */
const PEEK_AFTER_MS = 3_000;
const PEEK_LINES = 3;

/** The newest lines of a command that has been running for a while. */
export function outputPeek(activity: ToolActivity | undefined, now: number): string | undefined {
	if (activity?.startedAt === undefined || now - activity.startedAt < PEEK_AFTER_MS)
		return undefined;
	const lines = terminalLines(liveOutput(activity) ?? "").filter((line) => line.trim() !== "");
	return lines.length > 0 ? lines.slice(-PEEK_LINES).join("\n") : undefined;
}

const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;

/** What a one-line row says the step was aimed at: a command, a file name, a pattern. */
export function stepTarget(step: FoldedStep): string | undefined {
	if (step.argument === undefined) return undefined;
	if (step.kind === "ran") return commandTarget(step.argument);
	if (step.verb === "copy_file") return fileName(step.argument);
	if (PATH_TOOLS[step.verb] === true) return step.argument.split(", ").map(fileName).join(", ");
	return step.argument;
}

/** Where a path step pointed: the file, the folder it sits in and the lines it read. */
export type StepLocation = { file: string; directory?: string; lines?: string };

export function stepLocation(step: FoldedStep): StepLocation | undefined {
	if (PATH_TOOLS[step.verb] !== true) return undefined;
	const paths = step.paths;
	const only = paths.length === 1 ? paths[0] : undefined;
	if (only === undefined) {
		const files = filesObject(paths);
		return files === undefined ? undefined : { file: files };
	}
	const path = pathWithoutReadSelector(only);
	const selector = only.slice(path.length + 1);
	const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	const file = path.slice(at + 1) || path;
	const directory = at > 0 ? path.slice(0, at) : "";
	return {
		file,
		...(directory ? { directory } : {}),
		...(selector ? { lines: selector.replaceAll("-", "–").replaceAll(",", ", ") } : {}),
	};
}

/**
 * What a settled row says it did, in the agent's absence.
 *
 * Only a command says what it was for, and its words stand alone. Every other word here is
 * read back off the steps themselves: the verb from the kind that won, the object from that
 * step's own arguments. Nothing is inferred.
 */
export type RunLabel = {
	kind: StepGlyph;
	verb: string;
	object?: string;
	added?: number;
	removed?: number;
	/** Where it was done, when that is not the session's home. */
	place?: string;
};

/** One file by name, several by count. */
function filesObject(paths: readonly string[]): string | undefined {
	const unique = [...new Set(paths)];
	const only = unique[0];
	if (unique.length === 0 || only === undefined) return undefined;
	return unique.length === 1 ? fileName(only) : `${unique.length} files`;
}

/**
 * The one step a settled row is named after.
 *
 * A question outranks a change, and a change outranks everything else. Past those the run
 * is named after what it did most, so sixteen reads and one `git status` read as reading.
 * A failure never wins the label: the status mark already carries it, and "it broke" says
 * nothing about what the block was for.
 */
export function runLabel(run: FoldedRun): RunLabel | undefined {
	const steps = run.hidden.concat(run.ledger).filter((step) => !step.running);

	const asked = steps.filter((step) => step.kind === "asked").at(-1);
	if (asked) {
		const subject = asked.summary ?? asked.argument;
		return { kind: "asked", verb: "Asked you", ...(subject ? { object: subject } : {}) };
	}

	/* A rejected edit changed nothing, so it does not name the run. */
	const writes = steps.filter((step) => step.wrote && !step.failed);
	if (writes.length > 0) {
		const object = filesObject(writes.flatMap((step) => step.paths));
		const added = writes.reduce((sum, step) => sum + (step.changed?.added ?? 0), 0);
		const removed = writes.reduce((sum, step) => sum + (step.changed?.removed ?? 0), 0);
		return {
			kind: "wrote",
			verb: "Edited",
			...(object ? { object } : {}),
			...(added + removed > 0 ? { added, removed } : {}),
		};
	}

	const ran = steps.filter((step) => step.kind === "ran");
	const searched = steps.filter((step) => stepGlyph(step) === "searched");
	const reads = steps.filter((step) => stepGlyph(step) === "read");
	const helpers = steps.filter((step) => step.verb === "Agent" && !step.failed);
	const copies = steps.filter((step) => step.verb === "copy_file" && !step.failed);
	const copied = filesObject(copies.flatMap((step) => step.argument ?? []));
	const copyPlaces = new Set(copies.map((step) => step.place));
	const command = ran.filter((step) => step.argument).at(-1);
	const purpose = command && commandPurpose(command);
	const at = (place: string | undefined) => (place ? { place } : {});
	const pattern = searched.filter((step) => step.argument).at(-1)?.argument;
	const files = filesObject(reads.flatMap((step) => step.paths));
	const worded = new Map<string, number>();
	for (const { verb } of steps) {
		const words = verb === "Agent" || verb === "copy_file" ? undefined : TOOL_WORDS[verb]?.past;
		if (words) worded.set(words, (worded.get(words) ?? 0) + 1);
	}
	const candidates: { count: number; label: RunLabel | undefined }[] = [
		{
			count: ran.length,
			label: purpose
				? { kind: "ran", verb: purpose, ...at(command.place) }
				: command?.argument
					? {
							kind: "ran",
							verb: "Ran",
							object: commandTarget(command.argument),
							...at(command.place),
						}
					: undefined,
		},
		{
			count: searched.length,
			label: pattern ? { kind: "searched", verb: "Searched for", object: pattern } : undefined,
		},
		{
			count: reads.length,
			label: files ? { kind: "read", verb: "Read", object: files } : undefined,
		},
		{
			count: copies.length,
			label: copied
				? {
						kind: "other",
						verb: "Copied",
						object: copied,
						...at(copyPlaces.size === 1 ? copies[0]?.place : undefined),
					}
				: undefined,
		},
		{
			count: helpers.length,
			label: {
				kind: "other",
				verb: "Started",
				object: helpers.length === 1 ? "a helper" : `${helpers.length} helpers`,
			},
		},
		...[...worded].map(([verb, count]) => ({ count, label: { kind: "other" as const, verb } })),
	];
	/* A stable sort, so a tie keeps the order above. */
	candidates.sort((a, b) => b.count - a.count);
	return candidates.find((candidate) => candidate.count > 0 && candidate.label)?.label;
}

/**
 * Fold one run to what its row needs.
 *
 * `live` says the run is the newest thing in a turn the agent has not finished, which is
 * the only honest signal that a call is still coming: a call whose result has arrived is
 * finished, but a turn between calls has nothing running and is not over either.
 */
export function foldRun({
	calls: issued,
	results,
	tools,
	live,
	now,
	home,
}: {
	/** The run's calls, in the order they were made. */
	calls: readonly RunCall[];
	results: ReadonlyMap<string, ToolResultMessage>;
	tools: Readonly<Record<string, ToolActivity>>;
	live: boolean;
	now: number;
	/** The name of the PC the session works on, if it does. */
	home?: string | undefined;
}): FoldedRun {
	const calls: FoldedStep[] = [];
	/** The newest timestamp the run has, so a settled run states its own span. */
	let last = 0;
	let first = 0;

	for (const { message, part } of issued) {
		if (first === 0) first = message.timestamp;
		if (message.timestamp > last) last = message.timestamp;

		const activity = tools[part.id];
		const result = results.get(part.id);
		const toolName = part.name || activity?.toolName || "";
		const args =
			Object.keys(part.arguments).length > 0 ? part.arguments : (activity?.arguments ?? {});
		const summary =
			activity?.intent ?? part.intent ?? stringArgument(args, "i", "intent", "description");
		const edit = asEditDetails(activity?.details);
		const wrote =
			WRITING_TOOLS[toolName] === true || edit !== null || result?.changed !== undefined;
		const argument = toolArgumentSummary(toolName, args, activity?.details);
		const place = callPlace(toolName, args, home, activity?.details);
		const files = edit?.diff ? parseDiff(edit.diff, argument) : [];
		const changed = changedLines(files) ?? result?.changed;
		const elapsed = result ? result.timestamp - message.timestamp : undefined;
		const finished =
			result !== undefined || activity?.status === "ok" || activity?.status === "error";

		if (result && result.timestamp > last) last = result.timestamp;

		calls.push({
			toolCallId: part.id,
			messageId: message.id,
			verb: toolName || "tool call",
			preparing: toolName === "",
			...(summary ? { summary } : {}),
			...(argument ? { argument } : {}),
			...(place ? { place } : {}),
			...(finiteNonNegative(elapsed) ? { durationMs: elapsed } : {}),
			failed: result?.isError === true || activity?.status === "error",
			wrote,
			paths: stepPaths(toolName, argument, files),
			...(changed ? { changed } : {}),
			kind: markFor(toolName, wrote),
			running: !finished,
		});
	}

	const done = calls.filter((call) => !call.running).length;
	/*
	 * While the run is live the row is the only thing saying it is alive, so the clock
	 * runs to now. A settled run states the span it actually took.
	 */
	const span = live ? now - first : last - first;
	const elapsedMs = first > 0 && span > 0 ? span : undefined;
	/*
	 * `current` identifies an unfinished call. `latest` keeps the header populated while
	 * the agent is between calls. A batch can run one call at a time, so one that has started
	 * comes before a newer one that waits for it.
	 */
	const unfinished = live ? calls.filter((call) => call.running) : [];
	const current =
		unfinished.findLast((call) => tools[call.toolCallId]?.startedAt !== undefined) ??
		unfinished.at(-1);
	const latest = calls[calls.length - 1];
	/* A recovered failure remains visible in activity, but does not mark the run failed. */
	const endedOnFailure = !live && calls.at(-1)?.failed === true;

	return {
		done,
		total: calls.length,
		...(elapsedMs !== undefined ? { elapsedMs } : {}),
		...(current ? { current } : {}),
		...(latest ? { latest } : {}),
		ledger: calls.slice(Math.max(0, calls.length - LEDGER_CAP)),
		hidden: calls.slice(0, Math.max(0, calls.length - LEDGER_CAP)),
		...(endedOnFailure ? { endedOnFailure: true } : {}),
	};
}
