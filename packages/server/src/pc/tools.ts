import { posix, win32 } from "node:path";
import {
	COMMAND_DESCRIPTION,
	type ExecutionTarget,
	type PcAccess,
	type PcOperation,
	type PcRunResult,
	WindowsPathSchema,
} from "@mica/protocol";
import type { HostToolRegistration, HostToolResult } from "../agent/runner.ts";
import { pathIsInside } from "../sessions/workspace.ts";
import type { PcJobRun, PcRunOutcome } from "./access.ts";

const DEFAULT_TIMEOUT_SECONDS = 600;
export const MAX_TIMEOUT_SECONDS = 4 * 60 * 60;

type Run = (
	operation: PcOperation,
	signal: AbortSignal,
	update?: (output: string) => void,
) => Promise<PcRunResult>;

/** A PC that a session's calls can run on, under the access the user gave there. */
export type PcPlace = {
	target: ExecutionTarget;
	/** Resolves with the folder calls start in, once the user has allowed them and it is there. */
	prepare(signal: AbortSignal, update?: (output: string) => void): Promise<string>;
	run(
		operation: PcOperation,
		signal: AbortSignal,
		job?: PcJobRun,
		update?: (output: string) => void,
	): Promise<PcRunOutcome>;
	/** Has the PC delete what it has of a copy, now or when it is back. */
	dropCopy(copyId: string): void;
	access(): PcAccess;
};

/**
 * The machine a call of a project's thread names. Undefined is the server, when it is home. Throws
 * for a machine the thread cannot use.
 */
export type MachineOf = (name: unknown) => PcPlace | undefined;

/**
 * Where a call runs. One that names a machine never falls back to home, also when the project has
 * lost its last PC and the agent still knows the parameter.
 */
export function placeOf(
	name: unknown,
	home: PcPlace | undefined,
	machineOf: MachineOf | undefined,
): PcPlace | undefined {
	if (name === undefined) return home;
	if (!machineOf)
		throw new Error("There is no other machine here now. Leave machine out to run this at home.");
	return machineOf(name);
}

export const MACHINE_PARAMETER = {
	type: "string",
	description:
		"Another machine of the project to run this on, by its name under Machines. Leave it out for home.",
};

/** `start` says where a call runs and how, from its own parameters. */
export function powershellTool(
	description: string,
	properties: Record<string, unknown>,
	start: (
		params: Record<string, unknown>,
		signal: AbortSignal,
		update?: (output: string) => void,
	) => { run: Run; cwd: string } | Promise<{ run: Run; cwd: string }>,
	required: string[] = [],
): HostToolRegistration {
	return {
		name: "powershell",
		label: "PowerShell",
		description: `${description} Returns the exit code and the tail of stdout and stderr. Let a long command print as it goes: the user sees nothing of output that is stored or filtered, so pass tail to get back only the end.`,
		parameters: {
			type: "object",
			properties: {
				description: { type: "string", description: COMMAND_DESCRIPTION },
				...properties,
				command: { type: "string", minLength: 1 },
				timeout: {
					type: "integer",
					minimum: 1,
					maximum: MAX_TIMEOUT_SECONDS,
					description: `Seconds before the command is killed. Default ${DEFAULT_TIMEOUT_SECONDS}.`,
				},
				tail: { type: "integer", minimum: 1, description: "Return only the last N lines." },
			},
			required: ["description", ...required, "command"],
			additionalProperties: false,
		},
		execute: async (params, signal, _context, update) => {
			const given = params as Record<string, unknown>;
			const { command, timeout, tail } = given;
			if (typeof command !== "string" || command.length === 0)
				return failure("powershell requires a command.");
			const seconds =
				typeof timeout === "number" && Number.isInteger(timeout)
					? Math.min(Math.max(timeout, 1), MAX_TIMEOUT_SECONDS)
					: DEFAULT_TIMEOUT_SECONDS;
			const { run, cwd } = await start(given, signal, update);
			const result = await run(
				{ op: "shell", command, cwd, timeoutMs: seconds * 1000 },
				signal,
				update,
			);
			return format(typeof tail === "number" ? lastLines(result, tail) : result);
		},
	};
}

function lastLines(result: PcRunResult, count: number): PcRunResult {
	if (result.status !== "ok" || result.op !== "shell") return result;
	const lines = result.output.trimEnd().split("\n");
	return lines.length <= count
		? result
		: { ...result, output: lines.slice(-count).join("\n"), truncated: true };
}

/** Whether a command waits by sleeping: 30 s at once, or 10 s in each round of a loop. */
export function powershellSleeps(command: string): boolean {
	const code = command
		.replace(/<#[\s\S]*?#>|@'\r?\n[\s\S]*?\n'@|@"\r?\n[\s\S]*?\n"@/gu, "''")
		.replace(/'[^']*'|"(?:[^"`]|`[\s\S])*"|(?<=^|\s)#[^\n]*/gmu, "''");
	const loops = /\b(?:while|for|foreach|do|foreach-object)\b|\|\s*%/iu.test(code);
	const nested = (index: number) =>
		code.slice(0, index + 1).split("{").length > code.slice(0, index).split("}").length;
	return [
		...code.matchAll(
			/(?:^|[\s;{(|&])(?:Start-Sleep|sleep)\s+(?:-(s|m)[a-z]*[\s:]\s*)?(\d+(?:\.\d+)?)/giu,
		),
	].some(({ index, 1: unit, 2: value }) => {
		const seconds = Number(value) / (/m/iu.test(unit ?? "") ? 1000 : 1);
		return seconds >= (loops && nested(index) ? 10 : 30);
	});
}

/** `home` is the PC the session works on, `machineOf` finds the others of its project. */
export function sessionPowershell(
	home: PcPlace | undefined,
	machineOf: MachineOf | undefined,
): HostToolRegistration {
	const where = home
		? `on ${home.target.deviceName}`
		: "on one of the project's PCs; bash runs on the server";
	const folder = home ? home.target.cwd : "this thread's own work folder there";
	const powershell = powershellTool(
		`Run a Windows PowerShell 5.1 command ${where}, as the user's Windows account. Each call starts a fresh process in ${folder}. Use start_job for a build, test or anything else that takes more than about a minute.`,
		machineOf
			? {
					machine: home
						? MACHINE_PARAMETER
						: { type: "string", description: "The PC to run on, by its name under Machines." },
					cwd: {
						type: "string",
						description: `Folder to start in, absolute or relative to the default: ${home ? "your working folder at home, and your own work folder on another machine" : folder}.`,
					},
				}
			: {},
		async ({ machine, cwd }, signal, update) => {
			const place = placeOf(machine, home, machineOf);
			if (!place)
				throw new Error("Name the PC to run this on with machine. bash runs on the server.");
			const start = await place.prepare(signal, update);
			const folder = resolvePath(start, cwd ?? start);
			if (!folder) throw new Error("cwd must be a folder on the PC.");
			return {
				cwd: folder,
				run: (operation, signal, update) => place.run(operation, signal, undefined, update),
			};
		},
		home ? [] : ["machine"],
	);
	return {
		...powershell,
		execute: async (params, ...rest) => {
			const { command } = params as Record<string, unknown>;
			if (typeof command === "string" && powershellSleeps(command))
				return failure(
					"Blocked: this command sleeps to wait for something. Use github_watch for GitHub CI, and for anything else start_job with a command that ends when it is done. Then end the turn; a follow-up turn starts with the result. A pause under 30 s is fine.",
				);
			return powershell.execute(params, ...rest);
		},
	};
}

/** The tools that act on the PC a session works on, under the names the agent already uses. */
export function pcToolsFor(home: PcPlace, machineOf?: MachineOf): HostToolRegistration[] {
	const { target } = home;
	const where = `on ${target.deviceName}`;
	const run: Run = async (operation, signal) => {
		await home.prepare(signal);
		return home.run(operation, signal);
	};
	return [
		sessionPowershell(home, machineOf),
		{
			name: "read",
			label: "Read",
			description: `Read a text file ${where}, or list a folder. Relative paths start from ${target.cwd}. Lines are numbered from 1.`,
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", minLength: 1 },
					offset: { type: "integer", minimum: 1, description: "First line to return." },
					limit: { type: "integer", minimum: 1, maximum: 10_000 },
				},
				required: ["path"],
				additionalProperties: false,
			},
			execute: async (params, signal) => {
				const { path, offset, limit } = params as Record<string, unknown>;
				const resolved = resolvePath(target.cwd, path);
				if (!resolved) return failure("read requires a path on the PC, such as C:\\Users.");
				return format(
					await run(
						{
							op: "read",
							path: resolved,
							...(typeof offset === "number" ? { offset } : {}),
							...(typeof limit === "number" ? { limit } : {}),
						},
						signal,
					),
				);
			},
		},
		{
			name: "write",
			label: "Write",
			description: `Create or replace a text file ${where}, creating missing folders. Relative paths start from ${target.cwd}.`,
			parameters: {
				type: "object",
				properties: { path: { type: "string", minLength: 1 }, content: { type: "string" } },
				required: ["path", "content"],
				additionalProperties: false,
			},
			execute: async (params, signal) => {
				const { path, content } = params as Record<string, unknown>;
				const resolved = resolvePath(target.cwd, path);
				if (!resolved || typeof content !== "string")
					return failure("write requires a path on the PC and the content.");
				return format(await run({ op: "write", path: resolved, content }, signal));
			},
		},
		{
			name: "edit",
			label: "Edit",
			description: `Replace exact text in a file ${where}. oldText must match once unless replaceAll is set. Read the file first.`,
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", minLength: 1 },
					oldText: { type: "string", minLength: 1 },
					newText: { type: "string" },
					replaceAll: { type: "boolean" },
				},
				required: ["path", "oldText", "newText"],
				additionalProperties: false,
			},
			execute: async (params, signal) => {
				const { path, oldText, newText, replaceAll } = params as Record<string, unknown>;
				const resolved = resolvePath(target.cwd, path);
				if (!resolved || typeof oldText !== "string" || !oldText || typeof newText !== "string")
					return failure("edit requires a path on the PC, oldText and newText.");
				return format(
					await run(
						{
							op: "edit",
							path: resolved,
							oldText,
							newText,
							...(replaceAll === true ? { replaceAll: true } : {}),
						},
						signal,
					),
				);
			},
		},
	];
}

/** A project's own files are on the server, so a session on a PC reads and writes those there. */
export function withProjectFiles(
	pcTools: HostToolRegistration[],
	serverTools: readonly HostToolRegistration[],
	folders: readonly string[],
): HostToolRegistration[] {
	const isHere = (path: unknown): path is string =>
		typeof path === "string" &&
		posix.isAbsolute(path) &&
		folders.some((folder) => pathIsInside(folder, posix.normalize(path)));
	return pcTools.map((tool) => {
		const here =
			["read", "write"].includes(tool.name) && serverTools.find(({ name }) => name === tool.name);
		if (!here) return tool;
		return {
			...tool,
			execute: (params, ...rest) => {
				const { path, offset, limit, ...input } = params as Record<string, unknown>;
				if (!isHere(path)) return tool.execute(params, ...rest);
				// The server's tool takes the lines behind the path.
				const lines = limit ? `:${offset ?? 1}+${limit}` : offset ? `:${offset}-` : "";
				return here.execute({ ...input, path: `${path}${lines}` }, ...rest);
			},
		};
	});
}

/** An absolute drive path on the PC, or undefined for anything else. */
export function resolvePath(folder: string, path: unknown): string | undefined {
	if (typeof path !== "string" || path.trim() === "") return undefined;
	const resolved = win32.resolve(folder, path.replaceAll("/", "\\"));
	return WindowsPathSchema.safeParse(resolved).success ? resolved : undefined;
}

export function failure(output: string): HostToolResult {
	return { output, isError: true };
}

export function format(result: PcRunResult): HostToolResult {
	switch (result.status) {
		case "ok":
			switch (result.op) {
				case "shell": {
					const tail = result.truncated ? "[earlier output dropped]\n" : "";
					const code = result.exitCode === null ? "no exit code" : `exit code ${result.exitCode}`;
					return {
						output: `${tail}${result.output}\n\n(${code}, ${(result.durationMs / 1000).toFixed(1)}s)`,
						isError: result.exitCode !== 0,
					};
				}
				case "read":
					return result.truncated
						? `${result.content}\n\n(showing part of ${result.totalLines} lines; use offset and limit for more)`
						: result.content;
				case "write":
					return `Wrote ${result.bytes} bytes.`;
				case "edit":
					return `Replaced ${result.replacements} ${result.replacements === 1 ? "match" : "matches"}.`;
				default:
					return "Done.";
			}
		case "error":
			return failure(result.message);
		case "no-grant":
			return failure("This session has no access to the PC. The user may have revoked it.");
		case "cancelled":
			return failure("Cancelled.");
		case "timeout":
			return failure("The command outlived its timeout and was stopped.");
		case "busy":
			return failure("The PC is running too many commands at once. Try again shortly.");
		case "failed":
			return failure("The PC could not run this.");
	}
	return failure("The PC returned an unknown result.");
}
