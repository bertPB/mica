import {
	GITHUB_SIGN_IN_NEEDED,
	type GitHubDetails,
	GitHubDetailsSchema,
	type GitHubRef,
	GitHubRefSchema,
	type GitHubSummary,
	GitHubSummarySchema,
	type GitHubWatchStatus,
	gitHubRefUrl,
	MicaError,
	parseGitHubRef,
} from "@mica/protocol";

export type GitHubWatchTarget =
	| { kind: "pull"; ref: GitHubRef; sha: string }
	| { kind: "run"; owner: string; repo: string; runId: number; attempt: number };

type RunOptions = {
	cwd?: string;
	/** `gh api graphql` exits 1 when any part of a query fails, with the rest still on stdout. */
	allowFailure?: boolean;
};
type Runner = (argv: string[], options: RunOptions) => Promise<string>;
type WatchResult = { status: GitHubWatchStatus; detail?: string };
type Metadata = {
	id?: number;
	number?: number;
	title?: string;
	name?: string;
	state?: string;
	body?: string | null;
	draft?: boolean;
	merged?: boolean;
	head?: { sha?: string; ref?: string; repo?: { full_name?: string } | null };
	base?: { ref?: string };
};
type Run = {
	id: number;
	run_attempt: number;
	name?: string;
	status: string;
	conclusion: string | null;
};
type Actor = { login: string; __typename: string } | null;
type Review = { state: string; author: Actor };
type CheckContext =
	| { __typename: "CheckRun"; name: string; status: string; conclusion: string | null }
	| { __typename: "StatusContext"; context: string; state: string };
type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string } };
type Item = {
	title: string;
	state: string;
	isDraft?: boolean;
	author: Actor;
	headRefName?: string;
	baseRefName?: string;
	additions?: number;
	deletions?: number;
	reviews?: Page<Review>;
	reviewThreads?: Page<{ isResolved: boolean } | null> | null;
	statusCheckRollup?: { contexts: Page<CheckContext> } | null;
};
type BatchResult = {
	data?: Record<string, { item: Item | null } | null> | null;
	errors?: { path?: (string | number)[] }[];
};
type Thread = {
	isResolved: boolean;
	isOutdated: boolean;
	path: string;
	line: number | null;
	comments: { nodes: { author: { login: string } | null; body: string; url: string }[] };
};
const THREADS_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
	repository(owner: $owner, name: $repo) {
		pullRequest(number: $number) {
			reviewThreads(first: 100) {
				nodes {
					isResolved
					isOutdated
					path
					line
					comments(first: 10) { nodes { author { login } body url } }
				}
			}
		}
	}
}`;
// 30 pull requests with full pages of long check names stay below MAX_OUTPUT.
const PAGE_SIZE = 50;
const LISTS = {
	reviews: (page: string) =>
		`reviews(${page}, states: [APPROVED, CHANGES_REQUESTED, DISMISSED]) { nodes { state author { login __typename } } pageInfo { hasNextPage endCursor } }`,
	reviewThreads: (page: string) =>
		`reviewThreads(${page}) { nodes { isResolved } pageInfo { hasNextPage endCursor } }`,
	contexts: (page: string) =>
		`statusCheckRollup { contexts(${page}) { nodes { __typename ... on CheckRun { name status conclusion } ... on StatusContext { context state } } pageInfo { hasNextPage endCursor } } }`,
};
type List = keyof typeof LISTS;
type Loading = {
	ref: GitHubRef;
	item?: Item;
	/** Lists with pages left to read, and where the next page starts. */
	next: Map<List, string | undefined>;
	reviews: Review[];
	unresolved: number;
	contexts: CheckContext[];
};
const buckets = {
	passed: "pass",
	failed: "fail",
	cancelled: "cancel",
	neutral: "skipping",
} as const;

const MAX_OUTPUT = 1024 * 1024;
const TTL = 30_000;
const CACHE_SIZE = 128;

export const ghEnvironment = () => ({
	...process.env,
	GH_PROMPT_DISABLED: "1",
	GH_NO_UPDATE_NOTIFIER: "1",
	GH_PAGER: "cat",
	GH_FORCE_TTY: undefined,
	CLICOLOR_FORCE: undefined,
	GIT_TERMINAL_PROMPT: "0",
});

/** What `gh` ends with when nobody is signed in. */
const GH_NOT_SIGNED_IN = 4;

async function runCommand(argv: string[], { cwd, allowFailure }: RunOptions): Promise<string> {
	const child = Bun.spawn(argv, {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		env: ghEnvironment(),
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, 10_000);
	try {
		const decoder = new TextDecoder();
		let size = 0;
		let result = "";
		const reader = child.stdout.getReader();
		while (true) {
			const { done, value: chunk } = await reader.read();
			if (done) break;
			size += chunk.byteLength;
			if (size > MAX_OUTPUT) throw new Error("GitHub command output exceeded its limit");
			result += decoder.decode(chunk, { stream: true });
		}
		const exitCode = await child.exited;
		if (argv[0] === "gh" && exitCode === GH_NOT_SIGNED_IN)
			throw new MicaError("invalid_state", GITHUB_SIGN_IN_NEEDED);
		if ((exitCode && !allowFailure) || timedOut) throw new Error("GitHub command failed");
		return result + decoder.decode();
	} finally {
		clearTimeout(timer);
		if (child.exitCode === null) child.kill("SIGKILL");
	}
}

function repoPath(ref: Pick<GitHubRef, "owner" | "repo">): string {
	const { owner, repo } = GitHubRefSchema.parse({
		kind: "pull",
		number: 1,
		owner: ref.owner,
		repo: ref.repo,
	});
	return `repos/${owner}/${repo}`;
}

function itemPath(ref: GitHubRef): string {
	GitHubRefSchema.parse(ref);
	return `${repoPath(ref)}/${ref.kind === "pull" ? "pulls" : "issues"}/${ref.number}`;
}

function headSha(data: Metadata): string {
	const sha = data.head?.sha;
	if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha))
		throw new Error("GitHub PR head is unavailable");
	return sha.toLowerCase();
}

function asSummary(ref: GitHubRef, data: Metadata): GitHubSummary | null {
	if (data.state !== "open" && data.state !== "closed") return null;
	const state = data.merged ? "merged" : data.state === "open" && data.draft ? "draft" : data.state;
	const summary = GitHubSummarySchema.safeParse({ ...ref, title: data.title, state });
	return summary.success ? summary.data : null;
}

function remoteRepo(url: string): GitHubRef | undefined {
	const match =
		/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^\s/?#]+)\/([^\s/?#]+)\/?$/i.exec(
			url,
		);
	return match
		? parseGitHubRef(`https://github.com/${match[1]}/${match[2]?.replace(/\.git$/i, "")}/pull/1`)
		: undefined;
}

function conclusion(value: string | null): GitHubWatchStatus {
	switch (value) {
		case "success":
			return "passed";
		case "failure":
		case "timed_out":
		case "action_required":
		case "startup_failure":
		case "stale":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "skipped":
		case "neutral":
			return "neutral";
		default:
			throw new Error("GitHub returned an unknown conclusion");
	}
}

/** The name REST gives an account, which GraphQL spells differently for apps. */
function login(actor: Actor): string | null {
	if (!actor) return null;
	if (actor.__typename !== "Bot") return actor.login;
	return actor.login === "copilot-swe-agent" ? "Copilot" : `${actor.login}[bot]`;
}

function itemSummary(ref: GitHubRef, item: Item): GitHubSummary | null {
	const state = item.state.toLowerCase();
	return asSummary(ref, {
		title: item.title,
		state: state === "merged" ? "closed" : state,
		merged: ref.kind === "pull" && state === "merged",
		draft: item.isDraft,
	});
}

function verdict(reviews: Review[]) {
	const latest = new Map<string, Review>();
	for (const review of reviews) {
		const by = login(review.author);
		if (!by) continue;
		latest.delete(by);
		latest.set(by, review);
	}
	const newest = [...latest].reverse();
	const change = newest.find(([, review]) => review.state === "CHANGES_REQUESTED");
	const approval = newest.find(([, review]) => review.state === "APPROVED");
	return change
		? { state: "changes_requested", by: change[0] }
		: approval
			? { state: "approved", by: approval[0] }
			: { state: "pending" };
}

function checkBucket(check: CheckContext) {
	if (check.__typename === "StatusContext") {
		const pending = check.state === "PENDING" || check.state === "EXPECTED";
		return {
			name: check.context,
			bucket: check.state === "SUCCESS" ? "pass" : pending ? "pending" : "fail",
		};
	}
	return {
		name: check.name,
		bucket:
			check.status === "COMPLETED"
				? buckets[conclusion(check.conclusion?.toLowerCase() ?? null) as keyof typeof buckets]
				: "pending",
	};
}

function itemDetails({ ref, item, reviews, unresolved, contexts }: Loading): GitHubDetails | null {
	const summary = item && itemSummary(ref, item);
	if (!summary) return null;
	const details = { ...summary, author: login(item.author) };
	if (ref.kind !== "pull") return GitHubDetailsSchema.parse(details);
	return GitHubDetailsSchema.parse({
		...details,
		head: item.headRefName,
		base: item.baseRefName,
		additions: item.additions,
		deletions: item.deletions,
		review: { ...verdict(reviews), ...(unresolved ? { unresolved } : {}) },
		checks: contexts.map(checkBucket),
	});
}

function itemQuery({ ref, item, next }: Loading, index: number): string {
	const lists = [...next].map(([list, after]) =>
		LISTS[list](`first: ${PAGE_SIZE}${after ? `, after: ${JSON.stringify(after)}` : ""}`),
	);
	const pull = "title state isDraft author { login __typename }";
	const fields =
		ref.kind === "pull"
			? `item: pullRequest(number: ${ref.number}) { ${item ? "" : `${pull} headRefName baseRefName additions deletions`} ${lists.join(" ")} }`
			: `item: issueOrPullRequest(number: ${ref.number}) { ... on Issue { title state author { login __typename } } ... on PullRequest { ${pull} } }`;
	return `r${index}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) { ${fields} }`;
}

function excerpt(text: string, limit: number, tail = false): string {
	if (text.length <= limit) return text;
	return tail
		? `[Earlier output omitted]\n${text.slice(-limit)}`
		: `${text.slice(0, limit)}\n[Remaining output omitted]`;
}

export class GitHubClient {
	private readonly cache = new Map<string, { value: unknown; expires: number }>();
	private readonly inFlight = new Map<string, Promise<unknown>>();

	constructor(private readonly runner: Runner = runCommand) {}

	private async command(argv: string[], options: RunOptions = {}): Promise<string> {
		try {
			const output = await this.runner(argv, options);
			if (Buffer.byteLength(output) <= MAX_OUTPUT) return output;
		} catch (error) {
			if (error instanceof MicaError) throw error;
			// CLI errors can contain credential-bearing URLs or local configuration.
		}
		throw new Error("GitHub data request failed");
	}

	private apiText(path: string, ...args: string[]): Promise<string> {
		return this.command([
			"gh",
			"api",
			"--hostname",
			"github.com",
			"--method",
			"GET",
			...args,
			path,
		]);
	}

	private async api<T>(path: string, ...args: string[]): Promise<T> {
		const text = await this.apiText(path, ...args);
		try {
			return JSON.parse(text) as T;
		} catch {
			throw new Error("GitHub returned invalid data");
		}
	}

	summaries(refs: GitHubRef[]): Promise<(GitHubSummary | null)[]> {
		return this.cached("summary", refs, [], ({ ref, item }) => item && itemSummary(ref, item));
	}

	details(refs: GitHubRef[]): Promise<(GitHubDetails | null)[]> {
		return this.cached("details", refs, Object.keys(LISTS) as List[], itemDetails);
	}

	/** One `gh` process for everything that is neither cached nor already on its way. */
	private cached<T>(
		prefix: string,
		refs: GitHubRef[],
		lists: List[],
		read: (loaded: Loading) => T | null | undefined,
	): Promise<(T | null)[]> {
		const missing = new Map<string, GitHubRef>();
		const found = refs.map((ref) => {
			const key = `${prefix}:${itemPath(ref)}`;
			const cached = this.cache.get(key);
			if (cached && cached.expires > Date.now()) return () => cached.value;
			if (!this.inFlight.has(key)) missing.set(key, ref);
			return () => this.inFlight.get(key);
		});
		if (missing.size) {
			const batch = this.loadBatch([...missing.values()], lists);
			for (const [key, ref] of missing) {
				const request = batch
					.then((loaded) => read(loaded.get(ref)!) ?? null)
					.catch(() => null)
					.then((value) => {
						this.inFlight.delete(key);
						this.cache.delete(key);
						this.cache.set(key, { value, expires: Date.now() + TTL });
						if (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value!);
						return value;
					});
				this.inFlight.set(key, request);
			}
		}
		return Promise.all(found.map((value) => value() as T | null | Promise<T | null>));
	}

	/** Holds only the items that were read to their last page. */
	private async loadBatch(refs: GitHubRef[], lists: List[]): Promise<Map<GitHubRef, Loading>> {
		const loaded = new Map<GitHubRef, Loading>();
		let loading = refs.map(
			(ref): Loading => ({
				ref,
				next: new Map(ref.kind === "pull" ? lists.map((list) => [list, undefined]) : []),
				reviews: [],
				unresolved: 0,
				contexts: [],
			}),
		);
		while (loading.length) {
			const query = `query { ${loading.map(itemQuery).join("\n")} }`;
			const result = await this.command(
				["gh", "api", "--hostname", "github.com", "-f", `query=${query}`, "graphql"],
				{ allowFailure: true },
			)
				.then((text) => JSON.parse(text) as BatchResult)
				.catch((): BatchResult => ({}));
			const failed = new Set(
				// Threads are extra. Without the checks or reviews the item would look better than it is.
				result.errors
					?.filter(({ path }) => path?.[2] !== "reviewThreads")
					.map(({ path }) => path?.[0]),
			);
			loading = loading.filter((entry, index) => {
				const item = result.data?.[`r${index}`]?.item;
				if (!item || failed.has(`r${index}`) || failed.has(undefined)) return false;
				entry.item ??= item;
				entry.reviews.push(...(item.reviews?.nodes ?? []));
				entry.contexts.push(...(item.statusCheckRollup?.contexts.nodes ?? []));
				entry.unresolved +=
					item.reviewThreads?.nodes.filter((t) => t?.isResolved === false).length ?? 0;
				const pages = { ...item, contexts: item.statusCheckRollup?.contexts };
				entry.next = new Map(
					[...entry.next.keys()].flatMap((list) => {
						const info = pages[list]?.pageInfo;
						return info?.hasNextPage ? [[list, info.endCursor] as const] : [];
					}),
				);
				if (!entry.next.size) loaded.set(entry.ref, entry);
				return entry.next.size > 0;
			});
		}
		return loaded;
	}

	async suggest(cwd: string): Promise<GitHubSummary | null> {
		try {
			const git = (...args: string[]) => this.command(["git", ...args], { cwd });
			const branch = (await git("symbolic-ref", "--quiet", "--short", "HEAD")).trim();
			if (!branch) return null;
			const upstream = (
				await git("for-each-ref", "--format=%(upstream:remotename)", "--", `refs/heads/${branch}`)
			).trim();
			const names = (await git("remote")).trim().split("\n").filter(Boolean);
			if (names.length > 4) return null;
			const remotes = new Map<string, GitHubRef>();
			let tracked: GitHubRef | undefined;
			for (const name of names) {
				const remote = remoteRepo((await git("remote", "get-url", "--", name)).trim());
				if (remote) remotes.set(`${remote.owner}/${remote.repo}`, remote);
				if (name === upstream) tracked = remote;
			}
			if (upstream && !tracked) return null;
			const sources = tracked
				? new Set([`${tracked.owner}/${tracked.repo}`])
				: new Set(remotes.keys());
			const owners = new Set([...sources].map((source) => source.split("/")[0]));
			const matches = new Map<string, GitHubSummary>();
			for (const base of remotes.values()) {
				for (const owner of owners) {
					const query = new URLSearchParams({
						state: "open",
						head: `${owner}:${branch}`,
						per_page: "100",
					});
					const pulls = await this.api<Metadata[][]>(
						`${repoPath(base)}/pulls?${query}`,
						"--paginate",
						"--slurp",
					);
					for (const pull of pulls.flat()) {
						const source = pull.head?.repo?.full_name?.toLowerCase();
						if (
							pull.state !== "open" ||
							pull.head?.ref !== branch ||
							!source ||
							!sources.has(source)
						)
							continue;
						const ref = GitHubRefSchema.parse({ ...base, number: pull.number });
						const summary = asSummary(ref, pull);
						if (!summary) return null;
						matches.set(itemPath(ref), summary);
						if (matches.size > 1) return null;
					}
				}
			}
			return matches.values().next().value ?? null;
		} catch {
			return null;
		}
	}

	private async checks(ref: GitHubRef, sha: string) {
		const path = `${repoPath(ref)}/commits/${sha}`;
		const [runs, statuses] = await Promise.all([
			this.api<{ check_runs: { name: string; status: string; conclusion: string | null }[] }[]>(
				`${path}/check-runs?per_page=100`,
				"--paginate",
				"--slurp",
			),
			this.api<{
				total_count: number;
				state: string;
				statuses?: { context: string; state: string }[];
			}>(`${path}/status`),
		]);
		return {
			runs: runs.flatMap((page) =>
				page.check_runs.map(({ name, status, conclusion }) => ({ name, status, conclusion })),
			),
			legacy: {
				total_count: statuses.total_count,
				state: statuses.state,
				statuses: statuses.statuses ?? [],
			},
		};
	}

	async inspect(ref: GitHubRef, include?: "diff" | "failed_logs"): Promise<unknown> {
		const path = itemPath(ref);
		const data = await this.api<Metadata>(path);
		const summary = asSummary(ref, data);
		if (!summary) throw new Error("GitHub metadata is unavailable");
		const item = {
			...summary,
			body: data.body == null ? null : excerpt(data.body, 12_000),
			url: gitHubRefUrl(ref),
		};
		if (ref.kind !== "pull") return item;
		const sha = headSha(data);
		const [files, reviews, checks, decision, comments, threads] = await Promise.all([
			this.api<{ filename: string; status: string; additions: number; deletions: number }[]>(
				`${path}/files?per_page=100`,
			),
			this.api<{ user?: { login: string }; state: string; body: string }[]>(
				`${path}/reviews?per_page=100`,
			),
			this.checks(ref, sha),
			this.command([
				"gh",
				"pr",
				"view",
				String(ref.number),
				"--repo",
				`github.com/${ref.owner}/${ref.repo}`,
				"--json",
				"reviewDecision",
			])
				.then((value) => (JSON.parse(value) as { reviewDecision?: string }).reviewDecision || null)
				.catch(() => null),
			this.api<
				{ user?: { login: string }; body: string; path: string; line?: number; html_url?: string }[]
			>(`${path}/comments?per_page=30`).catch(() => null),
			this.unresolvedThreads(ref).catch(() => null),
		]);
		const details =
			include === "diff"
				? {
						diff: excerpt(
							await this.apiText(path, "-H", "Accept: application/vnd.github.diff"),
							24_000,
						),
					}
				: include === "failed_logs"
					? { failedLogs: await this.failedLogs(ref, sha) }
					: {};
		return {
			...item,
			sha,
			head: data.head?.ref,
			base: data.base?.ref,
			checks,
			files: files.map(({ filename, status, additions, deletions }) => ({
				filename,
				status,
				additions,
				deletions,
			})),
			reviewDecision: decision,
			reviews: reviews.map(({ user, state, body }) => ({
				author: user?.login,
				state,
				body: body && excerpt(body, 1000),
			})),
			reviewComments:
				comments?.slice(0, 30).map(({ user, body, path, line, html_url }) => ({
					author: user?.login,
					body: excerpt(body, 1000),
					path,
					line,
					url: html_url,
				})) ?? null,
			unresolvedThreads:
				threads?.map(({ isOutdated, path, line, comments }) => ({
					path,
					line,
					...(isOutdated ? { outdated: true } : {}),
					comments: comments.nodes.map(({ author, body, url }) => ({
						author: author?.login,
						body: excerpt(body, 1000),
						url,
					})),
				})) ?? null,
			...(files.length === 100 ? { fileListMayBeTruncated: true } : {}),
			...(reviews.length === 100 ? { reviewListMayBeTruncated: true } : {}),
			...details,
		};
	}

	private async unresolvedThreads(ref: GitHubRef): Promise<Thread[]> {
		const text = await this.command([
			"gh",
			"api",
			"--hostname",
			"github.com",
			"-f",
			`query=${THREADS_QUERY}`,
			"-F",
			`owner=${ref.owner}`,
			"-F",
			`repo=${ref.repo}`,
			"-F",
			`number=${ref.number}`,
			"graphql",
		]);
		const data = JSON.parse(text) as {
			data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: Thread[] } } } };
		};
		return (data.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []).filter(
			(thread) => !thread.isResolved,
		);
	}

	private async failedLogs(ref: GitHubRef, sha: string) {
		const { workflow_runs } = await this.api<{ workflow_runs: Run[] }>(
			`${repoPath(ref)}/actions/runs?head_sha=${sha}&per_page=100`,
		);
		const failed = workflow_runs.filter((run) => run.conclusion === "failure").slice(0, 3);
		return Promise.all(
			failed.map(async (run) => {
				if (!validId(run.id) || !validId(run.run_attempt))
					throw new Error("GitHub run identity is unavailable");
				const log = await this.command([
					"gh",
					"run",
					"view",
					String(run.id),
					"--repo",
					`github.com/${ref.owner}/${ref.repo}`,
					"--attempt",
					String(run.run_attempt),
					"--log-failed",
				]);
				return { runId: run.id, attempt: run.run_attempt, log: excerpt(log, 12_000, true) };
			}),
		);
	}

	async prepareWatch(
		url: string,
	): Promise<{ target: GitHubWatchTarget; url: string; label: string }> {
		const ref = parseGitHubRef(url);
		if (
			ref?.kind === "pull" &&
			/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+\/?(?:[?#].*)?$/i.test(url)
		) {
			const data = await this.api<Metadata>(itemPath(ref));
			return {
				target: { kind: "pull", ref, sha: headSha(data) },
				url: gitHubRefUrl(ref),
				label: `${ref.owner}/${ref.repo}#${ref.number}`,
			};
		}
		const match =
			/^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\/actions\/runs\/([1-9][0-9]*)(?:\/attempts\/([1-9][0-9]*))?\/?(?:[?#][^\s\\]*)?$/i.exec(
				url,
			);
		const repo = match && parseGitHubRef(`https://github.com/${match[1]}/${match[2]}/pull/1`);
		const runId = Number(match?.[3]);
		const attempt = match?.[4] === undefined ? undefined : Number(match[4]);
		if (!repo || !validId(runId) || (attempt !== undefined && !validId(attempt)))
			throw new Error("Expected a github.com pull request or Actions run URL");
		const { owner, repo: name } = repo;
		const path = `${repoPath(repo)}/actions/runs/${runId}`;
		const data = await this.api<Run>(attempt === undefined ? path : `${path}/attempts/${attempt}`);
		if (
			data.id !== runId ||
			!validId(data.run_attempt) ||
			(attempt !== undefined && attempt !== data.run_attempt)
		)
			throw new Error("GitHub run attempt is unavailable");
		return {
			target: { kind: "run", owner, repo: name, runId, attempt: data.run_attempt },
			url: `https://github.com/${owner}/${name}/actions/runs/${runId}/attempts/${data.run_attempt}`,
			label: `${owner}/${name} ${data.name ?? "Run"} #${runId}${data.run_attempt > 1 ? ` (attempt ${data.run_attempt})` : ""}`,
		};
	}

	async poll(target: GitHubWatchTarget): Promise<WatchResult> {
		if (target.kind === "run") {
			if (!validId(target.runId) || !validId(target.attempt))
				throw new Error("Invalid GitHub run target");
			const run = await this.api<Run>(
				`${repoPath(target)}/actions/runs/${target.runId}/attempts/${target.attempt}`,
			);
			if (run.id !== target.runId || run.run_attempt !== target.attempt || !run.status)
				throw new Error("GitHub run attempt is unavailable");
			return { status: run.status === "completed" ? conclusion(run.conclusion) : "pending" };
		}
		const path = itemPath(target.ref);
		const sha = headSha({ head: { sha: target.sha } });
		if (target.ref.kind !== "pull") throw new Error("Invalid GitHub pull target");
		const superseded = {
			status: "superseded" as const,
			detail: `PR head moved from ${sha.slice(0, 7)}.`,
		};
		if (headSha(await this.api<Metadata>(path)) !== sha) return superseded;
		const { runs, legacy } = await this.checks(target.ref, sha);
		if (headSha(await this.api<Metadata>(path)) !== sha) return superseded;
		const statuses = runs.map((check) =>
			check.status === "completed" ? conclusion(check.conclusion) : "pending",
		);
		if (!Number.isSafeInteger(legacy.total_count) || legacy.total_count < 0)
			throw new Error("GitHub returned invalid status data");
		if (legacy.total_count > 0) {
			switch (legacy.state) {
				case "success":
					statuses.push("passed");
					break;
				case "failure":
				case "error":
					statuses.push("failed");
					break;
				case "pending":
					statuses.push("pending");
					break;
				default:
					throw new Error("GitHub returned an unknown commit status");
			}
		}
		if (!statuses.length) return { status: "pending" };
		const status =
			(["pending", "failed", "cancelled", "passed"] as const).find((state) =>
				statuses.includes(state),
			) ?? "neutral";
		return status === "pending"
			? { status }
			: { status, detail: `Observed checks for ${sha.slice(0, 7)} finished.` };
	}
}

function validId(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0;
}
