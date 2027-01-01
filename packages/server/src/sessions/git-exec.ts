import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { promisify } from "node:util";
import { GITHUB_SIGN_IN_NEEDED, gitHubAsksForSignIn, MicaError } from "@mica/protocol";

const execFileAsync = promisify(execFile);
export const GIT_MAX_BUFFER = 4 * 1024 * 1024;

export class GitCommandError extends Error {
	readonly stderr: string;
	readonly stdout: string;
	readonly exitCode: number;
	readonly code: string | number | undefined;

	constructor(
		message: string,
		stderr: string,
		stdout: string,
		exitCode: number,
		options?: { cause?: unknown; code?: string | number },
	) {
		super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "GitCommandError";
		this.stderr = stderr;
		this.stdout = stdout;
		this.exitCode = exitCode;
		this.code = options?.code;
	}
}

export function errorStringField(error: unknown, field: string): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value: unknown = Reflect.get(error, field);
	return typeof value === "string" ? value : undefined;
}

function errorCodeField(error: unknown): string | number | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const value: unknown = Reflect.get(error, "code");
	return typeof value === "string" || typeof value === "number" ? value : undefined;
}

export function gitMessage(error: GitCommandError, fallback: string): string {
	if (gitHubAsksForSignIn(error.stderr)) return GITHUB_SIGN_IN_NEEDED;
	const detail = error.stderr.trim() || error.message.trim();
	return detail.length > 0 ? detail : fallback;
}

export function withGitErrors<T>(fallback: string, run: () => Promise<T>): Promise<T> {
	return run().catch((error: unknown) => {
		if (error instanceof GitCommandError) {
			throw new MicaError("invalid_request", gitMessage(error, fallback), {
				cause: error,
			});
		}
		throw error;
	});
}

export function isNotRepository(error: GitCommandError): boolean {
	return /not a git repository|not a git repo/iu.test(`${error.stderr}\n${error.message}`);
}

export async function runGit(
	cwd: string,
	args: string[],
	input?: string,
	options?: {
		env?: NodeJS.ProcessEnv;
		maxBuffer?: number;
		timeout?: number;
		/**
		 * For a folder someone only looks into. Files of a checkout can form a bare repository
		 * there, whose config could name commands, so git must not take it for one.
		 */
		browsing?: boolean;
	},
): Promise<string> {
	try {
		// check-ignore consumes literal filenames, not pathspecs, and rejects pathspec magic.
		const flags = args[0] === "check-ignore" ? [] : ["--literal-pathspecs"];
		if (options?.browsing) flags.push("-c", "safe.bareRepository=explicit");
		const pending = execFileAsync("git", ["-C", cwd, ...flags, ...args], {
			encoding: "utf8",
			maxBuffer: options?.maxBuffer ?? GIT_MAX_BUFFER,
			env: options?.env,
			timeout: options?.timeout,
		});
		const stdin = pending.child.stdin;
		if (input === undefined || stdin === null) return (await pending).stdout;
		// Git can exit before reading stdin. Prefer its diagnostics to the resulting EPIPE.
		const written = finished(stdin, { readable: false, cleanup: true });
		stdin.end(input);
		const [command, write] = await Promise.allSettled([pending, written]);
		if (command.status === "rejected") throw command.reason;
		if (write.status === "rejected") throw write.reason;
		return command.value.stdout;
	} catch (error) {
		const message = error instanceof Error ? error.message : `git ${args.join(" ")} failed`;
		const stderr = errorStringField(error, "stderr") ?? "";
		const stdout = errorStringField(error, "stdout") ?? "";
		const code = errorCodeField(error);
		const exitCode = typeof code === "number" ? code : -1;
		throw new GitCommandError(message, stderr, stdout, exitCode, { cause: error, code });
	}
}

/** Git on this server, which is `runGit`, or on a paired PC. */
export type Git = (
	cwd: string,
	args: string[],
	input?: undefined,
	options?: { timeout?: number },
) => Promise<string>;

/**
 * Run git, treating exit code 1 as output rather than failure.
 *
 * `git diff` and `git diff --no-index` exit 1 to mean "there are differences", which
 * `runGit` reports as a failure and throws away the stdout that holds the diff.
 */
export function runGitTolerant(cwd: string, args: string[]): Promise<string> {
	return runGit(cwd, args).catch((error: unknown) => {
		if (
			error instanceof GitCommandError &&
			(error.exitCode === 1 || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
		) {
			return error.stdout;
		}
		throw error;
	});
}

/**
 * Serialize index-mutating commands per repository, because two concurrent `git add`
 * runs collide on `.git/index.lock` and one of them fails.
 */
const indexLocks = new Map<string, Promise<unknown>>();

export function withIndexLock<T>(repoRoot: string, run: () => Promise<T>): Promise<T> {
	const previous = indexLocks.get(repoRoot) ?? Promise.resolve();
	const current = previous.catch(() => undefined).then(run);
	indexLocks.set(repoRoot, current);
	const cleanup = () => {
		if (indexLocks.get(repoRoot) === current) indexLocks.delete(repoRoot);
	};
	void current.then(cleanup, cleanup);
	return current;
}

export async function requireDirectory(input: string): Promise<string> {
	if (!isAbsolute(input)) {
		throw new MicaError("invalid_request", "cwd must be an absolute path");
	}
	const cwd = resolve(input);
	let info: Stats;
	try {
		info = await stat(cwd);
	} catch (error) {
		throw new MicaError("session_not_found", `no such directory: ${cwd}`, { cause: error });
	}
	if (!info.isDirectory()) {
		throw new MicaError("invalid_request", `not a directory: ${cwd}`);
	}
	return cwd;
}

export async function repositoryRoot(cwd: string): Promise<string | null> {
	try {
		const output = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
		const root = output.replace(/\r?\n$/u, "");
		if (root.length === 0)
			throw new MicaError("invalid_request", "git returned an empty repository root");
		return resolve(root);
	} catch (error) {
		if (error instanceof GitCommandError && isNotRepository(error)) return null;
		if (error instanceof GitCommandError) {
			throw new MicaError(
				"invalid_request",
				gitMessage(error, "could not inspect the git repository"),
				{
					cause: error,
				},
			);
		}
		throw error;
	}
}

export async function optionalGit(
	cwd: string,
	args: string[],
	options?: { timeout?: number },
	git: Git = runGit,
): Promise<string | undefined> {
	try {
		return await git(cwd, args, undefined, options);
	} catch (error) {
		if (error instanceof GitCommandError) return undefined;
		throw error;
	}
}
