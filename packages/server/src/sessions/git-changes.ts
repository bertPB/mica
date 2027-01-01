import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
	type GitChange,
	type GitChangeKind,
	type GitChanges,
	type GitCommitResult,
	type GitFileDiff,
	type GitPushResult,
	MicaError,
} from "@mica/protocol";
import {
	GitCommandError,
	optionalGit,
	repositoryRoot,
	requireDirectory,
	runGit,
	runGitTolerant,
	withGitErrors,
	withIndexLock,
} from "./git-exec.ts";
import { identityIsFixed } from "./git-identity.ts";

const MAX_ROWS = 1000;
const MAX_DIFF_BYTES = 1_000_000;

type ChangeSide = "staged" | "unstaged";

type Numstat = {
	insertions: number;
	deletions: number;
	countsUnknown: boolean;
};

function assertRepoRelative(path: string): void {
	if (
		typeof path !== "string" ||
		path.length === 0 ||
		path.includes("\0") ||
		isAbsolute(path) ||
		path.startsWith("/") ||
		path.split(/[\\/]/u).some((segment) => segment === "..")
	) {
		throw new MicaError("invalid_request", `path must be inside the repository: ${path}`);
	}
}

function changeKind(letter: string): GitChangeKind {
	switch (letter) {
		case "M":
			return "modified";
		case "A":
			return "added";
		case "D":
			return "deleted";
		case "R":
			return "renamed";
		case "C":
			return "copied";
		case "T":
			return "type_changed";
		default:
			return "modified";
	}
}

/** Extract the first `count` space-separated fields, preserving the rest as a path. */
function statusFields(record: string, count: number): string[] | undefined {
	const fields: string[] = [];
	let start = 0;
	for (let index = 0; index < count; index += 1) {
		const separator = record.indexOf(" ", start);
		if (separator < 0) return undefined;
		fields.push(record.slice(start, separator));
		start = separator + 1;
		if (index < count - 1) while (record[start] === " ") start += 1;
	}
	fields.push(record.slice(start));
	return fields;
}

function addStatusRow(
	rows: GitChange[],
	path: string,
	side: ChangeSide,
	kind: GitChangeKind,
	oldPath?: string,
): void {
	if (path.length === 0) return;
	rows.push({
		path,
		side,
		kind,
		insertions: 0,
		deletions: 0,
		countsUnknown: true,
		...(oldPath && oldPath.length > 0 ? { oldPath } : {}),
	});
}

function parseStatus(output: string): {
	branch?: string;
	head: "branch" | "detached" | "unborn";
	upstream?: string;
	ahead: number;
	behind: number;
	changes: GitChange[];
} {
	let branch: string | undefined;
	let head: "branch" | "detached" | "unborn" = "branch";
	let upstream: string | undefined;
	let ahead = 0;
	let behind = 0;
	const changes: GitChange[] = [];
	const completeOutput = output.slice(0, output.lastIndexOf("\0") + 1);
	const fields = completeOutput.split("\0");

	for (let index = 0; index < fields.length; index += 1) {
		const record = fields[index];
		if (!record) continue;
		if (record.startsWith("# branch.oid ")) {
			if (record.slice("# branch.oid ".length).trim() === "(initial)") head = "unborn";
			continue;
		}
		if (record.startsWith("# branch.head ")) {
			const value = record.slice("# branch.head ".length).trim();
			if (value === "(detached)") {
				head = "detached";
				branch = undefined;
			} else if (value.length > 0) {
				branch = value;
			}
			continue;
		}
		if (record.startsWith("# branch.upstream ")) {
			const value = record.slice("# branch.upstream ".length).trim();
			if (value.length > 0) upstream = value;
			continue;
		}
		if (record.startsWith("# branch.ab ")) {
			const match = /^# branch\.ab ([+-]\d+) ([+-]\d+)$/u.exec(record);
			if (match) {
				const aheadText = match[1];
				const behindText = match[2];
				if (!aheadText || !behindText) continue;
				const parsedAhead = Number.parseInt(aheadText.slice(1), 10);
				const parsedBehind = Number.parseInt(behindText.slice(1), 10);
				if (Number.isSafeInteger(parsedAhead) && Number.isSafeInteger(parsedBehind)) {
					ahead = aheadText.startsWith("+") ? parsedAhead : 0;
					behind = behindText.startsWith("-") ? parsedBehind : 0;
				}
			}
			continue;
		}

		const kindPrefix = record[0];
		if (kindPrefix === "?") {
			addStatusRow(changes, record.slice(2), "unstaged", "untracked");
			continue;
		}
		if (kindPrefix === "!") continue;

		if (kindPrefix === "1") {
			const parsed = statusFields(record, 8);
			if (!parsed) continue;
			const xy = parsed[1];
			if (xy?.length !== 2) continue;
			const stagedCode = xy[0] ?? ".";
			const unstagedCode = xy[1] ?? ".";
			const path = parsed[8] ?? "";
			if (stagedCode !== ".") addStatusRow(changes, path, "staged", changeKind(stagedCode));
			if (unstagedCode !== ".") addStatusRow(changes, path, "unstaged", changeKind(unstagedCode));
			continue;
		}

		if (kindPrefix === "2") {
			const parsed = statusFields(record, 9);
			if (!parsed) continue;
			const xy = parsed[1];
			if (xy?.length !== 2) continue;
			const stagedCode = xy[0] ?? ".";
			const unstagedCode = xy[1] ?? ".";
			const path = parsed[9] ?? "";
			const oldPath = fields[index + 1];
			if (oldPath !== undefined) index += 1;
			if (stagedCode !== ".")
				addStatusRow(changes, path, "staged", changeKind(stagedCode), oldPath);
			if (unstagedCode !== ".")
				addStatusRow(changes, path, "unstaged", changeKind(unstagedCode), oldPath);
			continue;
		}

		if (kindPrefix === "u") {
			const parsed = statusFields(record, 10);
			if (!parsed) continue;
			addStatusRow(changes, parsed[10] ?? "", "unstaged", "conflicted");
		}
	}

	return { branch, head, upstream, ahead, behind, changes };
}

function parseCount(value: string): number | undefined {
	if (!/^\d+$/u.test(value)) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseNumstat(output: string): Map<string, Numstat> {
	const entries = new Map<string, Numstat>();
	const fields = output.split("\0");
	for (let index = 0; index < fields.length; index += 1) {
		const record = fields[index];
		if (!record) continue;
		const firstTab = record.indexOf("\t");
		const secondTab = firstTab < 0 ? -1 : record.indexOf("\t", firstTab + 1);
		if (firstTab < 0 || secondTab < 0) continue;
		const additions = record.slice(0, firstTab);
		const deletions = record.slice(firstTab + 1, secondTab);
		const path = record.slice(secondTab + 1);
		let newPath = path;
		if (path.length === 0) {
			const oldPath = fields[index + 1];
			const renamedPath = fields[index + 2];
			if (oldPath === undefined || renamedPath === undefined || renamedPath.length === 0) continue;
			newPath = renamedPath;
			index += 2;
		}
		if (newPath.length === 0) continue;
		const parsedAdditions = parseCount(additions);
		const parsedDeletions = parseCount(deletions);
		entries.set(newPath, {
			insertions: parsedAdditions ?? 0,
			deletions: parsedDeletions ?? 0,
			countsUnknown: parsedAdditions === undefined || parsedDeletions === undefined,
		});
	}
	return entries;
}

function applyNumstat(rows: GitChange[], side: ChangeSide, output: string | undefined): void {
	if (output === undefined) return;
	const entries = parseNumstat(output);
	for (const row of rows) {
		if (row.side !== side) continue;
		const counts = entries.get(row.path);
		if (!counts) continue;
		row.insertions = counts.insertions;
		row.deletions = counts.deletions;
		row.countsUnknown = counts.countsUnknown;
	}
}

async function repositoryOperation(
	repoRoot: string,
): Promise<"merge" | "rebase" | "cherry-pick" | "revert" | undefined> {
	const probes: Array<readonly [string, "merge" | "rebase" | "cherry-pick" | "revert"]> = [
		["MERGE_HEAD", "merge"],
		["rebase-merge", "rebase"],
		["rebase-apply", "rebase"],
		["CHERRY_PICK_HEAD", "cherry-pick"],
		["REVERT_HEAD", "revert"],
	];
	for (const [name, operation] of probes) {
		const output = await optionalGit(repoRoot, ["rev-parse", "--git-path", name]);
		if (!output) continue;
		const path = output.trim();
		if (!path) continue;
		try {
			await stat(resolve(repoRoot, path));
			return operation;
		} catch {
			// A stale or inaccessible marker must not make status unusable.
		}
	}
	return undefined;
}

async function readChanges(cwd: string, repoRoot: string): Promise<GitChanges> {
	let statusOutput: string;
	let statusTruncated = false;
	try {
		statusOutput = await runGit(repoRoot, [
			"status",
			"--porcelain=v2",
			"--branch",
			"--untracked-files=all",
			"-z",
		]);
	} catch (error) {
		if (!(error instanceof GitCommandError) || error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
			throw error;
		}
		statusOutput = error.stdout;
		statusTruncated = true;
	}
	const parsed = parseStatus(statusOutput);
	const [stagedNumstat, unstagedNumstat] = await Promise.all([
		optionalGit(repoRoot, ["diff", "--numstat", "-z", "--cached"]),
		optionalGit(repoRoot, ["diff", "--numstat", "-z"]),
	]);
	applyNumstat(parsed.changes, "staged", stagedNumstat);
	applyNumstat(parsed.changes, "unstaged", unstagedNumstat);
	const operation = await repositoryOperation(repoRoot);
	parsed.changes.sort(
		(left, right) =>
			Number(right.side === "staged") - Number(left.side === "staged") ||
			left.path.localeCompare(right.path),
	);
	const truncated = statusTruncated || parsed.changes.length > MAX_ROWS;
	parsed.changes.length = Math.min(parsed.changes.length, MAX_ROWS);
	return {
		status: "repo",
		cwd,
		repoRoot,
		...(parsed.branch ? { branch: parsed.branch } : {}),
		head: parsed.head,
		...(parsed.upstream ? { upstream: parsed.upstream } : {}),
		ahead: parsed.ahead,
		behind: parsed.behind,
		...(operation ? { operation } : {}),
		changes: parsed.changes,
		truncated,
	};
}

export async function gitChanges(input: string): Promise<GitChanges> {
	return withGitErrors("could not inspect git changes", async () => {
		const cwd = await requireDirectory(input);
		const repoRoot = await repositoryRoot(cwd);
		if (!repoRoot) return { status: "no_repo", cwd };
		return readChanges(cwd, repoRoot);
	});
}

function capDiff(diff: string): Pick<GitFileDiff, "diff" | "truncatedAtBytes"> {
	if (Buffer.byteLength(diff, "utf8") <= MAX_DIFF_BYTES) return { diff };
	const bytes = Buffer.from(diff, "utf8");
	const cutoff = bytes.subarray(0, MAX_DIFF_BYTES).lastIndexOf(0x0a);
	if (cutoff < 0) return { diff: "", truncatedAtBytes: MAX_DIFF_BYTES };
	return {
		diff: bytes.subarray(0, cutoff + 1).toString("utf8"),
		truncatedAtBytes: MAX_DIFF_BYTES,
	};
}

export async function gitFileDiff(
	input: string,
	path: string,
	side: "staged" | "unstaged",
): Promise<GitFileDiff> {
	return withGitErrors("could not read git diff", async () => {
		const cwd = await requireDirectory(input);
		const repoRoot = await repositoryRoot(cwd);
		if (!repoRoot) throw new MicaError("invalid_request", "not a git repository");
		assertRepoRelative(path);
		let diff: string;
		if (side === "staged") {
			diff = await runGitTolerant(repoRoot, [
				"diff",
				"--no-color",
				"--unified=3",
				"--cached",
				"--",
				path,
			]);
		} else {
			const tracked = await optionalGit(repoRoot, [
				"ls-files",
				"--error-unmatch",
				"-z",
				"--",
				path,
			]);
			diff = await runGitTolerant(
				repoRoot,
				tracked === undefined
					? ["diff", "--no-color", "--unified=3", "--no-index", "--", "/dev/null", path]
					: ["diff", "--no-color", "--unified=3", "--", path],
			);
		}
		if (/^Binary files .* differ$/mu.test(diff) || /^GIT binary patch$/mu.test(diff)) {
			return { path, side, diff: "", binary: true };
		}
		return { path, side, ...capDiff(diff), binary: false };
	});
}

async function mutationRepository(input: string): Promise<{ cwd: string; repoRoot: string }> {
	const cwd = await requireDirectory(input);
	const repoRoot = await repositoryRoot(cwd);
	if (!repoRoot) throw new MicaError("invalid_request", "not a git repository");
	return { cwd, repoRoot };
}

export async function gitStage(input: string, paths: string[]): Promise<GitChanges> {
	return withGitErrors("could not stage files", async () => {
		const { cwd, repoRoot } = await mutationRepository(input);
		for (const path of paths) assertRepoRelative(path);
		return withIndexLock(repoRoot, async () => {
			await runGit(repoRoot, ["add", "--", ...paths]);
			return gitChanges(cwd);
		});
	});
}

export async function gitUnstage(input: string, paths: string[]): Promise<GitChanges> {
	return withGitErrors("could not unstage files", async () => {
		const { cwd, repoRoot } = await mutationRepository(input);
		for (const path of paths) assertRepoRelative(path);
		return withIndexLock(repoRoot, async () => {
			if ((await optionalGit(repoRoot, ["rev-parse", "--verify", "HEAD"])) === undefined) {
				await runGit(repoRoot, ["rm", "--cached", "--force", "--ignore-unmatch", "--", ...paths]);
			} else {
				try {
					await runGit(repoRoot, ["restore", "--staged", "--", ...paths]);
				} catch (error) {
					if (!(error instanceof GitCommandError)) throw error;
					await runGit(repoRoot, ["reset", "-q", "HEAD", "--", ...paths]);
				}
			}
			return gitChanges(cwd);
		});
	});
}

export async function gitDiscard(input: string, paths: string[]): Promise<GitChanges> {
	return withGitErrors("could not discard files", async () => {
		const { cwd, repoRoot } = await mutationRepository(input);
		for (const path of paths) assertRepoRelative(path);
		return withIndexLock(repoRoot, async () => {
			const current = await gitChanges(cwd);
			if (current.status !== "repo") throw new MicaError("invalid_request", "not a git repository");
			const untracked = new Set<string>();
			const tracked = new Set<string>();
			for (const path of paths) {
				const row = current.changes.find(
					(change) => change.path === path && change.side === "unstaged",
				);
				if (!row) throw new MicaError("invalid_request", `nothing to discard for ${path}`);
				if (row.kind === "untracked") untracked.add(path);
				else tracked.add(path);
			}
			if (untracked.size > 0)
				await runGit(repoRoot, ["clean", "-f", "-d", "-q", "--", ...untracked]);
			if (tracked.size > 0) await runGit(repoRoot, ["restore", "--", ...tracked]);
			return gitChanges(cwd);
		});
	});
}

/** Asked of git itself, because the text of a failed commit depends on the server's language. */
async function hasIdentity(repoRoot: string): Promise<boolean> {
	for (const ident of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"])
		if ((await optionalGit(repoRoot, ["var", ident])) === undefined) return false;
	return true;
}

export async function gitCommit(input: string, message: string): Promise<GitCommitResult> {
	return withGitErrors("could not commit changes", async () => {
		const trimmedMessage = message.trim();
		if (trimmedMessage.length === 0) {
			throw new MicaError("invalid_request", "a commit needs a message");
		}
		const { cwd, repoRoot } = await mutationRepository(input);
		return withIndexLock(repoRoot, async () => {
			const current = await gitChanges(cwd);
			if (current.status !== "repo") {
				throw new MicaError("invalid_state", "nothing staged to commit");
			}
			const stagedPaths = current.changes
				.filter((change) => change.side === "staged")
				.map((change) => change.path);
			if (stagedPaths.length === 0) {
				throw new MicaError("invalid_state", "nothing staged to commit");
			}
			try {
				await runGit(repoRoot, ["commit", "-m", trimmedMessage, "--", ...stagedPaths]);
			} catch (error) {
				if (await hasIdentity(repoRoot)) throw error;
				throw new MicaError(
					"invalid_state",
					identityIsFixed()
						? "Commits need a name and an email address. Set GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL in the server's environment."
						: "Commits need a name and an email address. Set them in Settings > General > Git commits on the server.",
					{ cause: error },
				);
			}
			const commit = (await runGit(repoRoot, ["rev-parse", "HEAD"])).trim();
			return { commit, changes: await gitChanges(cwd) };
		});
	});
}

type SyncRepository = {
	cwd: string;
	repoRoot: string;
	branch: string;
	upstream: string | undefined;
};

async function syncRepository(input: string): Promise<SyncRepository> {
	const { cwd, repoRoot } = await mutationRepository(input);
	const current = await readChanges(cwd, repoRoot);
	if (current.status !== "repo") throw new MicaError("invalid_request", "not a git repository");
	if (current.head !== "branch" || !current.branch) {
		throw new MicaError(
			"invalid_state",
			current.head === "unborn" ? "the branch has no commits yet" : "HEAD is detached",
		);
	}
	if (current.operation) {
		throw new MicaError("invalid_state", `a ${current.operation} is in progress`);
	}
	return { cwd, repoRoot, branch: current.branch, upstream: current.upstream };
}

function requireUpstream(repository: SyncRepository): string {
	if (!repository.upstream) {
		throw new MicaError("invalid_state", "the branch has no upstream; publish it first");
	}
	return repository.upstream;
}

/** The remote a fetch or a publish talks to: the upstream's, else origin, else the only one. */
async function remoteFor(repository: SyncRepository): Promise<string> {
	if (repository.upstream) {
		const remote = await optionalGit(repository.repoRoot, [
			"config",
			"--get",
			`branch.${repository.branch}.remote`,
		]);
		if (remote?.trim()) return remote.trim();
	}
	const listed = (await optionalGit(repository.repoRoot, ["remote"])) ?? "";
	const remotes = listed.split("\n").filter((name) => name.length > 0);
	if (remotes.includes("origin")) return "origin";
	if (remotes.length === 1 && remotes[0]) return remotes[0];
	throw new MicaError(
		"invalid_state",
		remotes.length === 0 ? "the repository has no remote" : "the repository has several remotes",
	);
}

/** Fetch from the branch's remote so the ahead and behind counts are fresh. */
export async function gitFetch(input: string): Promise<GitChanges> {
	return withGitErrors("could not fetch", async () => {
		const repository = await syncRepository(input);
		const remote = await remoteFor(repository);
		await runGit(repository.repoRoot, ["fetch", "--quiet", remote]);
		return gitChanges(repository.cwd);
	});
}

/** Fast-forward the branch onto its upstream; a diverged branch is refused, not merged. */
export async function gitPull(input: string): Promise<GitChanges> {
	return withGitErrors("could not pull", async () => {
		const repository = await syncRepository(input);
		requireUpstream(repository);
		return withIndexLock(repository.repoRoot, async () => {
			await runGit(repository.repoRoot, ["pull", "--quiet", "--ff-only"]);
			return gitChanges(repository.cwd);
		});
	});
}

function pushRejected(error: GitCommandError): boolean {
	return /\[rejected\]|non-fast-forward|fetch first|failed to push some refs/iu.test(error.stderr);
}

/** Push to the existing upstream. A refused push fetches, so the counts show why. */
export async function gitPush(input: string): Promise<GitPushResult> {
	return withGitErrors("could not push", async () => {
		const repository = await syncRepository(input);
		requireUpstream(repository);
		try {
			await runGit(repository.repoRoot, ["push", "--quiet"]);
		} catch (error) {
			if (!(error instanceof GitCommandError) || !pushRejected(error)) throw error;
			const remote = await remoteFor(repository);
			await optionalGit(repository.repoRoot, ["fetch", "--quiet", remote]);
			return { rejected: true, changes: await gitChanges(repository.cwd) };
		}
		return { rejected: false, changes: await gitChanges(repository.cwd) };
	});
}

/** Push the branch to the remote and make that its upstream. */
export async function gitPublish(input: string): Promise<GitChanges> {
	return withGitErrors("could not publish the branch", async () => {
		const repository = await syncRepository(input);
		if (repository.upstream) {
			throw new MicaError("invalid_state", "the branch already has an upstream");
		}
		const remote = await remoteFor(repository);
		await runGit(repository.repoRoot, [
			"push",
			"--quiet",
			"--set-upstream",
			remote,
			repository.branch,
		]);
		return gitChanges(repository.cwd);
	});
}
