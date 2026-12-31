import { expect, test } from "bun:test";
import { GitHubClient } from "./client.ts";
import { type GitHubIntegration, githubToolsFor } from "./tools.ts";

test("a repository the server's login cannot read is not watched, and the agent is told what to do", async () => {
	let registered = false;
	const watch = githubToolsFor(
		{
			client: new GitHubClient(async () => {
				throw new Error("gh: Not Found (HTTP 404)");
			}),
			watches: { register: async () => (registered = true) },
			setLink: async () => [],
		} as unknown as GitHubIntegration,
		"s1",
	).find(({ name }) => name === "github_watch");
	const url = "https://github.com/someone/private/actions/runs/12";
	await expect(watch?.execute({ url }, new AbortController().signal)).rejects.toThrow(
		"run `gh run watch <run id> --exit-status` with start_job instead",
	);
	expect(registered).toBe(false);
});
