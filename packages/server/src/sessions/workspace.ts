/**
 * Git workspace discovery and worktree creation for the new-session picker.
 *
 * This module deliberately shells out to git instead of inferring branch state from
 * session paths. Git is authoritative for local branches, linked worktrees, and dirty
 * files; mica contributes only the persisted session counts.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
	type BranchDeletionOutcome,
	type CheckoutListing,
	type CheckoutWorktree,
	GITHUB_SIGN_IN_NEEDED,
	gitHubAsksForSignIn,
	type MainCheckoutMoveResult,
	MicaError,
	type WorkspaceBranch,
	type WorkspaceListing,
	type WorkspaceWorktree,
	type WorktreeCreationResult,
	type WorktreeDeletionOutcome,
} from "@mica/protocol";
import {
	errorStringField,
	GIT_MAX_BUFFER,
	type Git,
	GitCommandError,
	gitMessage,
	optionalGit,
	repositoryRoot,
	requireDirectory,
	runGit,
	withIndexLock,
} from "./git-exec.ts";

export type ParsedWorktree = {
	path: string;
	branch?: string;
	isPrimary: boolean;
	locked?: true;
	/** Git was stopped while it made this one, so files can be missing. */
	unfinished?: true;
};

export function parseWorktrees(output: string): ParsedWorktree[] {
	const entries: ParsedWorktree[] = [];
	let current: Partial<Omit<ParsedWorktree, "isPrimary">> = {};
	const flush = () => {
		if (!current.path) {
			current = {};
			return;
		}
		entries.push({
			path: current.path,
			...(current.branch ? { branch: current.branch } : {}),
			...(current.locked ? { locked: true } : {}),
			...(current.unfinished ? { unfinished: true } : {}),
			// Git lists the main worktree first in porcelain output.
			isPrimary: entries.length === 0,
		});
		current = {};
	};

	for (const line of output.split("\0")) {
		if (line === "") {
			flush();
			continue;
		}
		if (line.startsWith("worktree ")) {
			if (current.path) flush();
			current.path = line.slice("worktree ".length);
			continue;
		}
		if (line.startsWith("branch refs/heads/")) {
			current.branch = line.slice("branch refs/heads/".length).trim();
		}
		if (line === "locked" || line.startsWith("locked ")) current.locked = true;
		if (line === "locked initializing") current.unfinished = true;
	}
	flush();
	return entries;
}

type BranchMetadata = {
	name: string;
	lastCommitAt: number;
	upstream?: string;
	upstreamRemote?: string;
	upstreamRemoteRef?: string;
	/** The branch names an upstream the remote no longer has, what a merged pull request leaves. */
	upstreamGone?: true;
};

function parseBranchMetadata(output: string): BranchMetadata[] {
	return output
		.split(/\r?\n/u)
		.filter((line) => line.length > 0)
		.map((line) => {
			const [
				name = "",
				upstream = "",
				upstreamRemote = "",
				upstreamRemoteRef = "",
				committedAt = "0",
				track = "",
			] = line.split("\0");
			return {
				name,
				lastCommitAt: Number(committedAt) * 1000,
				...(upstream ? { upstream } : {}),
				...(upstreamRemote ? { upstreamRemote } : {}),
				...(upstreamRemoteRef ? { upstreamRemoteRef } : {}),
				...(track === "gone" ? { upstreamGone: true as const } : {}),
			};
		})
		.filter((branch) => branch.name.length > 0);
}

async function inspectRepository(cwd: string): Promise<{
	repoRoot: string;
	checkoutRoot: string;
	worktrees: ParsedWorktree[];
} | null> {
	const checkoutRoot = await repositoryRoot(cwd);
	if (!checkoutRoot) return null;
	const output = await runGit(checkoutRoot, ["worktree", "list", "--porcelain", "-z"]);
	const worktrees = parseWorktrees(output);
	return { repoRoot: worktrees[0]?.path ?? checkoutRoot, checkoutRoot, worktrees };
}

export type ActiveWorkspace = {
	cwd: string;
	repoRoot: string;
	repositoryId: string;
	owned?: boolean;
};

export async function repositoryId(cwd: string): Promise<string> {
	const commonDir = (
		await runGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
	).replace(/\r?\n$/u, "");
	const { dev, ino } = await stat(commonDir, { bigint: true });
	return `${dev}:${ino}`;
}

/**
 * Whether a repository is the one of an identity from earlier. The number of a device can be another
 * one after the computer starts again, so only the inode counts.
 */
export function isSameRepository(current: string, earlier: string): boolean {
	const inode = (identity: string) => identity.replace(/^\d+:(?=\d+$)/u, "");
	return inode(current) === inode(earlier);
}

export async function inspectActiveWorkspace(
	cwd: string,
): Promise<(ActiveWorkspace & { checkoutRoot: string }) | undefined> {
	const repository = await inspectRepository(await requireDirectory(cwd));
	if (!repository) return undefined;
	return {
		cwd,
		checkoutRoot: repository.checkoutRoot,
		repoRoot: await realpath(repository.repoRoot),
		repositoryId: await repositoryId(repository.checkoutRoot),
	};
}

async function originDefaultBranch(repoRoot: string, git?: Git): Promise<string | undefined> {
	const args = ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"];
	const ref = (await optionalGit(repoRoot, args, undefined, git))?.trim();
	const prefix = "refs/remotes/origin/";
	return ref?.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

export async function defaultBranchName(repoRoot: string, git?: Git): Promise<string | undefined> {
	const origin = await originDefaultBranch(repoRoot, git);
	if (origin && (await commitExists(repoRoot, `refs/remotes/origin/${origin}`, git))) return origin;
	for (const name of ["master", "main"]) {
		if (await commitExists(repoRoot, `refs/heads/${name}`, git)) return name;
	}
	const head = await optionalGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], undefined, git);
	const ref = head?.trim();
	const prefix = "refs/heads/";
	if (!ref?.startsWith(prefix)) return undefined;
	return (await commitExists(repoRoot, ref, git)) ? ref.slice(prefix.length) : undefined;
}

async function baseFor(repoRoot: string, branch: string, git?: Git) {
	const remote = `refs/remotes/origin/${branch}`;
	return (await commitExists(repoRoot, remote, git))
		? { ref: remote, label: `origin/${branch}` }
		: { ref: `refs/heads/${branch}`, label: branch };
}

async function defaultBase(repoRoot: string, branch: string, git?: Git) {
	const fetch = ["fetch", "--quiet", "origin", branch];
	const fetched =
		Boolean(await optionalGit(repoRoot, ["remote", "get-url", "origin"], undefined, git)) &&
		(await optionalGit(repoRoot, fetch, { timeout: 10_000 }, git)) !== undefined;
	return { ...(await baseFor(repoRoot, branch, git)), fetched };
}

async function githubOrigin(repoRoot: string): Promise<string | undefined> {
	const url = (await optionalGit(repoRoot, ["remote", "get-url", "origin"]))?.trim();
	return url
		?.match(
			/^(?:https:\/\/github\.com\/|ssh:\/\/(?:git@)?github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+)\/?$/iu,
		)?.[1]
		?.replace(/\.git$/iu, "");
}

export async function validateWorktreeTarget(
	cwd: string,
	target: string,
): Promise<ActiveWorkspace> {
	const canonicalTarget = await realpath(await requireDirectory(target));
	const source = await inspectRepository(await requireDirectory(cwd));
	const worktree = source?.worktrees.find((entry) => entry.path === canonicalTarget);
	if (!source || !worktree || (await repositoryRoot(canonicalTarget)) !== canonicalTarget) {
		throw new MicaError(
			"invalid_request",
			"target must be a registered worktree of the same repository",
		);
	}
	const identity = await repositoryId(source.checkoutRoot);
	if ((await repositoryId(canonicalTarget)) !== identity) {
		throw new MicaError("invalid_request", "target belongs to a different repository");
	}
	return {
		cwd: canonicalTarget,
		repoRoot: await realpath(source.repoRoot),
		repositoryId: identity,
	};
}

async function branchMetadata(repoRoot: string): Promise<BranchMetadata[]> {
	const output = await runGit(repoRoot, [
		"for-each-ref",
		"--format=%(refname:short)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(committerdate:unix)%00%(upstream:track,nobracket)",
		"refs/heads",
	]);
	return parseBranchMetadata(output);
}

async function dirtyCount(path: string): Promise<number> {
	try {
		const output = await runGit(path, ["status", "--porcelain", "--untracked-files=normal"]);
		return output.split(/\r?\n/u).filter((line) => line.length > 0).length;
	} catch (error) {
		if (error instanceof GitCommandError) {
			throw new MicaError(
				"invalid_request",
				gitMessage(error, `could not inspect worktree ${path}`),
				{
					cause: error,
				},
			);
		}
		throw error;
	}
}

async function aheadBehind(path: string): Promise<{ ahead: number; behind: number }> {
	try {
		const output = await runGit(path, [
			"rev-list",
			"--count",
			"--left-right",
			"@{upstream}...HEAD",
		]);
		const counts = output.trim().split(/\s+/u);
		if (counts.length !== 2 || !counts.every((count) => /^\d+$/u.test(count))) {
			return { ahead: 0, behind: 0 };
		}
		const behind = Number(counts[0]);
		const ahead = Number(counts[1]);
		if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind) || ahead < 0 || behind < 0) {
			return { ahead: 0, behind: 0 };
		}
		return { ahead, behind };
	} catch (error) {
		if (error instanceof GitCommandError) return { ahead: 0, behind: 0 };
		throw error;
	}
}
/**
 * Whether git can resolve `ref` to a commit in this clone.
 *
 * Any git failure means the name is unusable here, whether git reported a missing ref
 * or a malformed one.
 */
async function commitExists(repoRoot: string, ref: string, git: Git = runGit): Promise<boolean> {
	try {
		await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
		return true;
	} catch (error) {
		if (error instanceof GitCommandError) return false;
		throw error;
	}
}

/** Prefer the last fetched default tip to the local default, which may lag. */
async function mergeTarget(repoRoot: string, git?: Git): Promise<string | undefined> {
	const branch = await defaultBranchName(repoRoot, git);
	return branch ? (await baseFor(repoRoot, branch, git)).ref : undefined;
}

/**
 * Whether deleting `branch` loses no work.
 *
 * A gone upstream counts as merged: squash and rebase merges leave no ancestry for git
 * to find, and the remote branch being deleted is the one sign the pull request landed.
 * Otherwise every commit must already be in the default branch, or in `upstream` when
 * the caller keeps the remote copy.
 *
 * Exit code 1 is git's own answer that the branch is not an ancestor. Any other git
 * failure means the check did not run, so it is raised rather than reported as a
 * merge state: a caller that reads a failed check as "not merged" would then offer to
 * force-delete a branch nothing has confirmed is safe to lose.
 */
async function branchIsFullyMerged(
	repoRoot: string,
	branch: string,
	upstream: string | undefined,
	upstreamGone: boolean,
	git: Git = runGit,
): Promise<boolean> {
	if (upstreamGone) return true;
	const targets = [await mergeTarget(repoRoot, git), ...(upstream ? [upstream] : [])];
	for (const target of targets) {
		if (!target) continue;
		try {
			await git(repoRoot, ["merge-base", "--is-ancestor", branch, target]);
			return true;
		} catch (error) {
			if (error instanceof GitCommandError && error.exitCode === 1) continue;
			if (error instanceof GitCommandError) {
				throw new MicaError(
					"invalid_request",
					gitMessage(error, `could not check whether ${branch} is fully merged`),
					{ cause: error },
				);
			}
			throw error;
		}
	}
	return false;
}
async function existingWorktrees(rawWorktrees: ParsedWorktree[]): Promise<ParsedWorktree[]> {
	const checked = await Promise.all(
		rawWorktrees.map(async (worktree) => {
			try {
				const info = await stat(worktree.path);
				return info.isDirectory() ? worktree : undefined;
			} catch (error) {
				if (errorStringField(error, "code") === "ENOENT") return undefined;
				throw error;
			}
		}),
	);
	return checked.filter((worktree): worktree is ParsedWorktree => worktree !== undefined);
}

/**
 * Count the sessions that belong to one checkout.
 *
 * `excluding` names the checkouts that sit inside `cwd`. A linked worktree usually
 * lives under the main checkout, so without this list the main checkout would also
 * count every session that belongs to a linked one, and a project total built by
 * adding the counts up would report each of those sessions twice.
 */
export type WorkspaceSessionCounter = (
	cwd: string,
	excluding: readonly string[],
) => Promise<number>;

/** True when `candidate` is `root` itself or sits under it. */
export function pathIsInside(root: string, candidate: string): boolean {
	const path = relative(resolve(root), resolve(candidate));
	return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/** Inspect the repository containing an absolute directory, or return `no_repo`. */
export async function listCheckouts(input: string): Promise<CheckoutListing> {
	const cwd = await requireDirectory(input);
	const repository = await inspectRepository(cwd);
	if (!repository) return { status: "no_repo", cwd };
	const { repoRoot } = repository;
	const [identity, currentBranchOutput, defaultBranch, originRepository, branchOutput, existing] =
		await Promise.all([
			repositoryId(repository.checkoutRoot),
			optionalGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
			defaultBranchName(repoRoot),
			githubOrigin(repoRoot),
			runGit(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]),
			existingWorktrees(repository.worktrees),
		]);
	const currentBranch = currentBranchOutput?.trim() || undefined;
	const base = defaultBranch ? await baseFor(repoRoot, defaultBranch) : undefined;

	/*
	 * The one checkout that holds `cwd`.
	 *
	 * A linked checkout normally lives inside the main one, at `<repo>/.worktrees/<name>`,
	 * so several paths can contain `cwd` at once. The deepest of them is the answer. When
	 * two checkouts both say they are current, a reader that takes the first match names
	 * the wrong branch.
	 */
	const currentWorktreePath = existing
		.map((worktree) => worktree.path)
		.filter((path) => pathIsInside(path, cwd))
		.reduce<string | undefined>(
			(deepest, path) => (deepest === undefined || path.length > deepest.length ? path : deepest),
			undefined,
		);
	const worktrees = existing.map((worktree) => ({
		name: worktree.branch ?? basename(worktree.path),
		path: worktree.path,
		...(worktree.branch ? { branch: worktree.branch } : {}),
		isPrimary: worktree.isPrimary,
		isCurrent: worktree.path === currentWorktreePath,
	}));
	const pathByBranch = new Map(
		worktrees.flatMap(({ branch, path }) => (branch ? [[branch, path]] : [])),
	);
	const branches = branchOutput
		.split(/\r?\n/u)
		.filter(Boolean)
		.map((name) => {
			const worktreePath = pathByBranch.get(name);
			return {
				name,
				isDefault: name === defaultBranch,
				isCurrent: name === currentBranch,
				...(worktreePath ? { worktreePath } : {}),
			};
		});
	branches.sort((a, b) => a.name.localeCompare(b.name));
	worktrees.sort(
		(a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name),
	);

	return {
		status: "repo",
		cwd,
		repoRoot,
		repositoryId: identity,
		...(defaultBranch ? { defaultBranch } : {}),
		...(base ? { defaultBase: base.label } : {}),
		...(originRepository ? { originRepository } : {}),
		...(currentBranch ? { currentBranch } : {}),
		branches,
		worktrees,
	};
}

/** Each read walks a whole checkout, so many at once starve every other user of the disk. */
const STATUS_CONCURRENCY = 8;

/** `listCheckouts` plus the state of every branch and checkout, which git reads from each. */
export async function listWorkspace(
	input: string,
	countSessions: WorkspaceSessionCounter,
): Promise<WorkspaceListing> {
	const listing = await listCheckouts(input);
	if (listing.status === "no_repo") return listing;
	const { repoRoot, defaultBranch } = listing;
	const base = defaultBranch ? await baseFor(repoRoot, defaultBranch) : undefined;
	const [branchDetails, mergedOutput] = await Promise.all([
		branchMetadata(repoRoot),
		base
			? runGit(repoRoot, [
					"for-each-ref",
					`--merged=${base.ref}`,
					"--format=%(refname:short)",
					"refs/heads",
				])
			: "",
	]);
	const branchByName = new Map(branchDetails.map((branch) => [branch.name, branch]));
	const merged = new Set(mergedOutput.split(/\r?\n/u).filter(Boolean));

	const readWorktree = async (worktree: CheckoutWorktree): Promise<WorkspaceWorktree> => {
		const upstream = worktree.branch ? branchByName.get(worktree.branch)?.upstream : undefined;
		const changes = await dirtyCount(worktree.path);
		const nested = listing.worktrees
			.map(({ path }) => path)
			.filter((other) => other !== worktree.path && pathIsInside(worktree.path, other));
		return {
			...worktree,
			...(upstream ? { upstream } : {}),
			dirty: changes > 0,
			dirtyCount: changes,
			...(upstream ? await aheadBehind(worktree.path) : { ahead: 0, behind: 0 }),
			sessionCount: await countSessions(worktree.path, nested),
		};
	};
	const worktrees: WorkspaceWorktree[] = [];
	// A generator closes for every reader when one of them throws, so a failure ends the scan.
	const queue = (function* () {
		yield* listing.worktrees.entries();
	})();
	await Promise.all(
		Array.from({ length: STATUS_CONCURRENCY }, async () => {
			for (const [index, worktree] of queue) worktrees[index] = await readWorktree(worktree);
		}),
	);

	const worktreeByPath = new Map(worktrees.map((worktree) => [worktree.path, worktree]));
	const branches: WorkspaceBranch[] = listing.branches.map((branch) => {
		const details = branchByName.get(branch.name);
		const worktree = branch.worktreePath ? worktreeByPath.get(branch.worktreePath) : undefined;
		return {
			...branch,
			dirty: worktree?.dirty ?? false,
			dirtyCount: worktree?.dirtyCount ?? 0,
			sessionCount: worktree?.sessionCount ?? 0,
			lastCommitAt: details?.lastCommitAt ?? 0,
			merged:
				defaultBranch !== undefined &&
				!branch.isDefault &&
				(merged.has(branch.name) || details?.upstreamGone === true),
			...(details?.upstream ? { upstream: details.upstream } : {}),
		};
	});
	return { ...listing, branches, worktrees };
}

function validateBranchName(name: string, field: string): void {
	if (name !== name.trim() || /\p{Cc}/u.test(name)) {
		throw new MicaError("invalid_request", `${field} is not a valid git branch name`);
	}
}

async function ensureBranchName(
	repoRoot: string,
	name: string,
	field: string,
	git: Git = runGit,
): Promise<void> {
	validateBranchName(name, field);
	try {
		await git(repoRoot, ["check-ref-format", "--branch", name]);
	} catch (error) {
		if (error instanceof GitCommandError) {
			throw new MicaError("invalid_request", `${field} is not a valid git branch name`, {
				cause: error,
			});
		}
		throw error;
	}
}

/** The directory a worktree for `branch` gets: one level deep, whatever the branch name. */
function worktreeDirName(branch: string): string {
	return branch.replaceAll("/", "-");
}

type Repository = NonNullable<Awaited<ReturnType<typeof inspectRepository>>>;

async function checkedRepository(input: string, expected?: string): Promise<Repository> {
	const repository = await inspectRepository(await requireDirectory(input));
	if (!repository) throw new MicaError("invalid_request", "not inside a git repository");
	if (
		expected !== undefined &&
		!isSameRepository(await repositoryId(repository.checkoutRoot), expected)
	) {
		throw new MicaError("invalid_request", "the session repository has changed");
	}
	return repository;
}

/** The main checkout of the repository that holds `cwd`. */
export async function mainCheckout(cwd: string): Promise<string> {
	return realpath((await checkedRepository(cwd)).repoRoot);
}

async function branchCheckout(repository: Repository, branch: string) {
	if (branch === (await defaultBranchName(repository.repoRoot))) {
		const main = repository.worktrees[0];
		if (main?.branch === branch) return main;
		throw new MicaError(
			"invalid_state",
			`the main checkout ${main?.branch ? `is on ${main.branch}` : "is detached"}; move it to a worktree first`,
		);
	}
	return repository.worktrees.find((entry) => entry.branch === branch);
}

function existingCheckout(repoRoot: string, branch: string, cwd: string): WorktreeCreationResult {
	return { repoRoot, branch, baseBranch: branch, cwd, worktree: basename(cwd), created: false };
}

/** `name`, or with the first number behind it that is free. */
async function freeName(name: string, taken: (name: string) => Promise<boolean>): Promise<string> {
	let free = name;
	for (let suffix = 2; await taken(free); suffix++) free = `${name}-${suffix}`;
	return free;
}

/** Where in a repository's `.worktrees` the worktree for `branch` goes. */
export const freeWorktreeDir = (
	branch: string,
	taken: (dir: string) => Promise<boolean>,
): Promise<string> => freeName(worktreeDirName(branch), taken);

async function uniqueWorktreePath(repository: Repository, name: string): Promise<string> {
	const root = join(repository.repoRoot, ".worktrees");
	const dir = await freeWorktreeDir(name, async (candidate) => {
		const target = join(root, candidate);
		if (repository.worktrees.some((entry) => entry.path === target)) return true;
		try {
			await lstat(target);
			return true;
		} catch (error) {
			if (errorStringField(error, "code") === "ENOENT") return false;
			throw error;
		}
	});
	return join(root, dir);
}

/** A name for a new branch that no branch has yet. */
export async function freeBranchName(repoRoot: string, name: string, git?: Git): Promise<string> {
	await ensureBranchName(repoRoot, name, "name", git);
	const reserved = await defaultBranchName(repoRoot, git);
	return freeName(
		name,
		async (branch) =>
			branch === reserved || (await commitExists(repoRoot, `refs/heads/${branch}`, git)),
	);
}

/** What a new branch starts from, and how git checks it out at `target`. */
export async function newBranchWorktree(
	repoRoot: string,
	name: string,
	target: string,
	baseBranch: string | undefined,
	defaultBranch: string | undefined,
	git?: Git,
): Promise<{ base: { ref: string; label: string; fetched: boolean }; args: string[] }> {
	let base: { ref: string; label: string; fetched: boolean } | undefined;
	if (
		defaultBranch &&
		(!baseBranch || baseBranch === defaultBranch || baseBranch === `origin/${defaultBranch}`)
	) {
		base = await defaultBase(repoRoot, defaultBranch, git);
	} else if (baseBranch) {
		await ensureBranchName(repoRoot, baseBranch, "baseBranch", git);
		base = { ref: `refs/heads/${baseBranch}`, label: baseBranch, fetched: false };
	}
	if (!base || !(await commitExists(repoRoot, base.ref, git))) {
		throw new MicaError(
			"invalid_request",
			`base branch does not exist: ${baseBranch ?? defaultBranch ?? "default"}`,
		);
	}
	const tracking = base.ref.startsWith("refs/remotes/") ? ["--no-track"] : [];
	return { base, args: ["worktree", "add", ...tracking, "-b", name, target, base.ref] };
}

export async function prepareBranchWorkspace(
	input: string,
	branch: string,
	baseBranch?: string,
	expectedRepositoryId?: string,
	mustExist = false,
): Promise<ActiveWorkspace & WorktreeCreationResult> {
	const repository = await inspectRepository(await requireDirectory(input));
	if (!repository) throw new MicaError("invalid_request", "not inside a git repository");
	return withIndexLock(repository.repoRoot, async () => {
		const source = await inspectRepository(input);
		if (source?.repoRoot !== repository.repoRoot) {
			throw new MicaError("invalid_request", "the session repository has changed");
		}
		const identity = await repositoryId(source.checkoutRoot);
		if (expectedRepositoryId !== undefined && !isSameRepository(identity, expectedRepositoryId)) {
			throw new MicaError("invalid_request", "the session repository has changed");
		}
		const holder = await branchCheckout(source, branch);
		const result = holder
			? existingCheckout(source.repoRoot, branch, holder.path)
			: await addBranchWorktree(
					source,
					baseBranch,
					branch,
					mustExist || (await commitExists(source.repoRoot, `refs/heads/${branch}`)),
				);
		const target = await validateWorktreeTarget(input, result.cwd);
		if (
			(await optionalGit(target.cwd, ["symbolic-ref", "--quiet", "HEAD"]))?.trim() !==
			`refs/heads/${branch}`
		) {
			throw new MicaError("invalid_request", `checkout is not on branch ${branch}`);
		}
		if (target.repositoryId !== identity) {
			throw new MicaError("invalid_request", "the session repository has changed");
		}
		return { ...result, ...target };
	});
}

/**
 * Create a linked checkout under `<main repo>/.worktrees/<dir>`.
 *
 * The main checkout comes from `git worktree list`, not `rev-parse --show-toplevel`:
 * called from inside a linked checkout, the latter names that checkout, and each new
 * worktree landed one level deeper inside the last.
 *
 * Without `existingBranch`, `name` is a new branch cut from `baseBranch`. With it,
 * `name` is an existing local branch that has no checkout yet.
 */
export async function createWorktree(
	input: string,
	baseBranch: string | undefined,
	name: string,
	existingBranch = false,
	expectedRepositoryId?: string,
): Promise<WorktreeCreationResult> {
	const { repoRoot } = await checkedRepository(input, expectedRepositoryId);
	return withIndexLock(repoRoot, async () => {
		const repo = await checkedRepository(repoRoot, expectedRepositoryId);
		if (existingBranch) return addBranchWorktree(repo, baseBranch, name, true);
		return addBranchWorktree(repo, baseBranch, await freeBranchName(repoRoot, name), false);
	});
}

async function addBranchWorktree(
	repository: Repository,
	baseBranch: string | undefined,
	name: string,
	existingBranch: boolean,
): Promise<WorktreeCreationResult> {
	const { repoRoot } = repository;
	await ensureBranchName(repoRoot, name, "name");
	const defaultBranch = await defaultBranchName(repoRoot);
	if (name === defaultBranch) {
		await branchCheckout(repository, name);
		return existingCheckout(repoRoot, name, repoRoot);
	}
	const target = await uniqueWorktreePath(repository, name);
	let base: { ref: string; label: string; fetched: boolean } | undefined;
	let addArgs: string[];
	if (existingBranch) {
		addArgs = ["worktree", "add", target, name];
		if (!(await commitExists(repoRoot, `refs/heads/${name}`))) {
			throw new MicaError("invalid_request", `branch does not exist: ${name}`);
		}
		const holder = repository.worktrees.find((worktree) => worktree.branch === name);
		if (holder) {
			throw new MicaError(
				"invalid_request",
				`branch ${name} is already checked out at ${holder.path}`,
			);
		}
	} else {
		const made = await newBranchWorktree(repoRoot, name, target, baseBranch, defaultBranch);
		base = made.base;
		addArgs = made.args;
	}

	const worktreeRoot = resolve(repoRoot, ".worktrees");
	const targetRelative = relative(worktreeRoot, target);
	if (
		targetRelative.length === 0 ||
		targetRelative === ".." ||
		targetRelative.startsWith(`..${sep}`) ||
		isAbsolute(targetRelative)
	) {
		throw new MicaError("invalid_request", "name would escape the repository worktree directory");
	}
	await addWorktree(repoRoot, target, addArgs);
	await rememberCreatedWorktree(target);
	return {
		...existingCheckout(repoRoot, name, target),
		created: true,
		baseBranch: baseBranch ?? (base ? (defaultBranch ?? name) : name),
		...(base ? { baseRef: base.label, fetched: base.fetched } : {}),
	};
}

const createdWorktrees = new Map<string, string>();

async function checkoutIdentity(cwd: string): Promise<string> {
	const { dev, ino, ctimeNs } = await stat(join(cwd, ".git"), { bigint: true });
	return `${dev}:${ino}:${ctimeNs}`;
}

async function rememberCreatedWorktree(cwd: string): Promise<void> {
	createdWorktrees.set(cwd, await checkoutIdentity(cwd));
}

export async function consumeCreatedWorktree(cwd: string): Promise<boolean> {
	const expected = createdWorktrees.get(cwd);
	if (!expected || (await checkoutIdentity(cwd)) !== expected) return false;
	return createdWorktrees.get(cwd) === expected && createdWorktrees.delete(cwd);
}

async function addWorktree(repoRoot: string, target: string, args: string[]): Promise<void> {
	try {
		await mkdir(dirname(target), { recursive: true });
		await runGit(repoRoot, args);
	} catch (error) {
		if (error instanceof GitCommandError) {
			throw new MicaError("invalid_request", gitMessage(error, "could not create worktree"), {
				cause: error,
			});
		}
		throw error;
	}
}

export async function moveMainCheckout(
	input: string,
	expected?: string,
	countBusy?: WorkspaceSessionCounter,
): Promise<MainCheckoutMoveResult> {
	const { repoRoot } = await checkedRepository(input, expected);
	return withIndexLock(repoRoot, async () => {
		const repo = await checkedRepository(repoRoot, expected);
		const branch = repo.worktrees[0]?.branch;
		const target = await defaultBranchName(repoRoot);
		if (!branch || !target || branch === target)
			throw new MicaError("invalid_request", "the main checkout must be on a non-default branch");
		const nested = repo.worktrees
			.filter((entry) => !entry.isPrimary && pathIsInside(repoRoot, entry.path))
			.map((entry) => entry.path);
		if (countBusy && (await countBusy(repoRoot, nested)))
			throw new MicaError("invalid_state", "wait for the session to finish working");
		const cwd = await uniqueWorktreePath(repo, branch);
		let stash: string | undefined;
		if (await runGit(repoRoot, ["status", "--porcelain", "--untracked-files=no"])) {
			const previous = await optionalGit(repoRoot, ["rev-parse", "--verify", "refs/stash"]);
			await runGit(repoRoot, ["stash", "push", "-m", `mica: move ${branch}`]);
			const current = await optionalGit(repoRoot, ["rev-parse", "--verify", "refs/stash"]);
			if (!current || current === previous) {
				throw new MicaError(
					"invalid_state",
					"could not stash tracked changes in the main checkout",
				);
			}
			stash = current.trim();
		}
		async function pop(path: string) {
			if (!stash) return true;
			const entries = await optionalGit(path, ["stash", "list", "--format=%H %gd"]);
			const selector = entries
				?.split("\n")
				.find((line) => line.startsWith(`${stash} `))
				?.split(" ")[1];
			return (
				selector !== undefined &&
				(await optionalGit(path, ["stash", "pop", "--index", selector])) !== undefined
			);
		}
		let switched = false;
		try {
			await runGit(repoRoot, ["switch", "--no-overwrite-ignore", "--", target]);
			switched = true;
			await addWorktree(repoRoot, cwd, ["worktree", "add", cwd, branch]);
		} catch (error) {
			const restored =
				!switched ||
				(await optionalGit(repoRoot, ["switch", "--no-overwrite-ignore", "--", branch])) !==
					undefined;
			const popped = restored && (await pop(repoRoot));
			const message =
				error instanceof GitCommandError
					? gitMessage(error, "could not move the main checkout")
					: String(error);
			throw new MicaError(
				"invalid_state",
				`${message}${!popped && stash ? `; changes kept in stash ${stash}` : ""}`,
				{ cause: error },
			);
		}
		return { branch, cwd, ...(!(await pop(cwd)) && stash ? { stash } : {}) };
	});
}

type PullRequestLookup = (
	number: number,
	originRepository: string,
) => Promise<{ headRefName: string; isCrossRepository: boolean }>;

const ghLookup: PullRequestLookup = async (number, repository) => {
	try {
		const { stdout } = await promisify(execFile)(
			"gh",
			[
				"pr",
				"view",
				String(number),
				"--repo",
				repository,
				"--json",
				"headRefName,isCrossRepository",
			],
			{ timeout: 10_000 },
		);
		return JSON.parse(stdout);
	} catch (error) {
		const reason = errorStringField(error, "stderr")?.trim() || "could not look up pull request";
		throw new MicaError(
			"invalid_state",
			gitHubAsksForSignIn(reason) ? GITHUB_SIGN_IN_NEEDED : reason,
			{ cause: error },
		);
	}
};

export async function checkoutPullRequest(
	input: string,
	number: number,
	expected?: string,
	lookup = ghLookup,
): Promise<WorktreeCreationResult> {
	const { repoRoot } = await checkedRepository(input, expected);
	return withIndexLock(repoRoot, async () => {
		const repo = await checkedRepository(repoRoot, expected);
		const origin = await githubOrigin(repoRoot);
		if (!origin && lookup === ghLookup)
			throw new MicaError("invalid_request", "origin is not a GitHub repository");
		const { headRefName: head, isCrossRepository } = await lookup(number, origin ?? "");
		await ensureBranchName(repoRoot, head, "PR head");
		if (isCrossRepository) {
			const name = `pr-${number}`;
			const cwd = await uniqueWorktreePath(repo, name);
			// Git fetch from another session can replace the shared FETCH_HEAD.
			const ref = `refs/mica/pull/${randomUUID()}`;
			try {
				await runGit(
					repoRoot,
					[
						"fetch",
						"--quiet",
						"--no-write-fetch-head",
						"origin",
						`refs/pull/${number}/head:${ref}`,
					],
					undefined,
					{ timeout: 10_000 },
				);
				await addWorktree(repoRoot, cwd, ["worktree", "add", "--detach", cwd, ref]);
			} finally {
				await runGit(repoRoot, ["update-ref", "-d", ref]);
			}
			await rememberCreatedWorktree(cwd);
			return { ...existingCheckout(repoRoot, name, cwd), created: true, fetched: true };
		}
		await runGit(
			repoRoot,
			["fetch", "--quiet", "origin", `+refs/heads/${head}:refs/remotes/origin/${head}`],
			undefined,
			{
				timeout: 10_000,
			},
		);
		const local = await optionalGit(repoRoot, ["rev-parse", "--verify", `refs/heads/${head}`]);
		const remoteRef = `refs/remotes/origin/${head}`;
		const remote = (await runGit(repoRoot, ["rev-parse", "--verify", remoteRef])).trim();
		const detached = local !== undefined && local.trim() !== remote;
		if (!detached) {
			const holder = await branchCheckout(repo, head);
			if (holder) return { ...existingCheckout(repoRoot, head, holder.path), fetched: true };
		}
		const name = detached ? `pr-${number}` : head;
		const cwd = await uniqueWorktreePath(repo, name);
		const args = detached
			? ["--detach", cwd, remote]
			: local
				? [cwd, head]
				: ["--track", "-b", head, cwd, remoteRef];
		await addWorktree(repoRoot, cwd, ["worktree", "add", ...args]);
		await rememberCreatedWorktree(cwd);
		return { ...existingCheckout(repoRoot, name, cwd), created: true, fetched: true };
	});
}

/** Whether an ignored file holds nothing that would be missed. `original` is its main checkout twin. */
async function ignoredFileIsDisposable(
	file: string,
	original: string,
	claimedAt: number,
): Promise<boolean> {
	if (file.endsWith(".tsbuildinfo")) return true;
	const [copy, main] = await Promise.all(
		[file, original].map((path) => lstat(path).catch(() => undefined)),
	);
	if (!copy?.isFile() || !main?.isFile()) return false;
	/*
	 * Repositories copy their `.env` files into a new worktree from a checkout hook. Once the
	 * main checkout changes its own, that copy differs without anyone having edited it. The change
	 * time shows that: unlike the modification time, `cp -p` and `mv` cannot set it back.
	 */
	if (copy.ctimeMs < claimedAt) return true;
	return copy.size === main.size && (await readFile(file)).equals(await readFile(original));
}

/**
 * The file that keeps each worktree, and how it and the index looked. While neither changes
 * the answer cannot either, so the slow `git status` is not repeated.
 */
const blockingFiles = new Map<string, { reason: string; paths: string[]; stamp: string }>();

async function stampOf(paths: string[]): Promise<string> {
	const stamps = await Promise.all(
		paths.map((path) =>
			lstat(path, { bigint: true }).then(
				({ ino, size, mtimeNs, ctimeNs }) => [ino, size, mtimeNs, ctimeNs].join(":"),
				() => "missing",
			),
		),
	);
	return stamps.join(" ");
}

/** How `ls-files -v` marks a file as assume-unchanged or skip-worktree. Git reports no change in it. */
export const HIDDEN_FROM_STATUS = /^[a-zS] /u;

/** Why the files in a linked worktree must stay, or undefined when none would be missed. */
async function filesToKeep(
	repoRoot: string,
	path: string,
	claimedAt: number,
): Promise<string | undefined> {
	const known = blockingFiles.get(path);
	if (known && (await stampOf(known.paths)) === known.stamp) return known.reason;
	blockingFiles.delete(path);

	const gitDir = (await runGit(path, ["rev-parse", "--absolute-git-dir"])).trim();
	const index = join(gitDir, "index");
	const keep = async (reason: string, file: string) => {
		const paths = [index, join(path, file), join(repoRoot, file)];
		const stamp = await stampOf(paths);
		// One that vanished in the meantime may block nothing any more.
		if (stamp.split(" ")[1] !== "missing") blockingFiles.set(path, { reason, paths, stamp });
		return reason;
	};
	const exists = (file: string) =>
		lstat(file).then(
			() => true,
			() => false,
		);
	if (await exists(join(gitDir, "modules"))) return "it contains submodules";
	const tracked = await runGit(path, ["ls-files", "-v", "-s", "-z"], undefined, {
		maxBuffer: 16 * GIT_MAX_BUFFER,
	});
	for (const entry of tracked.split("\0")) {
		const file = entry.slice(entry.indexOf("\t") + 1);
		if (HIDDEN_FROM_STATUS.test(entry)) return keep(`git hides changes to ${file}`, file);
		if (/^\S 160000 /u.test(entry) && (await exists(join(path, file, ".git"))))
			return "it contains submodules";
	}
	/*
	 * `matching` names every ignored file outside an ignored directory. `traditional` folds a
	 * directory that merely holds nothing but ignored files, so those files went unseen.
	 */
	const status = await runGit(path, [
		"--no-optional-locks",
		"status",
		"--porcelain",
		"-z",
		"--no-renames",
		"--untracked-files=all",
		"--ignored=matching",
	]);
	const entries = status.split("\0").filter(Boolean);
	const changed = entries.find((entry) => !entry.startsWith("!! "));
	if (changed) return keep(`uncommitted change: ${changed.slice(3)}`, changed.slice(3));
	for (const entry of entries) {
		const file = entry.slice(3);
		if (file.endsWith("/")) continue;
		if (!(await ignoredFileIsDisposable(join(path, file), join(repoRoot, file), claimedAt)))
			return keep(`ignored file only this worktree has: ${file}`, file);
	}
	return undefined;
}

export type OwnedWorktreeOutcome =
	| { status: "kept"; reason: string }
	/** Someone else already removed it. */
	| { status: "gone" }
	/** `emptied` settles when its files have left the disk too. */
	| { status: "removed"; emptied: Promise<void> };

/** `claimedAt` is when a conversation recorded, right after making it, that the checkout is its own. */
export type OwnedWorkspace = ActiveWorkspace & { claimedAt: number };

/**
 * Whether the commits of a worktree are merged or pushed, so that losing it loses none of them.
 * `merged` is its branch, when that can go as well.
 */
export async function storedCommits(
	repoRoot: string,
	{ path, branch }: Pick<ParsedWorktree, "path" | "branch">,
	git: Git = runGit,
): Promise<{ stored: boolean; merged: { ref: string; tip: string } | null }> {
	if (branch && branch !== (await defaultBranchName(repoRoot, git))) {
		const ref = `refs/heads/${branch}`;
		const tip = (await git(repoRoot, ["rev-parse", "--verify", ref])).trim();
		if (await branchIsFullyMerged(repoRoot, tip, undefined, false, git))
			return { stored: true, merged: { ref, tip } };
	}
	// Not `@{upstream}`, which can be a local branch.
	const pushed = await git(path, ["for-each-ref", "--contains=HEAD", "refs/remotes"]);
	return { stored: pushed.trim() !== "", merged: null };
}

async function inspectOwnedWorktree(
	workspace: OwnedWorkspace,
	inUse: (cwd: string) => Promise<string | undefined>,
) {
	const repo = await checkedRepository(workspace.repoRoot, workspace.repositoryId);
	const [target] = await existingWorktrees(
		repo.worktrees.filter((entry) => entry.path === workspace.cwd && !entry.isPrimary),
	);
	if (!target) return { status: "gone" as const };
	const { birthtimeMs, mtimeMs } = await stat(join(target.path, ".git"));
	// Someone made another worktree where the owned one stood. `worktree repair` moves only mtime.
	if (Math.min(birthtimeMs, mtimeMs) > workspace.claimedAt) return { status: "gone" as const };
	const kept = (reason: string) => ({ status: "kept" as const, reason });
	if (target.locked) return kept("it is locked in git");
	if (
		repo.worktrees.some(
			(entry) => entry.path !== target.path && pathIsInside(target.path, entry.path),
		)
	)
		return kept("it contains another worktree");
	const user = await inUse(target.path);
	if (user) return kept(user);
	const { stored, merged } = await storedCommits(repo.repoRoot, target);
	if (!stored) return kept("it has commits that are neither merged nor pushed");
	const files = await filesToKeep(repo.repoRoot, target.path, workspace.claimedAt);
	if (files) return kept(files);
	return { status: "free" as const, repo, target, mergedRef: merged };
}

/**
 * Remove a worktree mica made, when nothing in it would be lost.
 *
 * `inUse` says who still needs it. `beforeRemove` lets go of it, or refuses, ahead of a last look.
 * `onRemoved` also runs when the worktree turns out to be gone already.
 */
export async function removeOwnedWorktreeIfSafe(
	workspace: OwnedWorkspace,
	inUse: (cwd: string) => Promise<string | undefined>,
	beforeRemove?: (cwd: string) => Promise<string | undefined>,
	onRemoved?: () => Promise<void>,
): Promise<OwnedWorktreeOutcome> {
	if (workspace.owned !== true || workspace.cwd === workspace.repoRoot)
		return { status: "kept", reason: "it is not a worktree mica made" };
	// The first look reads the disk for seconds, so it does not hold up commits and new worktrees.
	const first = await inspectOwnedWorktree(workspace, inUse);
	if (first.status === "kept") return first;
	return withIndexLock(workspace.repoRoot, async () => {
		const refusal = first.status === "free" && (await beforeRemove?.(workspace.cwd));
		if (refusal) return { status: "kept", reason: refusal };
		const now = first.status === "free" ? await inspectOwnedWorktree(workspace, inUse) : first;
		if (now.status === "kept") return now;
		if (now.status === "gone") {
			await onRemoved?.();
			return now;
		}
		const { repo, target, mergedRef } = now;
		// Reading the files takes long enough for a conversation to be opened again.
		const user = await inUse(target.path);
		if (user) return { status: "kept", reason: user };
		const { emptied } = await detachWorktree(repo.repoRoot, target.path);
		createdWorktrees.delete(target.path);
		await onRemoved?.();
		if (mergedRef) await runGit(repo.repoRoot, ["update-ref", "-d", mergedRef.ref, mergedRef.tip]);
		return { status: "removed", emptied };
	});
}

let emptying: Promise<unknown> = Promise.resolve();

/** One directory at a time, however many worktrees are deleted at once. */
function emptyInTurn(path: string): Promise<void> {
	const emptied = emptying.then(() => rm(path, { recursive: true, force: true }));
	emptying = emptied.catch(() => undefined);
	return emptied;
}

/**
 * Take a linked checkout out of the repository, and delete its files in the background.
 *
 * Deleting in place makes the caller wait for every file, and a checkout with installed
 * dependencies holds hundreds of thousands. A restart halfway also leaves a checkout full of
 * missing files, which no safety check ever lets go again. A same-filesystem rename is
 * instant; git then drops only its record of the missing checkout. With the directory gone
 * git also skips its own clean check, so the caller's check is the only one. Where the rename
 * fails, across a mount point for one, git deletes in place.
 */
async function detachWorktree(
	repoRoot: string,
	path: string,
	force = false,
): Promise<{ emptied: Promise<void> }> {
	const trash = join(dirname(path), `.${basename(path)}.deleting-${randomUUID()}`);
	const moved = await rename(path, trash).then(
		() => true,
		() => false,
	);
	await runGit(repoRoot, ["worktree", "remove", ...(force ? ["--force"] : []), "--", path]).catch(
		async (error: unknown) => {
			if (moved) await rename(trash, path);
			throw error;
		},
	);
	return { emptied: moved ? emptyInTurn(trash).catch(() => undefined) : Promise.resolve() };
}

/** Finish one deletion a restart cut short in `detachWorktree`. Returns the directory removed. */
export async function finishWorktreeDeletion(repoRoot: string): Promise<string | undefined> {
	const root = join(repoRoot, ".worktrees");
	const trashed = async () =>
		(await readdir(root).catch(() => [])).flatMap((name) => {
			const original = /^\.(.+)\.deleting-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.exec(
				name,
			)?.[1];
			return original ? [{ path: join(root, name), original: join(root, original) }] : [];
		});
	if ((await trashed()).length === 0) return undefined;
	// Under the lock no deletion is between its rename and git's answer, when it can still be undone.
	const path = await withIndexLock(repoRoot, async () => {
		const { worktrees } = await checkedRepository(repoRoot);
		// Registered but missing: the restart came before git let it go, so nothing was deleted yet.
		const existing = new Set((await existingWorktrees(worktrees)).map(({ path }) => path));
		const unfinished = new Set(worktrees.flatMap(({ path }) => (existing.has(path) ? [] : [path])));
		return (await trashed()).find(({ original }) => !unfinished.has(original))?.path;
	});
	if (path) await emptyInTurn(path);
	return path;
}

/** Remove one linked checkout and any selected branches. */
export async function deleteWorktree(
	input: string,
	worktreePath: string,
	deleteLocalBranch: boolean,
	deleteUpstreamBranch: boolean,
	forceDeleteLocalBranch: boolean,
	forceDeleteWorktree: boolean,
	countRunningSessions: WorkspaceSessionCounter,
): Promise<WorktreeDeletionOutcome> {
	const cwd = await requireDirectory(input);
	if (!isAbsolute(worktreePath)) {
		throw new MicaError("invalid_request", "worktreePath must be an absolute path");
	}
	const requestedPath = resolve(worktreePath);
	const repository = await inspectRepository(cwd);
	if (!repository) {
		throw new MicaError("invalid_request", `${cwd} is not inside a git repository`);
	}

	return withIndexLock(repository.repoRoot, async () => {
		const refreshed = await inspectRepository(cwd);
		if (!refreshed || refreshed.repoRoot !== repository.repoRoot) {
			throw new MicaError("invalid_request", "the git worktree list changed");
		}
		const target = refreshed.worktrees.find((worktree) => worktree.path === requestedPath);
		if (!target) {
			throw new MicaError("invalid_request", `linked worktree does not exist: ${requestedPath}`);
		}
		if (target.isPrimary) {
			throw new MicaError("invalid_request", "the main worktree cannot be deleted");
		}
		const nestedWorktree = refreshed.worktrees.find(
			(worktree) => worktree.path !== target.path && pathIsInside(target.path, worktree.path),
		);
		if (nestedWorktree) {
			throw new MicaError(
				"invalid_request",
				"worktree contains a nested linked worktree; delete nested worktrees first",
			);
		}
		await requireDirectory(target.path);
		// Force deletion only bypasses protection for uncommitted files.
		const sessionCount = await countRunningSessions(target.path, []);
		if (sessionCount > 0) {
			throw new MicaError(
				"invalid_request",
				`worktree contains ${sessionCount} running session${sessionCount === 1 ? "" : "s"}`,
			);
		}
		if (!forceDeleteWorktree) {
			const changedPaths = await dirtyCount(target.path);
			if (changedPaths > 0) {
				throw new MicaError(
					"invalid_request",
					`worktree has ${changedPaths} uncommitted change${changedPaths === 1 ? "" : "s"}`,
				);
			}
		}
		if (deleteLocalBranch && !target.branch) {
			throw new MicaError("invalid_request", "the worktree has no local branch");
		}

		const details = target.branch
			? (await branchMetadata(refreshed.repoRoot)).find((branch) => branch.name === target.branch)
			: undefined;
		if (deleteUpstreamBranch) {
			if (
				!details?.upstream ||
				!details.upstreamRemote ||
				details.upstreamRemote === "." ||
				!details.upstreamRemoteRef?.startsWith("refs/heads/")
			) {
				throw new MicaError("invalid_request", "the worktree branch has no remote upstream");
			}
			if (details.upstreamRemoteRef !== `refs/heads/${target.branch}`) {
				throw new MicaError(
					"invalid_request",
					`the upstream branch ${details.upstream} does not match local branch ${target.branch}`,
				);
			}
		}
		if (
			(deleteLocalBranch || deleteUpstreamBranch) &&
			target.branch &&
			!forceDeleteLocalBranch &&
			!(await branchIsFullyMerged(
				refreshed.repoRoot,
				target.branch,
				deleteUpstreamBranch ? undefined : details?.upstream,
				details?.upstreamGone === true,
			))
		) {
			return {
				status: "not_merged",
				worktreePath: target.path,
				branch: target.branch,
				gitStderr: `error: the branch '${target.branch}' is not fully merged.`,
			};
		}
		try {
			await detachWorktree(refreshed.repoRoot, target.path, forceDeleteWorktree);
			if (deleteLocalBranch && target.branch) {
				// The merge check above is the safety gate; `-d` would re-check against HEAD only.
				await runGit(refreshed.repoRoot, ["branch", "-D", "--", target.branch]);
			}
			if (
				deleteUpstreamBranch &&
				!details?.upstreamGone &&
				details?.upstreamRemote &&
				details.upstreamRemoteRef
			) {
				await runGit(refreshed.repoRoot, [
					"push",
					details.upstreamRemote,
					"--delete",
					details.upstreamRemoteRef.slice("refs/heads/".length),
				]);
			}
		} catch (error) {
			if (error instanceof GitCommandError) {
				throw new MicaError("invalid_request", gitMessage(error, "could not delete worktree"), {
					cause: error,
				});
			}
			throw error;
		}

		return {
			status: "deleted",
			repoRoot: refreshed.repoRoot,
			worktreePath: target.path,
			...(target.branch ? { branch: target.branch } : {}),
			...(details?.upstream ? { upstream: details.upstream } : {}),
			deletedLocalBranch: deleteLocalBranch,
			deletedUpstreamBranch: deleteUpstreamBranch,
		};
	});
}

export async function deleteBranch(
	input: string,
	branch: string,
	force: boolean,
	deleteUpstreamBranch: boolean,
): Promise<BranchDeletionOutcome> {
	const cwd = await requireDirectory(input);
	const repository = await inspectRepository(cwd);
	if (!repository) {
		throw new MicaError("invalid_request", `${cwd} is not inside a git repository`);
	}
	return withIndexLock(repository.repoRoot, async () => {
		await ensureBranchName(repository.repoRoot, branch, "branch");
		const refreshed = await inspectRepository(cwd);
		if (!refreshed || refreshed.repoRoot !== repository.repoRoot) {
			throw new MicaError("invalid_request", "the git worktree list changed");
		}
		const defaultBranch = await defaultBranchName(repository.repoRoot);
		const currentBranch = (
			await optionalGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])
		)?.trim();
		const branches = await branchMetadata(repository.repoRoot);
		const details = branches.find((entry) => entry.name === branch);
		if (!details) throw new MicaError("invalid_request", `branch does not exist: ${branch}`);
		if (branch === defaultBranch)
			throw new MicaError("invalid_request", "the default branch cannot be deleted");
		if (branch === currentBranch)
			throw new MicaError("invalid_request", "the current branch cannot be deleted");
		const holder = refreshed.worktrees.find((worktree) => worktree.branch === branch);
		if (holder)
			throw new MicaError("invalid_request", `branch ${branch} is checked out at ${holder.path}`);
		if (deleteUpstreamBranch) {
			if (
				!details.upstream ||
				!details.upstreamRemote ||
				details.upstreamRemote === "." ||
				!details.upstreamRemoteRef?.startsWith("refs/heads/")
			) {
				throw new MicaError("invalid_request", "the branch has no remote upstream");
			}
			if (details.upstreamRemoteRef !== `refs/heads/${branch}`) {
				throw new MicaError(
					"invalid_request",
					`the upstream branch ${details.upstream} does not match local branch ${branch}`,
				);
			}
		}
		if (
			!force &&
			!(await branchIsFullyMerged(
				repository.repoRoot,
				branch,
				deleteUpstreamBranch ? undefined : details.upstream,
				details.upstreamGone === true,
			))
		) {
			return {
				status: "not_merged",
				branch,
				gitStderr: `error: the branch '${branch}' is not fully merged.`,
			};
		}
		try {
			// The merge check above is the safety gate; `-d` would re-check against HEAD only.
			await runGit(repository.repoRoot, ["branch", "-D", "--", branch]);
			if (
				deleteUpstreamBranch &&
				!details.upstreamGone &&
				details.upstreamRemote &&
				details.upstreamRemoteRef
			) {
				await runGit(repository.repoRoot, [
					"push",
					details.upstreamRemote,
					"--delete",
					details.upstreamRemoteRef.slice("refs/heads/".length),
				]);
			}
		} catch (error) {
			if (error instanceof GitCommandError) {
				throw new MicaError("invalid_request", gitMessage(error, "could not delete branch"), {
					cause: error,
				});
			}
			throw error;
		}
		return {
			status: "deleted",
			repoRoot: repository.repoRoot,
			branch,
			...(details.upstream ? { upstream: details.upstream } : {}),
			deletedUpstreamBranch: deleteUpstreamBranch,
		};
	});
}
