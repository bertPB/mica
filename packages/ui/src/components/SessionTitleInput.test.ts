import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("header rename commits trimmed titles on Enter or blur, cancels on Escape, and shows errors", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({
				contentType: "text/html",
				body: '<div id="root"></div><button id="outside">Outside</button>',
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
			const inputUrl = "/src/components/SessionTitleInput.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { SessionTitleInput } = await import(inputUrl);
			const root = createRoot(document.getElementById("root"));
			let count = 0;
			Object.assign(window, {
				mountRename: () => {
					root.render(
						React.createElement(SessionTitleInput, {
							key: ++count,
							title: "Original",
							onRename: async (title: string) => {
								if (title === "fail") throw new Error("Rename failed");
								document.body.dataset.renamed = title;
							},
							onClose: () => root.render(null),
						}),
					);
				},
			});
		});
		const mount = () =>
			page.evaluate(() => (window as unknown as { mountRename: () => void }).mountRename());
		const input = page.getByRole("textbox", { name: "Rename session" });
		await mount();
		await input.fill("  Enter title  ");
		await input.press("Enter");
		await input.waitFor({ state: "detached" });
		expect(await page.locator("body").getAttribute("data-renamed")).toBe("Enter title");
		await mount();
		await input.fill("Blur title");
		await page.getByRole("button", { name: "Outside" }).click();
		await input.waitFor({ state: "detached" });
		expect(await page.locator("body").getAttribute("data-renamed")).toBe("Blur title");
		await mount();
		await input.fill("Cancelled");
		await input.press("Escape");
		await input.waitFor({ state: "detached" });
		expect(await page.locator("body").getAttribute("data-renamed")).toBe("Blur title");
		await mount();
		await input.fill("fail");
		await input.press("Enter");
		await page.getByText("Rename failed", { exact: true }).waitFor();
		expect(await input.isVisible()).toBe(true);
	} finally {
		await page.close();
	}
}, 60_000);
