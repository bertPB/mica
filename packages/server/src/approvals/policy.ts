import { isAbsolute, relative, resolve } from "node:path";

/**
 * Which tool calls are worth asking about.
 *
 * mica's gate sees more than omp's own does. The bridge extension's `tool_call`
 * hook fires *before* omp's gate, so every call reaches it — including the ones omp
 * classifies as `read` and auto-approves under every approval mode. The result was
 * being asked to approve a `grep`, and to approve `hub` waiting for a subagent it had
 * just started, twenty seconds at a time.
 *
 * That is not a gate anyone can leave on. Worse, it makes the real decisions —
 * `bash`, `edit`, `write` — arrive in a stream of noise, which is exactly how a
 * dangerous one gets waved through.
 *
 * So a call that cannot change anything is not asked about. This is a **narrow list of
 * tools that only look**, not a general capability model: anything absent, including
 * every MCP tool and every tool a future omp adds, is asked about. Getting this wrong
 * in one direction is a prompt too many; in the other it is a call that ran unasked, so
 * the list only grows on evidence.
 *
 * omp's own tools carry the same distinction — `ToolTier` is `"read" | "write" |
 * "exec"`, and the hub tool's source says "Mutating process ops require exec approval;
 * messaging, jobs, and inspection are read-only". None of it is reachable from here:
 * the tier is not on the hook payload and omp's RPC protocol has no tool listing. So it
 * is written out, in one place, rather than inferred.
 */

/**
 * Tools that read and never write, run, or fetch.
 *
 * `web_search` and `browser` are deliberately absent — they leave the machine, and
 * where an agent sends a query is a decision worth keeping.
 */
const LOOKS_ONLY = new Set([
	"read",
	"grep",
	"glob",
	"ast_grep",
	"lsp",
	// Only declares tools; calling any of them is still asked about.
	"load_tools",
	"inspect_image",
	"todo",
	"recall",
	"reflect",
	// The agent's own answer, handed back to whoever asked for it. Blocking it
	// achieves nothing except losing the work that produced it.
	"yield",
	"goal",
]);

/**
 * `hub` ops that only coordinate.
 *
 * `hub` is three tools in one: peer messaging, background-job control, and supervising
 * long-running processes. Waiting on a job or listing peers changes nothing, and a wait
 * is issued repeatedly while an agent blocks on a helper — the single noisiest source
 * of prompts there is.
 *
 * Starting, stopping or restarting a process does change something, and is asked about.
 * So is anything not named here, which is what keeps a new op from arriving unwatched.
 */
const HUB_COORDINATION_OPS = new Set([
	"wait",
	"jobs",
	"cancel",
	"inbox",
	"list",
	"ps",
	"logs",
	"describe",
]);

/**
 * Whether this call is worth stopping the agent for.
 *
 * A spawn is asked about: it is how an agent goes from doing one thing to doing
 * several, and a fan-out is the point at which a run stops being followable.
 *
 * Approving a spawn does approve whatever the helper goes on to do, which is the
 * opposite of what this comment used to claim. A helper is a session of its own,
 * built by the subagents extension with a resource loader of its own. Our gate
 * reaches a session only because the host injects it as an in-memory factory, and
 * that factory is not passed on, so no hook of ours runs inside a helper. An
 * extension a person declares in `.pi/settings.json` does reach a helper, because
 * a child session loads settings the ordinary way: measured, with the helper's own
 * `read` arriving at the hook.
 *
 * The one thing that does hold a helper back is a read-only session, which allows
 * only tools known not to write and so refuses the spawn outright.
 */
export function needsDecision(toolName: string, toolInput: unknown): boolean {
	if (LOOKS_ONLY.has(toolName)) return false;

	if (toolName === "hub") {
		const op = (toolInput as { op?: unknown } | null | undefined)?.op;
		// An unreadable or missing op is asked about. A malformed call is not evidence
		// that it is harmless.
		return typeof op !== "string" || !HUB_COORDINATION_OPS.has(op);
	}

	return true;
}

export function authorizeBridgedCwd(scope: string, cwd: string): void {
	const path = relative(resolve(scope), resolve(cwd));
	if (isAbsolute(path) || path === ".." || path.startsWith("../"))
		throw new Error("Host tool cwd is outside session policy");
}
