import { expect, test } from "bun:test";
import { GitHubClient } from "./client";

const ref = { owner: "acme", repo: "app", kind: "pull", number: 7 } as const;
const sha = "a".repeat(40);
const pull = {
	number: 7,
	title: "Feature",
	state: "open",
	body: "Description",
	head: { sha, ref: "topic", repo: { full_name: "acme/app" } },
};

function fake(handler: (endpoint: string, argv: string[]) => unknown) {
	return new GitHubClient(async (argv) => JSON.stringify(await handler(argv.at(-1)!, argv)));
}

const page = (nodes: unknown[], endCursor?: string) => ({
	nodes,
	pageInfo: { hasNextPage: endCursor !== undefined, endCursor },
});
const user = (login: string, __typename = "User") => ({ login, __typename });
const review = (login: string, state: string) => ({ state, author: user(login) });
const run = (name: string, conclusion: string | null, status = "COMPLETED") => ({
	__typename: "CheckRun",
	name,
	status,
	conclusion,
});
const item = {
	title: "Feature",
	state: "OPEN",
	isDraft: false,
	author: user("author"),
	headRefName: "topic",
	baseRefName: "main",
	additions: 4,
	deletions: 2,
	reviews: page([]),
	reviewThreads: page([]),
	statusCheckRollup: null as unknown,
};

/** Answers each alias of a query from the number it asks for, and records the queries. */
function graphql(answer: (number: number, part: string) => unknown, errors: unknown[] = []) {
	const queries: string[] = [];
	const client = new GitHubClient(async (argv, options) => {
		expect(argv.slice(0, 5)).toEqual(["gh", "api", "--hostname", "github.com", "-f"]);
		expect(options.allowFailure).toBe(true);
		const query = argv[5]!;
		queries.push(query);
		const data = Object.fromEntries(
			query
				.split("\n")
				.map((part, index) => [
					`r${index}`,
					{ item: answer(Number(/\(number: (\d+)\)/.exec(part)![1]), part) },
				]),
		);
		return JSON.stringify({ data, errors });
	});
	return { client, queries };
}
const refs = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ ...ref, number: i + 1 }));

test("30 refs cost one process, are shared while in flight and then come from the cache", async () => {
	const { client, queries } = graphql(() => ({ ...item, isDraft: true }));
	const [first, second] = await Promise.all([client.details(refs(30)), client.details(refs(30))]);
	expect(first).toHaveLength(30);
	expect(first[6]).toMatchObject({ ...ref, title: "Feature", state: "draft", author: "author" });
	expect(second).toEqual(first);
	expect(await client.details(refs(30))).toEqual(first);
	expect(queries).toHaveLength(1);
	await client.details(refs(31));
	expect(queries).toHaveLength(2);
	expect(queries[1]).not.toContain("(number: 30)");

	expect((await client.summaries(refs(30)))[6]).toEqual({
		...ref,
		title: "Feature",
		state: "draft",
	});
	expect(queries).toHaveLength(3);
	expect(queries[2]).not.toContain("reviews");
});

test("a ref that fails leaves the others intact", async () => {
	const { client } = graphql(
		(number) =>
			number === 2 ? null : number === 4 ? { ...item, reviewThreads: page([null]) } : item,
		[
			{ type: "NOT_FOUND", path: ["r1", "item"] },
			{ type: "FORBIDDEN", path: ["r2", "item", "statusCheckRollup"] },
			{ type: "FORBIDDEN", path: ["r3", "item", "reviewThreads"] },
		],
	);
	const loaded = await client.details(refs(5));
	expect(loaded.map((entry) => entry?.number)).toEqual([1, undefined, undefined, 4, 5]);

	const broken = new GitHubClient(async () => {
		throw new Error("secret");
	});
	expect(await broken.details(refs(2))).toEqual([null, null]);
});

test("details report checks, the latest decisive review and unresolved threads", async () => {
	const answers: Record<number, unknown> = {
		1: {
			...item,
			reviews: page([review("reviewer", "CHANGES_REQUESTED"), review("reviewer", "APPROVED")]),
			reviewThreads: page([{ isResolved: false }, { isResolved: true }, { isResolved: false }]),
			statusCheckRollup: {
				contexts: page([
					run("tests", "FAILURE"),
					run("lint", "SUCCESS"),
					run("docs", "SKIPPED"),
					run("old", "CANCELLED"),
					run("build", null, "IN_PROGRESS"),
					{ __typename: "StatusContext", context: "deploy", state: "PENDING" },
					{ __typename: "StatusContext", context: "cla", state: "ERROR" },
				]),
			},
		},
		2: {
			...item,
			state: "MERGED",
			author: user("dependabot", "Bot"),
			reviews: page([
				review("first", "CHANGES_REQUESTED"),
				review("second", "APPROVED"),
				{ state: "APPROVED", author: null },
			]),
		},
		3: { ...item, author: null, reviews: page([review("first", "DISMISSED")]) },
		4: { ...item, statusCheckRollup: { contexts: page([run("tests", "NEW_KIND")]) } },
	};
	const { client } = graphql((number) => answers[number]);
	const [first, merged, pending, unknown] = await client.details(refs(4));
	expect(first).toEqual({
		...ref,
		number: 1,
		title: "Feature",
		state: "open",
		author: "author",
		head: "topic",
		base: "main",
		additions: 4,
		deletions: 2,
		checks: [
			{ name: "tests", bucket: "fail" },
			{ name: "lint", bucket: "pass" },
			{ name: "docs", bucket: "skipping" },
			{ name: "old", bucket: "cancel" },
			{ name: "build", bucket: "pending" },
			{ name: "deploy", bucket: "pending" },
			{ name: "cla", bucket: "fail" },
		],
		review: { state: "approved", by: "reviewer", unresolved: 2 },
	});
	expect(merged).toMatchObject({
		state: "merged",
		author: "dependabot[bot]",
		review: { state: "changes_requested", by: "first" },
		checks: [],
	});
	expect(pending).toMatchObject({ author: null, review: { state: "pending" } });
	expect(unknown).toBeNull();
});

test("reads further pages only for the lists that have them", async () => {
	const { client, queries } = graphql((number, part) => {
		if (number === 1) return item;
		if (part.includes('after: "next"'))
			return { statusCheckRollup: { contexts: page([run("last", "FAILURE")]) } };
		return { ...item, statusCheckRollup: { contexts: page([run("first", "SUCCESS")], "next") } };
	});
	const [, second] = await client.details(refs(2));
	expect(second?.checks?.map(({ name }) => name)).toEqual(["first", "last"]);
	expect(queries).toHaveLength(2);
	expect(queries[1]).not.toMatch(/number: 1\)|reviews|reviewThreads|title/);
});

test("issues have an author and a state, also when the number belongs to a pull request", async () => {
	const { client } = graphql((number) => ({
		title: "Bug",
		state: number === 1 ? "CLOSED" : "MERGED",
		author: user("author"),
	}));
	const issue = { ...ref, kind: "issues" as const };
	expect(
		await client.details([
			{ ...issue, number: 1 },
			{ ...issue, number: 2 },
		]),
	).toEqual([
		{ ...issue, number: 1, title: "Bug", state: "closed", author: "author" },
		{ ...issue, number: 2, title: "Bug", state: "closed", author: "author" },
	]);
});

test("suggests only a unique PR from the exact tracked repository and branch", async () => {
	let rows = [
		{ ...pull, number: 8, head: { ...pull.head, repo: { full_name: "acme/other-fork" } } },
	];
	const client = new GitHubClient(async (argv, { cwd }) => {
		if (argv[0] === "git") {
			expect(cwd).toBe("/work");
			switch (argv[1]) {
				case "symbolic-ref":
					return "topic\n";
				case "for-each-ref":
					return "origin\n";
				case "remote":
					return argv.length === 2
						? "origin\nupstream\n"
						: argv.at(-1) === "origin"
							? "git@github.com:acme/app.git\n"
							: "https://github.com/base/app.git\n";
			}
		}
		return JSON.stringify([argv.at(-1)?.startsWith("repos/base/app/pulls?") ? rows : []]);
	});
	expect(await client.suggest("/work")).toBeNull();
	rows = [...rows, pull];
	expect(await client.suggest("/work")).toEqual({
		...ref,
		owner: "base",
		title: "Feature",
		state: "open",
	});
	rows = [...rows, { ...pull, number: 9 }];
	expect(await client.suggest("/work")).toBeNull();
});

test("polls pinned PR checks and legacy statuses, distinguishes errors, and detects a new head", async () => {
	let head = sha;
	let legacy = { total_count: 0, state: "pending" };
	let runs: { status: string; conclusion: string }[] = [];
	let unavailable = false;
	const client = fake((endpoint, argv) => {
		expect(argv.slice(0, 6)).toEqual(["gh", "api", "--hostname", "github.com", "--method", "GET"]);
		if (endpoint.endsWith("/pulls/7")) return { ...pull, head: { sha: head } };
		expect(endpoint).toContain(`/commits/${sha}/`);
		if (endpoint.endsWith("/status")) {
			if (unavailable) throw new Error("token=secret");
			return legacy;
		}
		return [{ check_runs: runs }];
	});
	const prepared = await client.prepareWatch("https://github.com/Acme/App/pull/7?x=1");
	expect(prepared).toEqual({
		target: { kind: "pull", ref, sha },
		url: "https://github.com/acme/app/pull/7",
		label: "acme/app#7",
	});
	expect(await client.poll(prepared.target)).toEqual({ status: "pending" });
	runs = [{ status: "completed", conclusion: "success" }];
	expect(await client.poll(prepared.target)).toMatchObject({ status: "passed" });
	legacy = { total_count: 1, state: "failure" };
	runs.push({ status: "in_progress", conclusion: "" });
	expect(await client.poll(prepared.target)).toEqual({ status: "pending" });
	runs.pop();
	expect(await client.poll(prepared.target)).toMatchObject({ status: "failed" });
	unavailable = true;
	await expect(client.poll(prepared.target)).rejects.toThrow("GitHub data request failed");
	head = "b".repeat(40);
	expect(await client.poll(prepared.target)).toMatchObject({ status: "superseded" });
});

test("validates watch URLs and never retargets a run attempt", async () => {
	let attempt = 2;
	const endpoints: string[] = [];
	const client = fake((endpoint) => {
		endpoints.push(endpoint);
		return { id: 42, run_attempt: attempt, status: "completed", conclusion: "cancelled" };
	});
	await expect(
		client.prepareWatch("https://github.com.example/acme/app/actions/runs/42"),
	).rejects.toThrow();
	await expect(
		client.prepareWatch("https://github.com/acme/app/actions/runs/42/attempts/1"),
	).rejects.toThrow();
	const prepared = await client.prepareWatch("https://github.com/acme/app/actions/runs/42");
	expect(prepared.url).toBe("https://github.com/acme/app/actions/runs/42/attempts/2");
	expect(await client.poll(prepared.target)).toEqual({ status: "cancelled" });
	attempt = 3;
	await expect(client.poll(prepared.target)).rejects.toThrow("GitHub run attempt is unavailable");
	expect(endpoints).toEqual(
		[1, undefined, 2, 2].map(
			(id) => `repos/acme/app/actions/runs/42${id ? `/attempts/${id}` : ""}`,
		),
	);
});

test("inspects PR metadata without downloading optional details unless requested", async () => {
	const details: string[] = [];
	const client = new GitHubClient(async (argv) => {
		const endpoint = argv.at(-1)!;
		if (argv[1] === "pr") return JSON.stringify({ reviewDecision: "APPROVED" });
		if (argv.includes("--log-failed")) {
			details.push("logs");
			expect(argv.slice(-3)).toEqual(["--attempt", "2", "--log-failed"]);
			return "Failed step";
		}
		if (argv.includes("Accept: application/vnd.github.diff")) {
			details.push("diff");
			return "+change";
		}
		if (endpoint.endsWith("/pulls/7")) return JSON.stringify(pull);
		if (endpoint.includes("/check-runs?")) return JSON.stringify([{ check_runs: [] }]);
		if (endpoint.endsWith("/status")) return JSON.stringify({ total_count: 0, state: "pending" });
		if (endpoint.includes("/files?"))
			return JSON.stringify([
				{ filename: "index.ts", status: "added", additions: 1, deletions: 0 },
			]);
		if (endpoint.includes("/reviews?"))
			return JSON.stringify([{ state: "APPROVED", body: "", user: { login: "reviewer" } }]);
		if (endpoint.includes(`/actions/runs?head_sha=${sha}`))
			return JSON.stringify({ workflow_runs: [{ id: 42, run_attempt: 2, conclusion: "failure" }] });
		throw new Error("Unexpected endpoint");
	});
	expect(await client.inspect(ref)).toMatchObject({
		body: "Description",
		files: [{ filename: "index.ts" }],
		reviewDecision: "APPROVED",
		reviews: [{ author: "reviewer" }],
		checks: { runs: [] },
	});
	expect(details).toEqual([]);
	expect(await client.inspect(ref, "diff")).toHaveProperty("diff", "+change");
	expect(await client.inspect(ref, "failed_logs")).toHaveProperty("failedLogs", [
		{ runId: 42, attempt: 2, log: "Failed step" },
	]);
	expect(details).toEqual(["diff", "logs"]);
});
