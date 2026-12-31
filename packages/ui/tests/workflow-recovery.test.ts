import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

declare global {
	interface Window {
		recoveryControl: {
			calls: unknown[][];
			failPreview: boolean;
			failResume: boolean;
			resolve(): void;
		};
	}
}

async function mount(width = 1280) {
	const page = await suite.browser.newPage({ viewport: { width, height: 900 } });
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
		const componentUrl = "/src/components/ActiveWork.tsx";
		const storeUrl = "/src/store.ts";
		const cssUrl = "/src/index.css";
		await import(cssUrl);
		const React = (await import(reactUrl)).default;
		const { createRoot } = (await import(domUrl)).default;
		const { ActiveWork } = await import(componentUrl);
		const { useStore } = await import(storeUrl);
		const control = {
			calls: [] as unknown[][],
			failPreview: false,
			failResume: false,
			resolve: () => {},
		};
		Object.assign(window, { recoveryControl: control });
		useStore.setState({
			states: {
				s1: {
					admission: [
						{
							requestId: "r1",
							agentId: "worker",
							status: "waiting",
							reason: "Waiting: 4 of 4 requests in flight for anthropic",
						},
						{ requestId: "r2", status: "blocked", reason: "Blocked: root token budget exceeded" },
					],
				},
			},
			client: {
				previewWorkflowRecovery: (...args: unknown[]) => {
					control.calls.push(args);
					if (control.failPreview) return Promise.reject(new Error("Preview unavailable"));
					return new Promise((resolve) => {
						control.resolve = () =>
							resolve({
								reusableSteps: [0],
								invalidated: [{ step: 1, reason: "Input changed" }],
								interrupted: [
									{ step: 2, kind: "gate", note: "Gate interrupted" },
									{ step: 3, kind: "agent", note: "Agent interrupted" },
								],
								legacy: true,
							});
					});
				},
				resumeWorkflow: (...args: unknown[]) => {
					control.calls.push(args);
					if (control.failResume) return Promise.reject(new Error("Resume unavailable"));
					return new Promise<void>((resolve) => {
						control.resolve = resolve;
					});
				},
			},
		});
		const container = document.getElementById("root");
		container.style.marginTop = "500px";
		createRoot(container).render(
			React.createElement(ActiveWork, {
				sessionId: "s1",
				runs: [
					{
						id: "worker",
						toolCallId: "call-worker",
						state: "queued",
						background: false,
						type: "general-purpose",
						displayName: "worker",
						description:
							"Review the parser and every caller that still depends on its old behaviour",
						startedAt: 1,
					},
				],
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
	await page.getByRole("button", { name: /^Active work/ }).click();
	await page.locator(".active-work__roster").waitFor();
	return page;
}

test("recovery previews, continues and discards with real hooks and inline failures", async () => {
	const page = await mount();
	try {
		await page.getByRole("button", { name: "Review recovery", exact: true }).click();
		expect(await page.getByRole("button", { name: "Please wait…", exact: true }).isDisabled()).toBe(
			true,
		);
		expect(await page.getByRole("button", { name: "Discard", exact: true }).isDisabled()).toBe(
			true,
		);
		await page.evaluate(() => window.recoveryControl.resolve());
		await page.getByText("1 completed step reusable", { exact: true }).waitFor();
		for (const text of [
			"Input changed",
			"Gate interrupted",
			"Agent interrupted",
			"Legacy journal",
			"side effects",
		])
			await page.getByText(text, { exact: false }).waitFor();
		await page.evaluate(() => {
			window.recoveryControl.failResume = true;
		});
		await page.getByRole("button", { name: "Continue from step 2", exact: true }).click();
		await page.getByText("Recovery failed: Resume unavailable", { exact: true }).waitFor();
		expect(await page.getByRole("button", { name: /Continue from step/ }).count()).toBe(0);
		await page.getByRole("button", { name: "Review recovery", exact: true }).click();
		await page.evaluate(() => {
			const c = window.recoveryControl;
			c.failResume = false;
			c.resolve();
		});
		await page.getByRole("button", { name: "Continue from step 2", exact: true }).click();
		expect(await page.getByRole("button", { name: "Discard", exact: true }).isDisabled()).toBe(
			true,
		);
		await page.evaluate(() => window.recoveryControl.resolve());
		await page.getByText("Continue requested", { exact: true }).waitFor();
		expect(await page.evaluate(() => window.recoveryControl.calls)).toEqual([
			["s1", "wf"],
			["s1", "wf", "continue"],
			["s1", "wf"],
			["s1", "wf", "continue"],
		]);
	} finally {
		await page.close();
	}
	const discard = await mount();
	try {
		await discard.evaluate(() => {
			const c = window.recoveryControl;
			c.failPreview = true;
			c.failResume = true;
		});
		await discard.getByRole("button", { name: "Review recovery", exact: true }).click();
		await discard.getByText("Recovery failed: Preview unavailable", { exact: true }).waitFor();
		await discard.getByRole("button", { name: "Discard", exact: true }).click();
		await discard.getByText("Recovery failed: Resume unavailable", { exact: true }).waitFor();
		await discard.evaluate(() => {
			window.recoveryControl.failResume = false;
		});
		await discard.getByRole("button", { name: "Discard", exact: true }).click();
		expect(
			await discard.getByRole("button", { name: "Please wait…", exact: true }).isDisabled(),
		).toBe(true);
		await discard.evaluate(() => window.recoveryControl.resolve());
		await discard.getByText("Discarded", { exact: true }).waitFor();
		expect(await discard.evaluate(() => window.recoveryControl.calls)).toEqual([
			["s1", "wf"],
			["s1", "wf", "discard"],
			["s1", "wf", "discard"],
		]);
	} finally {
		await discard.close();
	}
}, 60_000);

for (const width of [1200, 390]) {
	test(`work rows stack and keep their columns apart at ${width}px`, async () => {
		const page = await mount(width);
		try {
			await page.waitForFunction(() =>
				document.getAnimations().every((animation) => !(animation instanceof CSSTransition)),
			);
			const geometry = await page.locator(".active-work__roster").evaluate((roster) => {
				const rows = Array.from(roster.querySelectorAll(".active-work__row"));
				const boxes = rows.map((row) => row.getBoundingClientRect());
				return {
					rows: rows.length,
					stacked: boxes.every((box, index) => index === 0 || boxes[index - 1].bottom <= box.top),
					contained: roster.scrollWidth <= roster.clientWidth,
					columnsSeparated: rows.every((row) => {
						const columns = Array.from(row.querySelector(".work-row").children, (item) =>
							item.getBoundingClientRect(),
						);
						return columns.every(
							(box, index) => index === 0 || columns[index - 1].right < box.left,
						);
					}),
				};
			});
			expect(geometry).toEqual({
				rows: 3,
				stacked: true,
				contained: true,
				columnsSeparated: true,
			});
		} finally {
			await page.close();
		}
	}, 60_000);
}
