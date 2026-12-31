import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

type Harness = {
	/** What is on the server's disk. A missing file is deleted. */
	disk: Record<string, { text: string; modifiedAt: number }>;
	/** Reads of these paths wait until they are called. */
	held: Record<string, (() => void) | null>;
	filesPane: () => string;
};
declare global {
	interface Window {
		harness: Harness;
	}
}

async function mount() {
	const page = await suite.browser.newPage({ viewport: { width: 900, height: 800 } });
	await page.route(suite.origin, (route) =>
		route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
	);
	await page.goto(suite.origin);
	await page.evaluate(async () => {
		const refresh = (await import("/@react-refresh" as string)).default;
		refresh.injectIntoGlobalHook(window);
		Object.assign(window, {
			$RefreshReg$: () => {},
			$RefreshSig$: () => (type: unknown) => type,
			__vite_plugin_react_preamble_installed__: true,
		});
		const React = (await import("/node_modules/.vite/deps/react.js" as string)).default;
		const { createRoot } = (await import("/node_modules/.vite/deps/react-dom_client.js" as string))
			.default;
		const { ProjectPanel } = await import("/src/components/ProjectPanel.tsx" as string);
		const { useStore } = await import("/src/store.ts" as string);
		const { useFilesStore } = await import("/src/lib/files-store.ts" as string);
		const { CommandError } = await import("/src/lib/client.ts" as string);

		const harness: Harness = {
			disk: {
				"/results/one.txt": { text: "first file", modifiedAt: 1 },
				"/results/two.txt": { text: "second file", modifiedAt: 1 },
			},
			held: {},
			filesPane: () => {
				const { panelOpen, activeRoot, roots, byRoot, content } = useFilesStore.getState();
				return JSON.stringify({ panelOpen, activeRoot, roots, byRoot, content });
			},
		};
		window.harness = harness;
		const send = async ({ command, path = "" }: { command: string; path?: string }) => {
			if (command === "listProjectFiles")
				return {
					uploads: [],
					results: Object.keys(harness.disk).map((path) => ({
						name: path.replace("/results/", ""),
						path,
						kind: "file",
						size: 1,
						modifiedAt: 1,
					})),
				};
			if (path in harness.held)
				await new Promise<void>((resolve) => {
					harness.held[path] = resolve;
				});
			const file = harness.disk[path];
			if (!file) throw new CommandError({ code: "session_not_found", message: "no file" });
			const stat = { path, size: file.text.length, modifiedAt: file.modifiedAt };
			return command === "statFile" ? stat : { kind: "text", content: file.text, ...stat };
		};
		useStore.setState({ client: { send }, status: "open", selectedSessionId: "s1" });
		useFilesStore.setState({
			panelOpen: true,
			roots: [{ label: "repo", path: "/repo" }],
			activeRoot: "/repo",
			byRoot: { "/repo": { selectedPath: "/repo/a.ts", expandedPaths: [], touchedAt: 1 } },
		});
		createRoot(document.getElementById("root")).render(
			React.createElement(ProjectPanel, {
				project: {
					id: "p1",
					name: "Project",
					instructions: "",
					repositories: ["/repo"],
					coordinatorSessionId: "s1",
					createdAt: 1,
					threads: [],
					artifacts: [],
				},
				sessionId: "s1",
				connectionStatus: "open",
				onClose: () => {},
				onSelectSession: () => {},
				onDelete: () => {},
			}),
		);
	});
	await page.getByRole("button", { name: "Files", exact: true }).click();
	return page;
}

test("a file opens in the tab and leaves the Files pane as it was", async () => {
	const page = await mount();
	const before = await page.evaluate(() => window.harness.filesPane());
	await page.evaluate(() => {
		window.harness.held["/results/one.txt"] = null;
	});
	await page.getByRole("button", { name: "one.txt", exact: true }).click();
	await page.waitForFunction(() => window.harness.held["/results/one.txt"]);
	await page.getByRole("button", { name: "Back to files" }).click();
	await page.getByRole("button", { name: "two.txt", exact: true }).click();
	await page.getByText("second file").waitFor();
	// The first read answers after the file it was for has been left.
	await page.evaluate(() => window.harness.held["/results/one.txt"]?.());
	await page.waitForTimeout(100);
	expect(await page.getByText("second file").isVisible()).toBe(true);
	expect(await page.getByText("first file").count()).toBe(0);
	expect(await page.evaluate(() => window.harness.filesPane())).toBe(before);
	await page.close();
});

test("an open file follows a rewrite and says when it is deleted", async () => {
	const page = await mount();
	await page.getByRole("button", { name: "one.txt", exact: true }).click();
	await page.getByText("first file").waitFor();
	await page.evaluate(() => {
		window.harness.disk["/results/one.txt"] = { text: "rewritten", modifiedAt: 2 };
	});
	await page.getByText("rewritten").waitFor({ timeout: 5_000 });
	await page.evaluate(() => {
		delete window.harness.disk["/results/one.txt"];
	});
	await page.getByText("This file was deleted.").waitFor({ timeout: 5_000 });
	await page.getByRole("button", { name: "Back to files" }).click();
	await page.getByRole("button", { name: "one.txt", exact: true }).waitFor({ state: "detached" });
	expect(await page.getByRole("button", { name: "two.txt", exact: true }).isVisible()).toBe(true);
	await page.close();
}, 15_000);
