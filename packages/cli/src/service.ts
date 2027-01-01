/* What `mica` does differently when systemd runs it, as the service of the `.deb` does. */
import { dirname } from "node:path";
import { StateInUse } from "@mica/server";

/** systemd does not try again after this exit code, because only a person can change it. */
export const NEEDS_A_PERSON = 78;

const SHELL_LIMIT_MS = 10_000;
/** About the shell that was asked, and not about its user. */
const OF_THE_SHELL = new Set(["_", "OLDPWD", "PWD", "SHLVL", "TERM"]);

export type Notify = (...state: string[]) => Promise<void>;

/**
 * How to report to systemd, or nothing when it did not start this. The first time, this replaces
 * the process by one that starts with the environment of the user's shell. Changing `process.env`
 * is not enough, because `Bun.spawn` passes on what the process started with.
 *
 * The address of systemd goes on under another name. Otherwise a program that an agent starts could
 * report in mica's name.
 */
export async function systemdNotifier(): Promise<Notify | undefined> {
	// What an agent starts inherits the variables, but has another process id.
	if (process.env.SYSTEMD_EXEC_PID !== String(process.pid)) return undefined;
	const { NOTIFY_SOCKET, MICA_NOTIFY_SOCKET, ...env } = process.env;
	if (NOTIFY_SOCKET)
		process.execve?.(
			process.execPath,
			[process.execPath, ...process.execArgv, ...process.argv.slice(1)],
			{ ...(await shellEnvironment(env)), MICA_NOTIFY_SOCKET: NOTIFY_SOCKET },
		);
	if (!MICA_NOTIFY_SOCKET) return undefined;
	return async (...state) => {
		await Bun.spawn(["systemd-notify", ...state], {
			env: { ...env, NOTIFY_SOCKET: MICA_NOTIFY_SOCKET },
			stdout: "ignore",
			stderr: "inherit",
		}).exited;
	};
}

/**
 * A service does not get what the user sets in the files of his shell, such as the PATH to his
 * tools. So his shell is asked, started as in a terminal: many of those files stop early otherwise.
 * One that does not answer, for example because it starts another program, changes nothing.
 */
export async function shellEnvironment(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
	const mark = crypto.randomUUID();
	const asked = Bun.spawn(
		[env.SHELL || "/bin/bash", "-ilc", `printf %s ${mark}; env -0; printf %s ${mark}`],
		{ env, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
	);
	const answer = async () => {
		let text = "";
		const output = asked.stdout.pipeThrough(new TextDecoderStream()).getReader();
		// Not until its end: something that the shell leaves in the background holds it open.
		for (;;) {
			const { value, done } = await output.read();
			if (done) return undefined;
			text += value;
			const [, between, after] = text.split(mark);
			if (after !== undefined) return between;
		}
	};
	const entries = await Promise.race([answer(), Bun.sleep(SHELL_LIMIT_MS)]);
	asked.kill("SIGKILL");
	const adopted = { ...env };
	for (const entry of entries?.split("\0") ?? []) {
		const at = entry.indexOf("=");
		const name = entry.slice(0, at);
		if (at > 0 && !OF_THE_SHELL.has(name)) adopted[name] = entry.slice(at + 1);
	}
	// Last, so that the user's own programs come first.
	adopted.PATH = `${adopted.PATH}:${dirname(process.execPath)}`;
	return adopted;
}

/**
 * Each account on a computer has its own mica, always at the same address. If two took turns with
 * one, the browser of the first would show its credential to the mica of the second.
 * The first account of a person has uid 1000. 30142 is left out because `mica-ui` uses it, and
 * from 32768 on Linux gives out ports by itself.
 */
export function portForAccount(uid: number): number {
	return uid === 1000 ? 30_141 : 30_143 + (uid % 2_600);
}

async function isMica(address: string): Promise<boolean> {
	try {
		const response = await fetch(`${address}/api/health`, { signal: AbortSignal.timeout(2_000) });
		const health = (await response.json()) as { protocolVersion?: unknown };
		return typeof health.protocolVersion === "number";
	} catch {
		return false;
	}
}

/** What the user can do about it, in one line, or nothing when the failure says nothing to him. */
export async function startProblem(error: unknown, port: number): Promise<string | undefined> {
	if (error instanceof StateInUse)
		return `Another mica is working with the data in ${error.directory}. Stop that one first.`;
	if ((error as { code?: string }).code === "EADDRINUSE") {
		const address = `http://127.0.0.1:${port}`;
		return (await isMica(address))
			? `Another mica already runs at ${address}, in Docker, from source or in another account. Stop that one first. If it is in Docker, it has its own conversations and settings, which this one does not show.`
			: `Port ${port} is used by another program. To give mica another port, put the line MICA_OPTIONS=--port 30200 in ~/.config/mica/service.env.`;
	}
	if (/auth database schema version/.test(String(error)))
		return "The data in ~/.mica is from a newer version of mica. Install the newest version again.";
	return undefined;
}
