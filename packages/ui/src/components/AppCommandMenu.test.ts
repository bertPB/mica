import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";
import { formatShortcut, matchesAppCommand } from "./AppCommandMenu.tsx";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("app command matching and platform shortcuts", () => {
	expect(matchesAppCommand("Next session needing attention", "session att")).toBe(true);
	expect(matchesAppCommand("New session", "files")).toBe(false);
	expect(formatShortcut("Mod+Alt+Shift+↑", true)).toBe("⌘ ⌥ ⇧ ↑");
	expect(formatShortcut("Mod+Alt+Shift+↑", false)).toBe("Ctrl+Alt+Shift+↑");
});

test("app command menu filters, skips disabled actions, runs and closes", async () => {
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
				chosen: "",
				menuClosed: false,
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const componentUrl = "/src/components/AppCommandMenu.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { AppCommandMenu } = await import(componentUrl);
			const state = window as unknown as { chosen: string; menuClosed: boolean };
			createRoot(document.getElementById("root")).render(
				React.createElement(AppCommandMenu, {
					commands: [
						{
							label: "New session",
							run: () => {
								state.chosen = "new";
							},
						},
						{
							label: "Unavailable session",
							disabled: true,
							run: () => {
								state.chosen = "disabled";
							},
						},
						{
							label: "Next session",
							run: () => {
								state.chosen = "next";
							},
						},
					],
					onClose: () => {
						state.menuClosed = true;
					},
				}),
			);
		});
		const filter = page.getByRole("textbox", { name: "Filter app commands" });
		await filter.fill("session");
		await filter.press("ArrowDown");
		await filter.press("Enter");
		expect(await page.evaluate(() => (window as unknown as { chosen: string }).chosen)).toBe(
			"next",
		);
		expect(
			await page.evaluate(() => (window as unknown as { menuClosed: boolean }).menuClosed),
		).toBe(true);
		expect(await page.getByRole("heading", { name: "Composer and row shortcuts" }).count()).toBe(1);
	} finally {
		await page.close();
	}
}, 60_000);
