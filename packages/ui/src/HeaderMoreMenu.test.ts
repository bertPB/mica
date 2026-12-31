import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("header menu closes on Escape and outside pointerdown", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: '<div id="root"></div><button id="outside">Pane rail</button>',
			}),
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
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const menuUrl = "/src/components/HeaderMoreMenu.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { HeaderMoreMenu } = await import(menuUrl);
			const noop = () => {};
			function Harness() {
				const [open, setOpen] = React.useState(false);
				return React.createElement(HeaderMoreMenu, {
					open,
					onOpenChange: setOpen,
					title: "Session",
					streaming: false,
					compacting: false,
					gated: false,
					onCompact: noop,
					onCompactWithInstructions: noop,
					onBranch: noop,
					continueOn: [],
					onContinueOn: noop,
					onServices: noop,
					onUsage: noop,
					onToggleGate: noop,
					onRename: noop,
					onDelete: noop,
				});
			}
			createRoot(document.getElementById("root")).render(React.createElement(Harness));
		});
		const trigger = page.getByRole("button", { name: "More session controls" });
		await trigger.click();
		await page.getByRole("menu").waitFor();
		await page.keyboard.press("Escape");
		await page.getByRole("menu").waitFor({ state: "detached" });
		expect(await trigger.getAttribute("aria-expanded")).toBe("false");
		await trigger.click();
		await page.getByRole("menu").waitFor();
		await page.getByRole("button", { name: "Pane rail" }).click();
		await page.getByRole("menu").waitFor({ state: "detached" });
		expect(await trigger.getAttribute("aria-expanded")).toBe("false");
	} finally {
		await page.close();
	}
}, 60_000);

test("phone app bar keeps the title, a GitHub button, Tools and the overflow", async () => {
	const page = await suite.browser.newPage({ viewport: { width: 390, height: 844 } });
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
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const appUrl = "/src/App.tsx";
			const storeUrl = "/src/store.ts";
			const timelineUrl = "/src/lib/timeline.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { App } = await import(appUrl);
			const { useStore } = await import(storeUrl);
			const { emptyTimeline } = await import(timelineUrl);
			localStorage.clear();
			location.hash = "#/s/code-session";
			useStore.setState({
				client: null,
				status: "open",
				sessionsLoaded: true,
				sessions: [
					{
						id: "code-session",
						path: "/code",
						cwd: "/project",
						experience: "code",
						title: "Brio fixes",
						createdAt: 1,
						modifiedAt: 1,
						messageCount: 0,
						sizeBytes: 1,
						githubLinks: [{ owner: "acme", repo: "app", kind: "pull", number: 714 }],
					},
				],
				selectedSessionId: "code-session",
				timelines: { "code-session": emptyTimeline() },
				historyLoaded: { "code-session": true },
				sessionLoadStates: { "code-session": "ready" },
				selectSession: async (id: string) => useStore.setState({ selectedSessionId: id }),
				loadTurnRecords: async () => {},
				listCheckouts: async () => ({ status: "no_repo", cwd: "/project" }),
			});
			createRoot(document.getElementById("root")).render(React.createElement(App));
		});
		const header = page.locator(".chat-shell__header");
		await header.getByText("Brio fixes").waitFor();
		const github = header.getByRole("button", { name: "GitHub links" });
		expect(await github.textContent()).not.toContain("714");
		expect(await header.getByRole("button", { name: "Session stats" }).count()).toBe(0);

		await page.getByRole("button", { name: "Toggle tools" }).click();
		expect(await page.getByText("#714", { exact: true }).count()).toBe(1);
		await page.keyboard.press("Escape");

		await page.getByRole("button", { name: "More session controls" }).click();
		await page.getByRole("button", { name: "Session stats" }).click();
		await page.getByRole("heading", { name: "Session stats" }).waitFor();
	} finally {
		await page.close();
	}
}, 60_000);
