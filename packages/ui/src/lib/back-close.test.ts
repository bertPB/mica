import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("back pops a stacked layer one level at a time, and Escape stays with the layer", async () => {
	// A phone: the primary pointer cannot hover, which is when back gets watchers.
	const context = await suite.browser.newContext({ hasTouch: true, isMobile: true });
	const page = await context.newPage();
	try {
		// Android's back closes the newest watcher; nothing on a desktop can send it.
		await page.addInitScript(() => {
			const watchers: { alive: boolean; onclose: (() => void) | null }[] = [];
			Object.assign(window, {
				CloseWatcher: class {
					alive = true;
					onclose: (() => void) | null = null;
					constructor() {
						watchers.push(this);
					}
					destroy() {
						this.alive = false;
					}
				},
				back: () => {
					const newest = watchers.filter((watcher) => watcher.alive).at(-1);
					if (!newest) return;
					newest.alive = false;
					newest.onclose?.();
				},
				liveWatchers: () => watchers.filter((watcher) => watcher.alive).length,
			});
		});
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const hookUrl = "/src/lib/back-close.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { useBackClose } = await import(hookUrl);
			// Like a stack of helper records in one modal: each close pops a level, and the
			// layer's own Escape handler pops one and stops the key, as `Modal` does.
			function Stack() {
				const [depth, setDepth] = React.useState(3);
				useBackClose(depth > 0, () => setDepth((current: number) => current - 1));
				React.useEffect(() => {
					const onKey = (event: KeyboardEvent) => {
						if (event.key !== "Escape") return;
						event.stopImmediatePropagation();
						setDepth((current: number) => current - 1);
					};
					document.addEventListener("keydown", onKey);
					return () => document.removeEventListener("keydown", onKey);
				}, []);
				return React.createElement("output", null, String(depth));
			}
			createRoot(document.getElementById("root")).render(React.createElement(Stack));
		});
		const depth = () => page.locator("output").textContent();
		const live = () =>
			page.evaluate(() => (window as unknown as { liveWatchers(): number }).liveWatchers());
		await page.waitForFunction(() => document.querySelector("output")?.textContent === "3");
		expect(await live()).toBe(1);

		await page.evaluate(() => (window as unknown as { back(): void }).back());
		await page.waitForFunction(() => document.querySelector("output")?.textContent === "2");
		expect(await live()).toBe(1);

		// Chrome sends Escape's close request to the newest watcher once the key has been
		// dispatched, in the same task. The layer's own handler pops exactly one level.
		await page.evaluate(() => {
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			(window as unknown as { back(): void }).back();
		});
		await page.waitForFunction(() => document.querySelector("output")?.textContent === "1");
		await page.waitForTimeout(100);
		expect(await depth()).toBe("1");
		expect(await live()).toBe(1);

		await page.evaluate(() => (window as unknown as { back(): void }).back());
		await page.waitForFunction(() => document.querySelector("output")?.textContent === "0");
		expect(await live()).toBe(0);
	} finally {
		await context.close();
	}
}, 60_000);
