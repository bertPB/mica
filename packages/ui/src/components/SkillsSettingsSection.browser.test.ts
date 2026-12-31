import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("skills refresh confirmation only follows an explicit refresh", async () => {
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
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { SkillsSettingsSection } = await load("/src/components/SkillsSettingsSection.tsx");
			const { useStore } = await load("/src/store.ts");
			useStore.setState({
				client: { send: async () => ({ skills: [], directories: { global: "/agent/skills" } }) },
				sessions: [],
			});
			createRoot(document.getElementById("root")).render(
				React.createElement(SkillsSettingsSection, {
					cwd: "/project",
					scope: "global",
					query: "",
				}),
			);
		});
		await page.getByText("No global skills found.", { exact: true }).waitFor();
		expect(await page.locator(".settings-dialog__skills-status").textContent()).toBe("");
		await page.getByRole("button", { name: "Refresh skills", exact: true }).click();
		await page
			.getByText("Skill list refreshed. Runtime reload not requested.", { exact: true })
			.waitFor();
	} finally {
		await page.close();
	}
}, 60_000);
