import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
let browser: typeof suite.browser;
let origin: string;
beforeAll(async () => {
	await suite.start();
	({ browser, origin } = suite);
}, 60_000);
afterAll(() => suite.stop(), 60_000);

test("recovery can be reviewed again and failed continuation clears the preview", async () => {
	const page = await browser.newPage();
	try {
		await page.route(origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(origin);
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
			const componentUrl = "/src/components/ActiveWork.tsx";
			const storeUrl = "/src/store.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { ActiveWork } = await import(componentUrl);
			const { useStore } = await import(storeUrl);
			let reviews = 0;
			useStore.setState({
				client: {
					previewWorkflowRecovery: async () => ({
						reusableSteps: Array.from({ length: ++reviews }, (_, index) => index),
						invalidated: [],
						interrupted: [],
					}),
					resumeWorkflow: async () => {
						throw new Error("Preview current workflow recovery before explicitly continuing");
					},
				},
			});
			createRoot(document.getElementById("root")).render(
				React.createElement(ActiveWork, {
					sessionId: "s1",
					runs: [
						{
							id: "helper-1",
							state: "completed",
							background: false,
							description: "Check parser",
							outputFile: "/tmp/helper-1.output",
						},
					],
					onOpenSubagent: (run: { id: string }) => {
						document.body.dataset.openedHelper = run.id;
					},
					target: { workflowId: "wf" },
					workflowRuns: {
						wf: {
							id: "wf",
							name: "Recovery",
							status: "failed",
							recovery: "interrupted",
							childAgentIds: [],
							startedAt: 1,
						},
					},
				}),
			);
		});
		await page.getByRole("button", { name: "Review recovery", exact: true }).click();
		await page.getByRole("button", { name: "Review again", exact: true }).click();
		await page.getByRole("button", { name: "Continue from step 3", exact: true }).click();
		await page.getByText("Recovery failed:", { exact: false }).waitFor();
		expect(await page.getByRole("button", { name: /Continue from step/ }).count()).toBe(0);
		await page.getByRole("button", { name: "Review recovery", exact: true }).click();
		await page.getByRole("button", { name: "Continue from step 4", exact: true }).waitFor();
		await page.getByRole("button", { name: "Check parser", exact: true }).click();
		expect(await page.locator("body").getAttribute("data-opened-helper")).toBe("helper-1");
	} finally {
		await page.close();
	}
}, 60_000);
