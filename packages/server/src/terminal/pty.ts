import { accessSync, constants, readdirSync, readFileSync } from "node:fs";

/*
 * A shell on a pseudo-terminal, on Bun's own.
 *
 * This used to come from omp's native module. Bun 1.3 spawns a child attached
 * to a pty itself, which covers everything here: streamed output, resize, a
 * pid, and an exit code. No dependency, and one less native module to build.
 *
 * The two things Bun does not do for us are choosing a shell and killing a
 * process group, and both are short and explicit below.
 */

export type TerminalProcess = {
	readonly pid: number | undefined;
	readonly shell: string;
	write: (data: string) => void;
	resize: (cols: number, rows: number) => void;
	/** TERM then KILL to the group, no grace. For shutdown and for a refusal to die. */
	kill: () => void;
	/** Graceful group stop, so the shell can run its EXIT trap. Used for a normal close. */
	stop: () => Promise<void>;
	/** Resolves when the shell exits. Never rejects; a failure becomes an exit. */
	readonly exited: Promise<{ exitCode?: number; cancelled: boolean }>;
};

export type TerminalSpawnOptions = {
	cwd: string;
	cols: number;
	rows: number;
	/** Run this command in the PTY from the first spawn, instead of opening a shell. */
	command?: string;
	onChunk: (chunk: string) => void;
};

export type TerminalProcessFactory = (options: TerminalSpawnOptions) => Promise<TerminalProcess>;

/** How long a shell gets to run its EXIT trap before the group is killed outright. */
const GRACEFUL_MS = 3_000;

/*
 * `SHELL` is not always set. It is absent inside this project's own container,
 * where a shell is nonetheless present, so the environment alone would strand a
 * terminal that would otherwise work.
 */
const SHELL_CANDIDATES = ["/bin/bash", "/usr/bin/bash", "/bin/zsh", "/bin/sh"] as const;

function isExecutable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** The user's shell, or the first one on this machine that can actually run. */
export function resolveShell(env: Record<string, string | undefined> = process.env): string {
	const preferred = env.SHELL;
	if (preferred && preferred.length > 0 && isExecutable(preferred)) return preferred;
	return SHELL_CANDIDATES.find(isExecutable) ?? "/bin/sh";
}

function inheritedEnvironment(): Record<string, string> {
	const env = Object.fromEntries(
		Object.entries(process.env).filter(
			(entry): entry is [string, string] => entry[1] !== undefined,
		),
	);
	env.TERM = "xterm-256color";
	env.COLORTERM = "truecolor";
	delete env.BASH_ENV;
	delete env.ENV;
	delete env.BASH_XTRACEFD;
	return env;
}

/**
 * Signal the shell and everything it started.
 *
 * Not the process group, which is the obvious choice and the wrong one. A shell
 * on a pty turns on job control, so each background job it starts gets a
 * process group of its own. Measured: a shell at pid 242631 had pgid 242631,
 * while its `sleep &` had pgid 242633. A group signal reaches the shell and
 * misses every job the user left running.
 *
 * What they do share is the session. The shell is its leader, the session is
 * created fresh for this terminal, and nothing outside the terminal is in it.
 * So the session is exactly "everything this terminal started".
 *
 * Read from `/proc`, so Linux. Elsewhere this falls back to the process group,
 * which still stops the shell and any child that did not get its own group.
 */
function signalSession(pid: number | undefined, signal: NodeJS.Signals): void {
	if (pid === undefined) return;
	for (const target of sessionMembers(pid)) {
		try {
			process.kill(target, signal);
		} catch {
			// Already gone, which is the outcome being asked for.
		}
	}
}

/**
 * Every process in this one's session, the leader last.
 *
 * Signalling the leader last means the shell is still around while its jobs are
 * being stopped, so it reports them rather than leaving orphans behind a shell
 * that has already gone.
 */
function sessionMembers(leaderPid: number): number[] {
	const sid = sessionIdOf(leaderPid);
	if (sid === undefined) return [-leaderPid];

	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return [-leaderPid];
	}

	const members: number[] = [];
	for (const entry of entries) {
		const candidate = Number(entry);
		if (!Number.isInteger(candidate) || candidate <= 0 || candidate === leaderPid) continue;
		if (sessionIdOf(candidate) === sid) members.push(candidate);
	}
	members.push(leaderPid);
	return members;
}

/** The session id `/proc` reports for a process, or undefined if it has gone. */
function sessionIdOf(pid: number): number | undefined {
	let raw: string;
	try {
		raw = readFileSync(`/proc/${pid}/stat`, "utf8");
	} catch {
		return undefined;
	}
	/*
	 * The command name sits in parentheses and may contain spaces and
	 * parentheses of its own, so the fields are read after the last one.
	 */
	const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
	const sid = Number(fields[3]);
	return Number.isInteger(sid) && sid > 0 ? sid : undefined;
}

export const spawnTerminalProcess: TerminalProcessFactory = async (options) => {
	const shell = resolveShell();
	const decoder = new TextDecoder();
	let cancelled = false;

	let child: Bun.Subprocess | undefined;
	try {
		child = Bun.spawn(options.command === undefined ? [shell] : [shell, "-lc", options.command], {
			cwd: options.cwd,
			env: inheritedEnvironment(),
			terminal: {
				cols: options.cols,
				rows: options.rows,
				data: (_terminal, bytes) => options.onChunk(decoder.decode(bytes)),
			},
		});
	} catch (error) {
		/*
		 * A terminal that cannot start is reported as one that exited, because
		 * every caller already handles an exit and none of them can do anything
		 * with a throw from here.
		 */
		options.onChunk(
			`\r\n[terminal could not start: ${error instanceof Error ? error.message : String(error)}]\r\n`,
		);
		return {
			pid: undefined,
			shell,
			write: () => undefined,
			resize: () => undefined,
			kill: () => undefined,
			stop: async () => undefined,
			exited: Promise.resolve({ cancelled: true }),
		};
	}

	const started = child;
	const pid = started.pid;
	const exited = started.exited.then(
		(exitCode) => ({ exitCode, cancelled }),
		() => ({ cancelled: true }),
	);

	return {
		pid,
		shell,
		write: (data) => {
			started.terminal?.write(data);
		},
		resize: (cols, rows) => {
			started.terminal?.resize(cols, rows);
		},
		kill: () => {
			cancelled = true;
			signalSession(pid, "SIGTERM");
			signalSession(pid, "SIGKILL");
		},
		stop: async () => {
			cancelled = true;
			signalSession(pid, "SIGTERM");
			const settled = await Promise.race([
				exited.then(() => true),
				Bun.sleep(GRACEFUL_MS).then(() => false),
			]);
			if (!settled) signalSession(pid, "SIGKILL");
		},
		exited,
	};
};
