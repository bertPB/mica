import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("a cleared workflow opens from its line in the transcript with its workers", async () => {
	const page = await suite.blankPage();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { ActiveWork } = await load("/src/components/ActiveWork.tsx");
			const root = createRoot(document.getElementById("root"));
			const render = (extra: object = {}) =>
				root.render(
					React.createElement(ActiveWork, {
						sessionId: "s1",
						runs: [
							{
								id: "live",
								toolCallId: "call-live",
								state: "running",
								background: false,
								type: "general-purpose",
								displayName: "Still running",
								startedAt: 1,
							},
							{
								id: "w1",
								toolCallId: "call-w1",
								state: "completed",
								background: false,
								type: "general-purpose",
								displayName: "Worker one",
								workflowId: "wf",
								startedAt: 1,
								completedAt: 2,
							},
							{
								id: "w2",
								toolCallId: "call-w2",
								state: "error",
								background: false,
								type: "general-purpose",
								displayName: "Worker two",
								workflowId: "wf",
								startedAt: 1,
								completedAt: 2,
							},
						],
						workflowRuns: {
							wf: {
								id: "wf",
								name: "Batch",
								status: "completed",
								childAgentIds: ["w1", "w2"],
								startedAt: 1,
								completedAt: 2,
							},
						},
						...extra,
					}),
				);
			Object.assign(window, { openWorkflow: () => render({ target: { workflowId: "wf" } }) });
			render();
		});
		const failed = page.locator(".active-work__failed");
		await page.getByRole("button", { name: /^Active work/ }).click();
		expect(await failed.textContent()).toBe("1 failed");
		await page.getByRole("button", { name: "Clear", exact: true }).click();
		expect(await failed.count()).toBe(0);
		expect(await page.getByText("Batch", { exact: true }).count()).toBe(0);
		expect(await page.getByText("Worker one", { exact: true }).count()).toBe(0);
		await page.evaluate(() => (window as unknown as { openWorkflow(): void }).openWorkflow());
		await page.getByText("Batch", { exact: true }).waitFor();
		await page.getByText("Worker one", { exact: true }).waitFor();
	} finally {
		await page.close();
	}
}, 60_000);
