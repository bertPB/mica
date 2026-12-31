import { describe, expect, test } from "bun:test";
import type { GitHubRef } from "@mica/protocol";
import { pullRequestLinker } from "./auto-link.ts";

function harness() {
	const linked: Array<[string, GitHubRef]> = [];
	const observe = pullRequestLinker(async (sessionId, ref) => {
		linked.push([sessionId, ref]);
	});
	const run = (command: string, output: string, toolCallId = "call-1", isError = false) => {
		observe("s1", { type: "tool.start", toolCallId, toolName: "bash", arguments: { command } });
		observe("s1", { type: "tool.end", toolCallId, toolName: "bash", isError, output });
	};
	return { linked, run, observe };
}

describe("pullRequestLinker", () => {
	test("links the pull request gh pr create opened", () => {
		const { linked, run } = harness();
		run(
			'git push -u origin fix && gh pr create --title "Fix" --body x',
			"Creating pull request for fix into main\n\nhttps://github.com/Acme/Bearing/pull/42\n",
		);
		expect(linked).toEqual([["s1", { owner: "acme", repo: "bearing", kind: "pull", number: 42 }]]);
	});

	test("links the existing pull request a repeated create reports", () => {
		const { linked, run } = harness();
		run(
			"gh pr create --fill",
			'a pull request for branch "fix" into branch "main" already exists:\nhttps://github.com/acme/bearing/pull/7',
			"call-1",
			true,
		);
		expect(linked.map(([, ref]) => ref.number)).toEqual([7]);
	});

	test("ignores pull request URLs from any other command", () => {
		const { linked, run } = harness();
		run("gh pr view 42 --json url", "https://github.com/acme/bearing/pull/42");
		run("git push", "remote: https://github.com/acme/bearing/pull/new/fix");
		expect(linked).toEqual([]);
	});

	test("ignores a create that printed no pull request", () => {
		const { linked, run } = harness();
		run("gh pr create --fill", "could not create pull request: no commits", "call-1", true);
		expect(linked).toEqual([]);
	});
});
