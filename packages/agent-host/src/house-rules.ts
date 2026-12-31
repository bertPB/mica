import { homedir } from "node:os";
import { join } from "node:path";
import { type ExtensionAPI, loadProjectContextFiles } from "@earendil-works/pi-coding-agent";

export const HOUSE_RULES_EXTENSION_PATH = join(import.meta.dir, "house-rules.ts");

/**
 * The prose rules every agent in this host runs under.
 *
 * A session gets them through `appendSystemPrompt`. A subagent cannot: base Pi's
 * subagent runner builds the child's prompt with `appendSystemPromptOverride: () => []`
 * and `noContextFiles: true`, so neither these nor the project's `AGENTS.md` survive
 * the hop. The same strings are re-applied in the child by the extension below,
 * forwarded through `PI_SUBAGENT_EXTENSION_PATHS`.
 */
export const HOUSE_RULES = [
	"Do not use em dashes (—) in any prose you produce: chat replies, files you write, reports, documentation, commit messages, PR descriptions. Use commas, parentheses, or separate sentences instead. Preserve them only in verbatim quotations and existing code or data, and do not copy the style of em-dashed text you are shown, including skill instructions and subagent reports.",
	"Use comments sparingly. Never restate what or how the code does. Add a comment only to explain why a non-obvious decision, constraint, workaround, or tradeoff exists.",
	'Never end a turn by announcing work you could do now. If you can run it, run it, then report the result. If you must stop, for approval, a destructive action, or a decision only the user can make, end with that question itself, not with a statement of what you intend to do. "I can run X", "next I\'ll do Y" and "we should now do Z" are not turn endings.',
	"A question from the user does not replace the work in flight. Answer it, then carry on with what was already agreed in the same turn.",
	"In a primary session, use the mica-brainstorming skill for every request that adds a capability or meaningfully changes behavior. Skip bug fixes, mechanical refactors, docs-only work, and tiny copy or style edits. A delegated subagent with a specific implementation task must follow that task and must not restart brainstorming.",
	"In a primary session, when propose_plan is available, use the mica-writing-plans skill before submitting a plan.",
	"Make the smallest change that fully solves the request at its root cause. Reuse existing helpers and patterns before you write new code. Do not add unrequested abstractions, options, configuration, fallbacks, or scaffolding. Before you report a change done, reread the diff and ask whether it is overbuilt: remove speculative code, tests that protect no required behavior, one-use helpers, and guards for cases that cannot happen.",
	"Treat every fix, including review findings from bots, scanners, people or the review agent, as a question about the root cause. Before fixing, find the invariant or design flaw behind it and check git history for earlier fixes in the same area: several fixes in one area mean a design flaw. Fix the whole class at one source of truth, not the reported scenario. Never copy a rule from one module into another; share one function. Judge each finding and accept it, or decline it with a reason. The review agent's output is input, not a gate: do not patch every edge case it raises.",
	"A small change never means a shorter process. Required skill reads, tool rules, checks, and records that the repository asks for (for example a test coverage decision or a risk table) still apply. When instructions conflict, the more specific one wins: repository instructions and skills first, then tool rules, then general style guidance such as brevity.",
] as const;

/**
 * The `AGENTS.md` chain a session gets and a subagent does not, rendered the way
 * base Pi's own `buildSystemPrompt` renders it so both look identical to the model.
 */
export function contextFilesSection(cwd: string, agentDir: string): string {
	const files = loadProjectContextFiles({ cwd, agentDir });
	if (files.length === 0) return "";
	let section = "\n\n<project_context>\n\nProject-specific instructions and guidelines:\n\n";
	for (const { path, content } of files)
		section += `<project_instructions path="${path}">\n${content}\n</project_instructions>\n\n`;
	return `${section}</project_context>\n`;
}

(globalThis as Record<symbol, unknown>)[Symbol.for("mica:repository-rules")] = (
	cwd: string,
	agentDir: string,
) => `${HOUSE_RULES.join("\n\n")}${contextFilesSection(cwd, agentDir)}`;

/*
 * Only unambiguous in-place writers are blocked, outside quoted text. A general `>`
 * check would also hit `2>&1`, `> /dev/null`, and prose such as commit messages.
 * `tee` is blocked only when fed authored text: teeing a program's output keeps a
 * copy of it, which the write tool cannot do.
 */
const BASH_FILE_WRITES: readonly RegExp[] = [
	/\bsed\b[^|;&\n]*\s(?:-[a-zA-Z]*i|--in-place)/,
	/\bperl\b[^|;&\n]*\s-[a-zA-Z]*i/,
	/(?:^|[;&\n])\s*(?:echo|printf|cat)\b[^|;&\n]*\|\s*(?:sudo\s+)?tee\b/m,
	/\bcat\b[^|;&\n]*?(?<![0-9>])>{1,2}(?!>|\s*(?:&|\/dev\/))/,
];

export function bashFileWrite(command: string): boolean {
	const unquoted = command.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
	return BASH_FILE_WRITES.some((pattern) => pattern.test(unquoted));
}

const LAUNCH_PREFIX = /^(?:(?:exec|command|sudo|env|\w+=\S*)[ \t]+)*(?:[^\s;|&()]*\/)?/;

/** The duration operand of `timeout`, after its options (`-k 5`, `-s KILL`, `--foreground`). */
function timeoutDuration(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--") return args[index + 1];
		if (/^(?:-[ks]|--kill-after|--signal)$/.test(arg)) index += 1;
		else if (!arg.startsWith("-")) return arg;
	}
	return undefined;
}

/** `timeout 0` means no limit, and an unparseable duration makes `timeout` fail at once. */
function bounded(duration: string | undefined): boolean {
	const match = /^(\d*\.?\d+)[smhd]?$/.exec(duration ?? "");
	return match !== null && Number.parseFloat(match[1] ?? "0") > 0;
}

function shellSyntax(command: string): string {
	return command
		.replace(
			/(?<!<)<<-?[^\S\n]*(['"]?)([\w.-]+)\1([^\n]*)\n(?:[^\n]*\n)*?[^\S\n]*\2[^\S\n]*(?:\n|$)/g,
			"$3\n",
		)
		.replace(
			/\\\n|\\.|\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"|(?:^|(?<=\s))#[^\n]*/g,
			(match) => (match === "\\\n" || match.startsWith("#") ? "" : "''"),
		)
		.replace(/\$?\(\((?:[^()]|\([^()]*\))*\)\)/g, "0");
}

function bashSleeps(command: string): boolean {
	let loopDepth = 0;
	for (let segment of shellSyntax(command).split(/[;|&()\n]/)) {
		segment = segment.trim();
		if (/^do(?:\s|$)/.test(segment)) {
			loopDepth++;
			segment = segment.slice(2).trimStart();
		} else if (/^done(?:\s|$)/.test(segment)) {
			loopDepth--;
		}
		const sleep = /^(?:sleep|\/bin\/sleep|\/usr\/bin\/sleep)\s+([^<>]+)/.exec(
			segment
				.replace(/^(?:(?:if|elif|then|else|while|until|\{|!)\s+)+/, "")
				.replace(LAUNCH_PREFIX, ""),
		);
		if (!sleep?.[1]) continue;
		let seconds = 0;
		for (const arg of sleep[1].trim().split(/\s+/)) {
			const duration = /^(\d+(?:\.\d*)?|\.\d+)([mhd])?s?$/.exec(arg);
			if (duration) {
				const unit = duration[2];
				seconds +=
					Number(duration[1]) *
					(unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1);
			}
		}
		if (seconds >= (loopDepth > 0 ? 10 : 30)) return true;
	}
	return false;
}

/*
 * A job joined by `wait` or bounded by `timeout` ends with the call, so only `&`
 * without either, or an explicit detacher, leaves a process behind.
 */
export function bashBackground(command: string): boolean {
	const unquoted = shellSyntax(command);
	const joined = /(?:^|[;&|(){\n])[^\S\n]*(?:(?:do|then|else)[^\S\n]+)?wait\b/.test(unquoted);
	const unbounded = [...unquoted.matchAll(/(?<![&<>|])&(?![&>])/g)].some(({ index }) => {
		const segment = unquoted
			.slice(0, index)
			.split(/[;|(){\n]|(?<![<>])&(?!>)/)
			.at(-1);
		const [command, ...args] = (segment ?? "")
			.trim()
			.replace(/^(?:(?:do|then|else)\s+)?/, "")
			.replace(LAUNCH_PREFIX, "")
			.split(/\s+/);
		return command !== "timeout" || !bounded(timeoutDuration(args));
	});
	return (
		(unbounded && !joined) ||
		new RegExp(
			`(?:^|[;(&|\\n])[^\\S\\n]*${LAUNCH_PREFIX.source.slice(1)}(?:nohup|setsid(?![ \\t]+(?:-w|--wait)\\b)|disown)(?=$|[\\s;|&()<>])`,
		).test(unquoted)
	);
}

export default function houseRulesExtension(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event, ctx) => {
		const base = event?.systemPrompt ?? "";
		if (base.includes(HOUSE_RULES[0])) return;
		const cwd = ctx?.cwd ?? process.cwd();
		const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
		const context = base.includes("<project_context>") ? "" : contextFilesSection(cwd, agentDir);
		return { systemPrompt: `${base}\n\n${HOUSE_RULES.join("\n\n")}${context}` };
	});
	pi.on("tool_call", (event) => {
		const command = (event.input as { command?: unknown } | undefined)?.command;
		if (event.toolName !== "bash" || typeof command !== "string") return {};
		if (bashBackground(command))
			return {
				block: true,
				reason:
					"Blocked: this command backgrounds a process. Use start_service for servers and watchers, or start_job for one-shot commands.",
			};
		if (pi.getActiveTools?.().includes("watch") && bashSleeps(command))
			return {
				block: true,
				reason:
					"Blocked: this command sleeps to wait for something. Use watch with a check command that exits 0 when it is done, then end the turn; a follow-up turn starts when it finishes. A pause under 30 s is fine.",
			};
		if (!bashFileWrite(command)) return {};
		return {
			block: true,
			reason:
				"Blocked: this command writes a file from bash (sed -i, perl -i, tee, or cat >). Use the write tool to create a file and the edit tool to change one, then run the rest of the command again.",
		};
	});
}
