import { expect, test } from "bun:test";
import { ClientCommandSchema } from "./commands";
import { GitHubDetailsResultSchema } from "./github";

const ref = { owner: "acme", repo: "app", kind: "pull", number: 1 } as const;

test("GitHub details batches cap refs and preserve missing results", () => {
	const request = { command: "githubDetails", refs: Array(30).fill(ref) };
	expect(ClientCommandSchema.safeParse(request).success).toBe(true);
	expect(ClientCommandSchema.safeParse({ ...request, refs: [...request.refs, ref] }).success).toBe(
		false,
	);
	const item = {
		...ref,
		title: "Fix tests",
		author: "dev",
		state: "open" as const,
		checks: [{ name: "test", bucket: "fail" as const }],
	};
	expect(GitHubDetailsResultSchema.parse({ details: [item, null] }).details).toEqual([item, null]);
});
