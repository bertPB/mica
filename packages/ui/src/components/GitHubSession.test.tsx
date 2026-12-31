import { expect, test } from "bun:test";
import { type GitHubWatch, parseGitHubRef } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { createGitHubSummaryCache } from "../lib/github-cache.ts";
import { ActiveWork } from "./ActiveWork.tsx";
import { GitHubLink } from "./GitHubSession.tsx";
import { Markdown } from "./Markdown.tsx";
import { WatchRow } from "./WatchRow.tsx";

const pull = "https://github.com/Acme/Tools/pull/14/files#changes";
const issue = "https://github.com/acme/tools/issues/31";

test("transcript Markdown preserves authored links, compacts bare URLs, and has an offline fallback", () => {
	const text = `[Read **the patch**](${pull}) or ${issue}.`;
	const html = renderToStaticMarkup(<Markdown githubLinks text={text} />);
	expect(html).toContain(`href="${pull}"`);
	expect(html).toContain("Read <strong>the patch</strong>");
	expect(html).toContain("acme/tools#14");
	expect(html).toContain(`href="${issue}"`);
	expect(html).toContain("acme/tools#31");
	expect(html).not.toContain(`>${issue}<`);
	expect(renderToStaticMarkup(<Markdown text={text} />)).not.toContain("github-ref");
});

test("known lifecycle and title render without replacing the original href", () => {
	const html = renderToStaticMarkup(
		<GitHubLink
			href={pull}
			summary={{ ...parseGitHubRef(pull)!, title: "Ship it", state: "merged" }}
		/>,
	);
	expect(html).toContain(`href="${pull}"`);
	expect(html).toContain("Ship it");
	expect(html).toContain(`data-state="merged"`);
});

test("summary requests batch canonical references and do not cross caches", async () => {
	const batches: number[][] = [];
	const get = createGitHubSummaryCache(async (refs) => {
		batches.push(refs.map((ref) => ref.number));
		return [{ ...refs[0]!, title: "Private title", state: "draft" }];
	});
	const one = get(parseGitHubRef(pull)!);
	expect(get(parseGitHubRef("https://github.com/acme/tools/pull/14")!)).toBe(one);
	expect(await get(parseGitHubRef(issue)!)).toBeUndefined();
	expect((await one)?.title).toBe("Private title");
	expect(batches).toEqual([[14, 31]]);
	const refreshedIssue = get(parseGitHubRef(issue)!);
	const refreshedPull = get(parseGitHubRef(pull)!);
	expect(refreshedPull).not.toBe(one);
	expect((await refreshedIssue)?.number).toBe(31);
	await refreshedPull;
	expect(batches).toEqual([
		[14, 31],
		[31, 14],
	]);
	const other = createGitHubSummaryCache(async () => []);
	expect(await other(parseGitHubRef(pull)!)).toBeUndefined();
});

test("CI-only Active Work offers Stop for pending or queued watches, not started deliveries", () => {
	const html = renderToStaticMarkup(
		<ActiveWork
			sessionId="test"
			runs={[]}
			watches={[
				{ id: "p", url: pull, label: "Build", status: "pending", createdAt: 1 },
				{
					id: "c",
					url: pull,
					label: "Lint",
					status: "failed",
					detail: "Lint failed",
					createdAt: 0,
				},
				{ id: "q", url: pull, label: "Tests", status: "passed", delivery: "queued", createdAt: 0 },
				{
					id: "s",
					url: pull,
					label: "Deploy",
					status: "passed",
					delivery: "started",
					createdAt: 0,
				},
			]}
		/>,
	);
	expect(html).toContain("Build");
	expect(html).toContain("Lint failed");
	expect(html.match(/Follow-up queued/g)).toHaveLength(1);
	expect(html.match(/<button\b[^>]*aria-label="Stop watching"/g)).toHaveLength(2);
	expect(html).not.toContain("Wake");
});

const watchRow = (watch: GitHubWatch, now = 0) =>
	renderToStaticMarkup(
		<WatchRow sessionId="test" watch={watch} now={now} onOpenJob={() => {}} onDismiss={() => {}} />,
	);
const job = { id: "j", job: true as const, command: "bun test", label: "baseline", createdAt: 0 };

test("a running job's row stops the job, and a finished one has nothing to stop", () => {
	expect(watchRow({ ...job, status: "pending" })).toContain('aria-label="Stop job"');
	expect(watchRow({ ...job, status: "passed", delivery: "queued" })).not.toContain("Stop job");
});

test("a job's row shows its time and why it failed, never the JSON written for the agent", () => {
	const detail = (exitCode: number | null, error?: string) =>
		JSON.stringify({ exitCode, elapsedMs: 284_495, error, logPath: "/logs/j.log", output: "" });
	const ended = { ...job, finishedAt: 284_495 };

	expect(watchRow({ ...job, status: "pending" }, 65_000)).toContain("1m 5s");

	const passed = watchRow({ ...ended, status: "passed", detail: detail(0) });
	expect(passed).toContain("4m 44s");
	const stopped = watchRow({ ...ended, status: "stopped", detail: detail(143) });
	const timedOut = watchRow({ ...ended, status: "timed_out", detail: detail(143, "timed out") });
	for (const html of [passed, stopped, timedOut])
		expect(html).not.toMatch(/exitCode|143|\/logs|Exit/);

	const failed = watchRow({ ...ended, status: "failed", detail: detail(1, "exited with code 1") });
	expect(failed).toContain("Exit 1");
	const unstarted = watchRow({ ...ended, status: "failed", detail: detail(null, "no such shell") });
	expect(unstarted).toContain("no such shell");
});

test("a job cut off by a restart says so, without a time that would count the downtime", () => {
	const detail = "The job was cut off by a mica restart; it was not rerun.";
	const html = watchRow({ ...job, status: "failed", detail, finishedAt: 9_000_000 });
	expect(html).toContain("Cut off by a restart");
	expect(html).not.toContain("2h 30m");
});

test("command watch labels are not links and retain Stop", () => {
	const watch = {
		id: "command",
		command: "test -f ready",
		label: "Deployment",
		status: "pending" as const,
		createdAt: 0,
	};
	const row = watchRow(watch);
	expect(row).toContain("Deployment");
	expect(row).not.toContain("href=");
	expect(row).toContain('aria-label="Stop watching"');
	expect(
		renderToStaticMarkup(<ActiveWork sessionId="test" runs={[]} watches={[watch]} />),
	).toContain("<b>Deployment</b>");
});
