import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("file gutter aligns with the first and last highlighted code lines", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const refresh = (await load("/@react-refresh")).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			await load("/src/index.css");
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { FileViewer } = await load("/src/components/FileViewer.tsx");
			createRoot(document.getElementById("root")).render(
				React.createElement(FileViewer, {
					content: {
						kind: "text",
						path: "package.json",
						content: [
							"{",
							...Array.from({ length: 100 }, (_, i) => `  "key${i}": ${i},`),
							'  "last": true',
							"}",
						].join("\n"),
					},
					loading: false,
				}),
			);
		});
		await page.locator(".file-viewer__code-block .line").first().waitFor();
		expect(await page.locator(".code-block__language").count()).toBe(0);
		const offsets = await page.evaluate(() => {
			const gutter = document.querySelectorAll(".file-viewer__line-numbers li");
			const code = document.querySelectorAll(".file-viewer__code-block .line");
			return [0, code.length - 1].map((index) => {
				const number = gutter.item(index);
				const line = code.item(index);
				if (!number || !line) throw new Error(`Missing line ${index + 1}`);
				const range = document.createRange();
				range.selectNodeContents(number);
				return range.getBoundingClientRect().top - line.getBoundingClientRect().top;
			});
		});
		for (const offset of offsets) expect(Math.abs(offset)).toBeLessThan(1);
	} finally {
		await page.close();
	}
}, 60_000);
