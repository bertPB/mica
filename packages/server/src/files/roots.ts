/**
 * The paths a session tree opens and how file requests resolve.
 *
 * `rootsFor` only says where the tree opens. It is not a fence.
 * The panel reads any file that the user running mica can read. This is the same
 * reach the agent already has through bash.
 *
 * The origin check and the per-run token in `origin-guard.ts` still protect the server.
 * A `..` segment is still refused, so a request must name where it is going.
 */

import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { MicaError } from "@mica/protocol";

/** Both roots for one session. */
export type FileRoots = {
	/** The working directory the agent runs in. */
	repo: string;
	/** omp's `local://` sandbox, beside the session file rather than inside the repo. */
	artifacts: string;
};

/**
 * Where the tree opens for a session.
 *
 * `artifacts` is deliberately outside the repo. Base Pi puts `local://` files there so
 * an agent can draft a plan without dirtying the working tree. A panel rooted only on
 * `cwd` would never reach them. The layout is the scratch directory beside a session's
 * own file: `<session>.jsonl` has its companions in `<session>/`.
 *
 * A root that does not exist yet keeps its literal path. The artifacts directory is the
 * common case. omp creates it the first time an agent writes an artifact, and most
 * sessions never do.
 */
export async function rootsFor(summary: { cwd: string; path: string }): Promise<FileRoots> {
	const artifacts = join(summary.path.replace(/\.jsonl$/, ""), "local");
	return {
		repo: await canonical(summary.cwd),
		artifacts: await canonical(artifacts),
	};
}

async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		return path;
	}
}

/**
 * Whether a request is even shaped like a path this may consider.
 *
 * Traversal is refused here, before the disk is touched. A `..` segment is refused
 * outright rather than normalised away. Normalising is safe because Node clamps `..`
 * at an absolute root, but it answers a traversal attempt with a different file
 * instead of saying no.
 */
function shapedLikeAPath(requested: string): boolean {
	if (!requested || !isAbsolute(requested)) return false;
	return !requested.split(/[/\\]+/u).some((segment) => segment === "..");
}

/**
 * The real path this request names, or a refusal.
 *
 * Traversal is refused before `realpath` touches the disk. A missing path is a different
 * refusal from a bad request, so it keeps its `session_not_found` error. Only a missing
 * path gets it: the UI stops asking about one, and a permission or disk error may pass.
 */
export async function resolveReadable(requested: string): Promise<string> {
	if (!shapedLikeAPath(requested)) {
		throw new MicaError(
			"invalid_request",
			`path must be absolute and cannot contain ..: ${requested}`,
		);
	}

	try {
		return await realpath(requested);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		throw new MicaError("session_not_found", `no file at ${requested}`);
	}
}
