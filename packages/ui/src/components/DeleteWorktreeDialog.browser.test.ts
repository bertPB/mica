import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

type DialogWindow = {
	answerChanges: (paths: string[] | null) => void;
	deleteCalls: boolean[][];
};

async function openDialog() {
	const page = await suite.browser.newPage();
	await page.route(suite.origin, (route) =>
		route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
	);
	await page.goto(suite.origin);
	await page.evaluate(async () => {
		const refreshUrl = "/@react-refresh";
		(await import(refreshUrl)).default.injectIntoGlobalHook(window);
		Object.assign(window, {
			$RefreshReg$: () => {},
			$RefreshSig$: () => (type: unknown) => type,
			__vite_plugin_react_preamble_installed__: true,
		});
		const reactUrl = "/node_modules/.vite/deps/react.js";
		const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
		const componentUrl = "/src/components/DeleteWorktreeDialog.tsx";
		const React = (await import(reactUrl)).default;
		const { createRoot } = (await import(domUrl)).default;
		const { DeleteWorktreeDialog } = await import(componentUrl);
		const deleteCalls: boolean[][] = [];
		const answer = Promise.withResolvers<unknown>();
		Object.assign(window, {
			deleteCalls,
			answerChanges: (paths: string[] | null) =>
				paths === null
					? answer.reject(new Error("could not inspect git changes"))
					: answer.resolve({
							status: "repo",
							upstream: "origin/feature",
							changes: paths.map((path) => ({ path })),
							truncated: false,
						}),
		});
		createRoot(document.getElementById("root")).render(
			React.createElement(DeleteWorktreeDialog, {
				worktree: { name: "feature", path: "/repo/.worktrees/feature", branch: "feature" },
				sessions: [],
				runningSessionIds: new Set(),
				onFetchChanges: () => answer.promise,
				onDelete: async (...args: boolean[]) => {
					deleteCalls.push(args);
					const [branch, , force] = args;
					return branch && !force
						? { status: "not_merged", gitStderr: "not fully merged" }
						: { status: "deleted" };
				},
				onSelectSession: () => {},
				onNewSessionHere: () => {},
				onClose: () => {},
			}),
		);
	});
	const checking = page.getByRole("button", { name: "Checking…" });
	await checking.waitFor();
	return {
		page,
		checking,
		answer: (paths: string[] | null) =>
			page.evaluate((value) => (window as unknown as DialogWindow).answerChanges(value), paths),
		deleteCalls: () => page.evaluate(() => (window as unknown as DialogWindow).deleteCalls),
	};
}

test("does not delete before the changes are known, then asks to discard them", async () => {
	const { page, checking, answer, deleteCalls } = await openDialog();
	try {
		await checking.click();
		expect(await deleteCalls()).toEqual([]);

		await answer(["src/parser.ts", "src/parser.ts", "src/sidebar.ts"]);
		await page.getByText("2 changes", { exact: true }).waitFor();
		await page.getByText("src/parser.ts", { exact: true }).waitFor();
		const remove = page.getByRole("button", { name: "Delete", exact: true });
		expect(await remove.isDisabled()).toBe(true);
		await page.getByText("Discard uncommitted changes", { exact: true }).click();
		await remove.click();
		expect(await deleteCalls()).toEqual([[true, false, false, true]]);
	} finally {
		await page.close();
	}
});

test("keeps focus on Delete and offers the upstream branch of a clean checkout", async () => {
	const { page, answer, deleteCalls } = await openDialog();
	try {
		await answer([]);
		await page.getByText("Upstream branch", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Delete", exact: true }).waitFor();
		await page.keyboard.press("Enter");
		expect(await deleteCalls()).toEqual([[true, false, false, false]]);
	} finally {
		await page.close();
	}
});

test("asks before an unmerged branch goes", async () => {
	const { page, answer, deleteCalls } = await openDialog();
	try {
		await answer([]);
		const remove = page.getByRole("button", { name: "Delete", exact: true });
		await remove.click();
		await page.getByText("not fully merged", { exact: true }).waitFor();
		expect(await remove.isDisabled()).toBe(true);
		await page.getByText("Lose its unmerged commits", { exact: true }).click();
		await remove.click();
		expect(await deleteCalls()).toEqual([
			[true, false, false, false],
			[true, false, true, false],
		]);
	} finally {
		await page.close();
	}
});

test("leaves the decision to the server when the changes cannot be read", async () => {
	const { page, answer, deleteCalls } = await openDialog();
	try {
		await answer(null);
		const error = page.getByText("could not inspect git changes", { exact: true });
		await error.waitFor();
		await page.getByText("Local branch", { exact: true }).click();
		expect(await error.count()).toBe(1);
		await page.getByRole("button", { name: "Delete", exact: true }).click();
		expect(await deleteCalls()).toEqual([[false, false, false, false]]);
	} finally {
		await page.close();
	}
});
