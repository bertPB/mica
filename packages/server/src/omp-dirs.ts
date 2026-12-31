import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/*
 * Where omp kept its own state.
 *
 * Read-only history now, and deliberately still named after omp. Nothing this
 * server owns resolves through here any more — that is `serverStateDir` — so the
 * one remaining reason these exist is that transcripts written before the move to
 * base Pi reference image bytes stored under omp's agent directory. This is the
 * file to delete once no such transcript is left, which keeps the remaining
 * dependence on omp visible in one place rather than scattered.
 *
 * These used to come from `@oh-my-pi/pi-utils`. Importing a whole package to
 * learn two paths meant omp had to stay a dependency of the session store for
 * no other reason, and both functions agree with omp's exactly.
 */

/**
 * omp's agent directory.
 *
 * omp resolves this through profiles and XDG directories in `pi-utils`. Rather
 * than half-reimplement that, the common case is handled, `PI_CODING_AGENT_DIR`
 * else `~/.omp/agent`, and every caller can override it. A user running omp
 * under an XDG layout or a named profile must point mica at the right
 * directory.
 */
export function ompAgentDir(
	env: Record<string, string | undefined> = process.env,
	exists: (path: string) => boolean = existsSync,
): string {
	const override = env.PI_CODING_AGENT_DIR;
	if (override && override.length > 0) return override;
	const traditional = join(homedir(), ".omp", "agent");
	/*
	 * In the container omp's directory can be on the volume that is mounted as
	 * ~/.mica, so it is looked for there when ~/.omp does not exist.
	 */
	if (exists(traditional)) return traditional;
	const moved = join(homedir(), ".mica", "agent");
	return exists(moved) ? moved : traditional;
}

/**
 * Where omp put image bytes too large to keep inside a transcript.
 *
 * Still read, because conversations from before the move reference images that
 * live here, and base Pi has no such concept. Verified to match omp's own
 * `getBlobsDir()` for the default and override cases.
 */
export function ompBlobsDir(env: Record<string, string | undefined> = process.env): string {
	return join(ompAgentDir(env), "blobs");
}
