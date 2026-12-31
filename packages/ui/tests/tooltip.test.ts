import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("a disabled control says why, and one with its menu open leaves that to the menu", async () => {
	const page = await suite.blankPage();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { Tooltip } = await load("/src/components/ui/Tooltip.tsx");
			await load("/src/index.css");
			const Fixture = () => {
				const [open, setOpen] = React.useState(false);
				return [
					React.createElement(
						Tooltip,
						{ key: "revert", content: "Needs a git repository", delay: 0 },
						React.createElement("button", { type: "button", disabled: true }, "Revert"),
					),
					React.createElement(
						Tooltip,
						{ key: "menu", content: "Session actions", delay: 200 },
						React.createElement(
							"button",
							{ type: "button", "aria-expanded": open, onClick: () => setOpen(!open) },
							"Menu",
						),
					),
				];
			};
			createRoot(document.getElementById("root")).render(React.createElement(Fixture));
		});
		const tip = page.locator(".tooltip");
		// Playwright waits for a control to be enabled before it hovers, so the pointer moves itself.
		const box = await page.getByRole("button", { name: "Revert" }).boundingBox();
		if (!box) throw new Error("the disabled control has no box");
		await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
		await page.getByText("Needs a git repository").waitFor();
		const menu = page.getByRole("button", { name: "Menu" });
		const named = page.getByText("Session actions");
		await menu.click();
		await page.waitForTimeout(400);
		expect(await tip.count()).toBe(0);
		await menu.click();
		await page.waitForTimeout(400);
		expect(await tip.count()).toBe(0);

		await page.mouse.move(0, 400);
		await menu.hover();
		await named.waitFor();
		const under = await tip.boundingBox();
		const control = await menu.boundingBox();
		if (!under || !control) throw new Error("the tip or its control has no box");
		expect(under.y).toBeCloseTo(control.y + control.height + 6, 0);
		await menu.click();
		await tip.waitFor({ state: "detached" });
	} finally {
		await page.close();
	}
}, 60_000);
