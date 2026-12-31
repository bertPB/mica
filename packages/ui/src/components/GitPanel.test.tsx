import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { GitFooter } from "./GitPanel.tsx";

const noop = () => {};
function renderSync(
	ahead: number,
	behind: number,
	upstream?: string,
	lastPushRejected = false,
	head: "branch" | "unborn" = "branch",
) {
	return renderToStaticMarkup(
		<GitFooter
			changes={{
				status: "repo",
				cwd: "/repo",
				repoRoot: "/repo",
				branch: "main",
				head,
				upstream,
				ahead,
				behind,
				changes: [],
				truncated: false,
			}}
			message=""
			busy={false}
			writeError={null}
			operationInFlight={null}
			lastPushRejected={lastPushRejected}
			stagedCount={0}
			unstagedCount={0}
			canCommit={false}
			onMessage={noop}
			onCommit={noop}
			onFetch={noop}
			onPull={noop}
			onPush={noop}
			onPublish={noop}
		/>,
	);
}

for (const [name, ahead, behind] of [
	["in sync", 0, 0],
	["behind", 0, 2],
	["ahead", 3, 0],
] as const) {
	test(`upstream branch ${name} keeps all sync actions visible`, () => {
		const html = renderSync(ahead, behind, "origin/main");
		const pull = html.match(/<button[^>]*aria-label="Pull"[^>]*>/)?.[0];
		const push = html
			.match(/<button\b[^>]*>.*?<\/button>/gs)
			?.find((button) => button.includes("Push"));
		expect(html).toContain('aria-label="Fetch"');
		expect(push).toBeDefined();
		expect(pull).toBeDefined();
		expect(pull?.includes('disabled=""')).toBe(behind === 0);
		expect(push?.includes('disabled=""')).toBe(ahead === 0);
		expect(html).toContain(`title="${ahead} ahead of origin/main"`);
		expect(html).toContain(`title="${behind} behind origin/main"`);
	});
}

test("a rejected push leaves Pull usable before a fetch has counted the remote", () => {
	const html = renderSync(1, 0, "origin/main", true);
	const pull = html.match(/<button[^>]*aria-label="Pull"[^>]*>/)?.[0];
	expect(pull?.includes('disabled=""')).toBe(false);
});

test("a branch with no commits says so beside its name, not stitched into it", () => {
	const html = renderSync(0, 0, undefined, false, "unborn");
	expect(html).toContain(">main</span>");
	expect(html).toContain(">No commits yet</span>");
	expect(html).not.toContain("·");
});

test("branch without upstream keeps Fetch and Publish", () => {
	const html = renderSync(0, 0);
	expect(html).toContain('aria-label="Fetch"');
	expect(html).toContain("Publish");
	expect(html).not.toContain('aria-label="Pull"');
	expect(html).not.toContain("Push");
});
