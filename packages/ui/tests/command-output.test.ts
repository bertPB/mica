import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("a long command shows its newest lines in one height, until it ends or its step is open", async () => {
	const page = await suite.blankPage();
	const show = (output: string | undefined, running = true) =>
		page.evaluate(([output, running]) => Reflect.get(window, "show")(output, running), [
			output,
			running,
		] as const);
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { LazyMotion, domAnimation } = await load("/node_modules/.vite/deps/motion_react.js");
			const { TurnFold } = await load("/src/components/TurnFold.tsx");
			await load("/src/index.css");
			const root = createRoot(document.getElementById("root"));
			const part = {
				type: "toolCall",
				id: "c",
				name: "powershell",
				arguments: { description: "Waiting for the checks", command: "gh pr checks" },
			};
			const calls = [{ message: { id: "m", timestamp: 1, content: [part] }, part }];
			Reflect.set(window, "show", (text: string | undefined, running: boolean) => {
				const activity = {
					toolCallId: "c",
					toolName: "powershell",
					arguments: part.arguments,
					status: running ? "running" : "ok",
					startedAt: 1,
					partialResult: { content: [{ type: "text", text }] },
					...(running ? {} : { output: text }),
				};
				root.render(
					React.createElement(
						LazyMotion,
						{ features: domAnimation },
						React.createElement(TurnFold, {
							calls,
							results: new Map(),
							tools: { c: activity },
							live: running,
							now: 5_000,
						}),
						React.createElement("p", { id: "after" }, "after"),
					),
				);
			});
		});
		const after = async () => (await page.locator("#after").boundingBox())?.y ?? 0;
		const lines = page.locator(".turn-fold__peek-lines");

		await show("");
		await page.getByText("Waiting for the checks").waitFor();
		const alone = await after();
		expect(await lines.count()).toBe(0);

		await show("one");
		await page.waitForTimeout(900);
		const shown = await after();
		expect(shown).toBeGreaterThan(alone + 40);
		await show(`one\ntwo\nthree\n${"long ".repeat(2_000)}`);
		expect(await lines.textContent()).toStartWith("two\nthree\nlong");
		await page.waitForTimeout(100);
		expect(await after()).toBe(shown);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);

		// A running step opens with its list, and shows the same output itself.
		await page.locator(".turn-fold__row").click();
		await page.locator(".machinery-output").waitFor();
		await page.waitForTimeout(900);
		expect(await lines.filter({ visible: true }).count()).toBe(0);
		await page.locator(".machinery-row__summary").click();
		expect(await lines.filter({ visible: true }).count()).toBe(1);

		await page.locator(".turn-fold__row").click();
		await page.waitForTimeout(900);
		expect(await lines.count()).toBe(1);
		await show("one\ntwo", false);
		await page.waitForTimeout(900);
		expect(await lines.count()).toBe(0);
	} finally {
		await page.close();
	}
});
