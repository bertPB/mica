/**
 * Worktrees in a folder on a paired PC, by the same rules as those on the server.
 *
 * Git runs on the PC, one PowerShell call for each command. Paths keep the forward slashes
 * git writes them with, which Windows takes as well.
 */
import { randomUUID } from "node:crypto";
import { MicaError, type PcOperation, type PcRunResult } from "@mica/protocol";
import { z } from "zod";
import { type Git, GitCommandError, isNotRepository, optionalGit } from "../sessions/git-exec.ts";
import {
	defaultBranchName,
	freeBranchName,
	freeWorktreeDir,
	HIDDEN_FROM_STATUS,
	newBranchWorktree,
	type ParsedWorktree,
	parseWorktrees,
	storedCommits,
} from "../sessions/workspace.ts";
import { format } from "./tools.ts";

export type PcRun = (operation: PcOperation) => Promise<PcRunResult>;

/** `matching` picks lines of the output there, because the PC cuts off what is long. */
export type PcGit = (
	cwd: string,
	args: string[],
	input?: undefined,
	options?: { timeout?: number; matching?: RegExp },
) => Promise<string>;

/** What a worktree had checked out when its removal began. */
export const removedWorktree = z.object({
	commit: z.string(),
	branch: z.string().optional(),
	finished: z.boolean().optional(),
});
export type RemovedWorktree = z.infer<typeof removedWorktree>;

const TIMEOUT_MS = 60_000;
/** A large repository on a slow disk. */
const CHECKOUT_TIMEOUT_MS = 10 * 60_000;
const NO_GIT = 127;
const STDOUT = "mica:stdout";

/** PowerShell also ends a quoted string at a typographic quote. */
const quoted = (text: string) => `'${text.replace(/['\u2018-\u201b]/gu, "$&$&")}'`;

/** `folder` is where the process starts. What git works on is the path each call names. */
export function pcGit(run: PcRun, folder: string): PcGit {
	return async (cwd, args, _input, options) => {
		const { matching } = options ?? {};
		const pick = matching ? ` | Where-Object { $_ -cmatch ${quoted(matching.source)} }` : "";
		const result = await run({
			op: "shell",
			cwd: folder,
			timeoutMs: options?.timeout ?? TIMEOUT_MS,
			command: [
				"$ErrorActionPreference = 'Stop'",
				`if (-not (Get-Command git -ErrorAction SilentlyContinue)) { exit ${NO_GIT} }`,
				// Nobody is there to answer, and a sign-in window would come out of nowhere.
				"$env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'Never'; $env:LC_ALL = 'C'",
				`$out = & git -C ${[cwd, ...args].map(quoted).join(" ")}${pick}`,
				"$code = $LASTEXITCODE",
				// Both streams come back as one, so what git printed itself follows a mark.
				`'${STDOUT}'`,
				"$out",
				"exit $code",
			].join("\n"),
		});
		if (result.status === "timeout")
			throw new GitCommandError(`git ${args[0]} took too long`, "", "", -1);
		// Not a git error: whoever asked would take one for an answer.
		if (result.status !== "ok" || result.op !== "shell") {
			const failed = format(result);
			throw new MicaError(
				"agent_unavailable",
				typeof failed === "string" ? failed : failed.output,
				{ retryable: true },
			);
		}
		const [stderr = "", stdout] = result.output.replaceAll("\r\n", "\n").split(`${STDOUT}\n`);
		if (result.exitCode !== 0 || stdout === undefined)
			throw new GitCommandError(
				stderr.trim() || `git ${args[0]} failed`,
				stderr,
				stdout ?? "",
				result.exitCode || -1,
			);
		return stdout;
	};
}

/** The names in a folder on the PC, none when it does not exist. */
export function pcFolderNames(run: PcRun): (path: string) => Promise<string[]> {
	return async (path) => {
		const result = await run({ op: "read", path: path.replaceAll("/", "\\") });
		return result.status === "ok" && result.op === "read"
			? result.content.split(/\r?\n/u).map((name) => name.replace(/\\$/u, ""))
			: [];
	};
}

const pathKey = (path: string) => path.replaceAll("\\", "/").toLowerCase();
const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

const worktreesOf = async (git: Git, folder: string) =>
	parseWorktrees((await git(folder, ["worktree", "list", "--porcelain"])).replaceAll("\n", "\0"));

/** A new worktree for the repository that holds `folder`, or undefined without a repository. */
export async function createPcWorktree(
	git: Git,
	namesIn: (path: string) => Promise<string[]>,
	folder: string,
	baseBranch: string | undefined,
	name: string,
): Promise<string | undefined> {
	const worktrees = await worktreesOf(git, folder).catch((error: unknown) => {
		if (error instanceof GitCommandError && (error.exitCode === NO_GIT || isNotRepository(error)))
			return [];
		throw error;
	});
	const repoRoot = worktrees[0]?.path;
	if (!repoRoot) return undefined;
	const root = `${repoRoot}/.worktrees`;
	const names = await namesIn(root);
	const branch = await freeBranchName(repoRoot, name, git);
	const target = `${root}/${await freeWorktreeDir(
		branch,
		async (dir) =>
			names.some((taken) => samePath(taken, dir)) ||
			// Registered but not on the disk, which git refuses as well.
			worktrees.some(({ path }) => samePath(path, `${root}/${dir}`)),
	)}`;
	const defaultBranch = await defaultBranchName(repoRoot, git);
	const { args } = await newBranchWorktree(
		repoRoot,
		branch,
		target,
		baseBranch,
		defaultBranch,
		git,
	);
	await git(repoRoot, args, undefined, { timeout: CHECKOUT_TIMEOUT_MS });
	return target;
}

const linkedAt = (worktrees: ParsedWorktree[], path: string) =>
	worktrees.find((entry) => !entry.isPrimary && samePath(entry.path, path));

/**
 * A worktree is deleted under this name, next to where it stood. Deleting can stop halfway and
 * leaves no trace of that, while what git lists under its own path is whole.
 */
const leavingName = (path: string) => `${path}.removed-`;
const newLeavingName = (path: string) => `${leavingName(path)}${randomUUID().slice(0, 8)}`;

const leaving = (worktrees: ParsedWorktree[], path: string) =>
	worktrees
		.map((entry) => entry.path)
		.filter((entry) => pathKey(entry).startsWith(pathKey(leavingName(path))));

/** An earlier deletion can have taken a worktree's `.git`, without which git refuses to touch it. */
const repair = (git: Git, folder: string) =>
	optionalGit(folder, ["worktree", "repair"], undefined, git);

/** Delete worktrees that are leaving. Whether git let go of all, though an open file can stay behind. */
async function discard(git: Git, folder: string, paths: string[]): Promise<boolean> {
	// Installed packages nest deeper than git for Windows looks by default.
	const remove = "-c core.longpaths=true worktree remove --force --force --".split(" ");
	const options = { timeout: CHECKOUT_TIMEOUT_MS };
	let gone = true;
	for (const path of paths)
		if ((await optionalGit(folder, [...remove, path], options, git)) === undefined) gone = false;
	return gone;
}

/** Whether git keeps every file of a worktree, or could make it again. */
async function isClean(git: PcGit, path: string): Promise<boolean> {
	const hidden = { matching: HIDDEN_FROM_STATUS };
	if (await git(path, ["ls-files", "-v"], undefined, hidden)) return false;
	const status = ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"];
	const files = (await git(path, status)).split("\n").filter(Boolean);
	// A folder git ignores holds what a build or an install makes again. One ignored file may not.
	return files.every((line) => /^!! .*\/"?$/u.test(line));
}

/** Whether nothing in a worktree would be missed. */
async function isDisposable(
	git: PcGit,
	repoRoot: string,
	worktrees: ParsedWorktree[],
	target: ParsedWorktree,
): Promise<boolean> {
	const inside = pathKey(`${target.path}/`);
	if (target.locked || worktrees.some(({ path }) => pathKey(path).startsWith(inside))) return false;
	return (await storedCommits(repoRoot, target, git)).stored && isClean(git, target.path);
}

/**
 * Remove a worktree when nothing in it would be missed. The PC can go away at any point, so
 * `claim` keeps what `restorePcWorktree` needs before anything changes, or refuses the removal.
 * `begun` is what it kept when an earlier removal did not finish.
 */
export async function removePcWorktree(
	git: PcGit,
	folder: string,
	path: string,
	begun: RemovedWorktree | undefined,
	claim: (removed: RemovedWorktree) => Promise<boolean>,
): Promise<RemovedWorktree | undefined> {
	const worktrees = await worktreesOf(git, folder);
	const repoRoot = worktrees[0]?.path;
	if (!repoRoot) return undefined;
	let removed = begun;
	const left = leaving(worktrees, path);
	if (left.length > 0) await repair(git, repoRoot);
	const target = linkedAt(worktrees, path);
	if (target) {
		if (!(await isDisposable(git, repoRoot, worktrees, target))) return undefined;
		const commit = (await git(target.path, ["rev-parse", "HEAD"])).trim();
		removed = { commit, branch: target.branch };
		if (!(await claim(removed))) return undefined;
		const moved = newLeavingName(target.path);
		// Windows refuses this while a file in it is open, and then the worktree stays.
		await git(repoRoot, ["worktree", "move", "--", target.path, moved]);
		// Until now someone could still write in it.
		if (!(await isClean(git, moved))) {
			await git(repoRoot, ["worktree", "move", "--", moved, target.path]);
			return undefined;
		}
		left.push(moved);
	}
	return removed && { ...removed, finished: await discard(git, repoRoot, left) };
}

/** Put a worktree back where it was, however far its removal or an earlier try got. */
export async function restorePcWorktree(
	git: Git,
	folder: string,
	path: string,
	{ commit, branch }: RemovedWorktree,
): Promise<void> {
	const worktrees = await worktreesOf(git, folder);
	const standing = linkedAt(worktrees, path);
	if (standing && !standing.unfinished) return;
	const left = leaving(worktrees, path);
	if (standing || left.length > 0) await repair(git, folder);
	if (standing) {
		const moved = newLeavingName(standing.path);
		// Forced twice and not unlocked, because the lock is all that marks it as unfinished.
		const move = ["worktree", "move", "--force", "--force", "--", standing.path, moved];
		// Git moves nothing whose folder is missing, but it does forget it.
		left.push(
			(await optionalGit(folder, move, undefined, git)) === undefined ? standing.path : moved,
		);
	}
	// They can hold its branch, which may also be deleted since or checked out somewhere else.
	await discard(git, folder, left);
	const options = { timeout: CHECKOUT_TIMEOUT_MS };
	const add = branch && ["worktree", "add", "--", path, branch];
	if (add && (await optionalGit(folder, add, options, git)) !== undefined) return;
	await git(folder, ["worktree", "add", "--detach", "--", path, commit], undefined, options);
}
