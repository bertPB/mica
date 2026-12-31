/**
 * Which repository a working directory belongs to.
 *
 * The sidebar groups sessions by their working directory, which splits every git
 * worktree of a repo into its own project. Working in three worktrees of one repo gave
 * three unrelated-looking groups — and because a group is labelled with its last path
 * segment, two of them can carry the *same* name and still be different places, which
 * is worse than the split: there is no way to tell which is which.
 *
 * git already records the link, so nothing has to be inferred and no `git` process has
 * to be run. In a worktree, `.git` is not a directory but a one-line file:
 *
 *     gitdir: /home/you/Projects/openchamber/.git/worktrees/openchamber-oh-my-pi
 *
 * The main checkout is that path with `/.git/worktrees/<name>` removed.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

export type Repo = {
	/** The main checkout, shared by every worktree of this repository. */
	root: string;
	/** Set only for a worktree: the name git knows it by. */
	worktree?: string;
};

const WORKTREE_MARKER = "/.git/worktrees/";

/**
 * Read a `.git` file's `gitdir:` line.
 *
 * A worktree points into `<main>/.git/worktrees/<name>`. A **submodule** uses the same
 * file form but points at `<parent>/.git/modules/<name>`, which is a different
 * relationship entirely — a submodule is its own repository, not another view of one —
 * so only the worktree form is recognised and anything else falls through.
 */
export function mainCheckoutFrom(gitFile: string): Repo | null {
	const line = gitFile.trim();
	if (!line.startsWith("gitdir:")) return null;

	const gitdir = line.slice("gitdir:".length).trim().replace(/\\/gu, "/");
	const at = gitdir.indexOf(WORKTREE_MARKER);
	if (at < 0) return null;

	const root = gitdir.slice(0, at);
	const worktree = gitdir.slice(at + WORKTREE_MARKER.length).replace(/\/.*$/u, "");
	if (!root || !worktree) return null;

	return { root, ...(worktree ? { worktree } : {}) };
}

/**
 * The repository a directory sits in, or nothing.
 *
 * Walks up until it finds a `.git`, so a session started in a subdirectory of a repo
 * groups with the repo rather than with itself. Stops at the filesystem root.
 *
 * A relative `gitdir:` — git writes an absolute one, but the format permits either — is
 * resolved against the directory holding the `.git` file, not against the server's
 * working directory, which would be a different place entirely.
 */
export async function findRepo(cwd: string): Promise<Repo | null> {
	if (!cwd) return null;

	let directory = resolve(cwd);
	for (;;) {
		const marker = join(directory, ".git");
		try {
			const info = await stat(marker);

			// A normal checkout: the directory holding `.git` is the root.
			if (info.isDirectory()) return { root: directory.replace(/\\/gu, "/") };

			if (info.isFile()) {
				const found = mainCheckoutFrom(await readFile(marker, "utf8"));
				if (!found) return { root: directory.replace(/\\/gu, "/") };
				return {
					...found,
					root: resolve(directory, found.root).replace(/\\/gu, "/"),
				};
			}
		} catch {
			// No `.git` here. Keep walking up.
		}

		const parent = dirname(directory);
		if (parent === directory) return null;
		directory = parent;
	}
}

/**
 * Repository lookups, remembered per directory.
 *
 * A session's working directory does not move, and the sidebar asks about the same
 * handful of them on every listing. Failures are cached too: a directory that is not in
 * a repo will not become one, and re-walking to the filesystem root for each of fifty
 * sessions on every refresh is the cost this exists to avoid.
 */
export class RepoLookup {
	#cache = new Map<string, Repo | null>();
	#find: (cwd: string) => Promise<Repo | null>;

	constructor(find: (cwd: string) => Promise<Repo | null> = findRepo) {
		this.#find = find;
	}

	async of(cwd: string): Promise<Repo | null> {
		const held = this.#cache.get(cwd);
		if (held !== undefined) return held;

		const found = await this.#find(cwd);
		this.#cache.set(cwd, found);
		return found;
	}
}
