import { expect, test } from "bun:test";
import type { GitHubDetails } from "@mica/protocol";
import { useStore } from "../store";
import { actionPrompt, githubGroup, parseGitHubDrop, runGitHubAction } from "./github-interactions";

const pull: GitHubDetails = {
	owner: "acme",
	repo: "app",
	kind: "pull",
	number: 7,
	title: "Fix tests",
	state: "open",
	author: null,
};

test("failure takes precedence over approval and merged work stays merged", () => {
	const item: GitHubDetails = {
		...pull,
		review: { state: "approved" },
		checks: [{ name: "CI", bucket: "fail" }],
	};
	expect(githubGroup(item)).toBe("CI failing");
	expect(githubGroup({ ...item, state: "merged" })).toBe("Merged");
	expect(githubGroup({ ...item, checks: [{ name: "CI", bucket: "pass" }] })).toBe("Ready to merge");
	expect(githubGroup(pull)).toBe("Waiting on review");
	expect(githubGroup({ ...pull, kind: "issues" })).toBeUndefined();
});

test("actions name the PR and the evidence to read", () => {
	expect(actionPrompt(pull, "ci")).toBe(
		"CI is failing on acme/app#7. Read the failed logs with github_pr, fix the cause and push.",
	);
	expect(actionPrompt(pull, "review")).toBe(
		"Address the review on acme/app#7: read the reviews and unresolved review threads with github_pr, make the requested changes and push.",
	);
});

test("actions queue in the owning session and start a CI watch", async () => {
	const previous = useStore.getState();
	const calls: unknown[] = [];
	useStore.setState({
		selectedSessionId: "current",
		activity: { owner: true },
		githubWatches: {},
		followUp: async (...args) => {
			calls.push(args);
		},
		sendPrompt: async () => {
			throw new Error("Should queue instead");
		},
		client: {
			send: async (command: unknown) => {
				calls.push(command);
				return { watches: [] };
			},
		} as typeof previous.client,
	});
	try {
		await runGitHubAction(pull, "owner", "ci");
		expect(calls).toEqual([
			[actionPrompt(pull, "ci"), [], [], "owner"],
			{
				command: "githubStartWatch",
				sessionId: "owner",
				url: "https://github.com/acme/app/pull/7",
			},
		]);
	} finally {
		useStore.setState(previous);
	}
});

test("drop parsing accepts internal refs and external URL formats, but not lookalike hosts", () => {
	const url = "https://github.com/acme/app/pull/7";
	for (const type of ["application/x-mica-github-ref", "text/uri-list", "text/plain"]) {
		expect(
			parseGitHubDrop({ getData: (key) => (key === type ? `# comment\r\n${url}` : "") }),
		).toEqual({ owner: "acme", repo: "app", kind: "pull", number: 7 });
	}
	expect(
		parseGitHubDrop({ getData: () => "https://github.com.example/acme/app/pull/7" }),
	).toBeUndefined();
});
