import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("filter searches the pane root and choosing a result opens it", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const refreshUrl = "/@react-refresh";
			const refresh = (await import(refreshUrl)).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
				searches: [],
				opened: "",
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const componentUrl = "/src/components/FilePanel.tsx";
			const storeUrl = "/src/store.ts";
			const filesUrl = "/src/lib/files-store.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { FilePanel } = await import(componentUrl);
			const { useStore } = await import(storeUrl);
			const { useFilesStore } = await import(filesUrl);
			const state = window as unknown as { searches: unknown[]; opened: string };
			useStore.setState({
				client: {
					send: async (command: unknown) => {
						state.searches.push(command);
						return { paths: ["src/example.ts"] };
					},
				},
			});
			useFilesStore.setState({
				roots: [{ path: "/project", label: "project" }],
				activeRoot: "/project",
				openFile: async (path: string) => {
					state.opened = path;
				},
			});
			createRoot(document.getElementById("root")).render(React.createElement(FilePanel));
		});
		await page.getByPlaceholder("Filter files").fill("example");
		await page.getByRole("button", { name: "src/example.ts", exact: true }).click();
		expect(await page.evaluate(() => (window as unknown as { opened: string }).opened)).toBe(
			"/project/src/example.ts",
		);
		expect(
			await page.evaluate(() => (window as unknown as { searches: unknown[] }).searches),
		).toEqual([{ command: "searchFiles", cwd: "/project", query: "example" }]);
		await page.getByPlaceholder("Filter files").press("Escape");
		expect(await page.getByPlaceholder("Filter files").inputValue()).toBe("");
	} finally {
		await page.close();
	}
}, 60_000);
