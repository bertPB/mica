import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

declare global {
	interface Window {
		planControl: {
			publish(id: string, content: string): void;
			busy(value: boolean): void;
			fail: boolean;
			decisions: { id: string; decision: Record<string, unknown> }[];
			messages: string[];
		};
	}
}

async function mount(realApp = false, phone = false) {
	const page = await suite.browser.newPage({
		viewport: phone ? { width: 390, height: 844 } : { width: 1100, height: 820 },
	});
	await page.route(suite.origin, (route) =>
		route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
	);
	await page.goto(suite.origin);
	await page.evaluate(async (realApp) => {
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
		const planUrl = "/src/components/PlanView.tsx";
		const composerUrl = "/src/components/SessionComposer.tsx";
		const timelineUrl = "/src/lib/timeline.ts";
		const cssUrl = "/src/index.css";
		await import(cssUrl);
		const React = (await import(reactUrl)).default;
		const { createRoot } = (await import(domUrl)).default;
		const { PlanView } = await import(planUrl);
		const { SessionComposer } = await import(composerUrl);
		const { emptyTimeline } = await import(timelineUrl);
		const control = {
			publish: (_id: string, _content: string) => {},
			busy: (_value: boolean) => {},
			fail: false,
			decisions: [] as { id: string; decision: Record<string, unknown> }[],
			messages: [] as string[],
		};
		window.planControl = control;
		function Fixture() {
			const [approval, setApproval] = React.useState({
				approvalId: "r1",
				title: "Task tracker",
				planContent: "Build a tracker.\n\n## Build\n1. Add tasks.",
			});
			const [mode, setMode] = React.useState("plan");
			const [busy, setBusy] = React.useState(false);
			const [focus, setFocus] = React.useState(0);
			control.publish = (id: string, content: string) =>
				setApproval({ approvalId: id, title: "Task tracker", planContent: content });
			control.busy = setBusy;
			return React.createElement(
				"div",
				{
					style: {
						display: "flex",
						flexDirection: "column",
						height: "100dvh",
						maxWidth: "620px",
						margin: "auto",
						background: "var(--panel)",
					},
				},
				React.createElement(PlanView, {
					sessionId: "s1",
					plan: { mode, content: approval?.planContent },
					approval,
					busy,
					roles: [{ role: "builder", model: "openai/test", scope: "global" }],
					loadPlan: async () => undefined,
					loadPlanModelRoles: async () => [],
					onDiscuss: () => setFocus((n: number) => n + 1),
					resolvePlanApproval: async (id: string, decision: Record<string, unknown>) => {
						control.decisions.push({ id, decision });
						if (control.fail) throw new Error("Session is busy. Try again when idle.");
					},
				}),
				React.createElement(SessionComposer, {
					mode: "session",
					sessionId: "s1",
					timeline: emptyTimeline(),
					pending: false,
					queued: [],
					models: [],
					modelLoadState: "ready",
					modelSwitching: false,
					onSend: (text: string) => {
						control.messages.push(text);
					},
					onAbort: () => {},
					onSteer: () => {},
					onFollowUp: () => {},
					onLoadModels: () => {},
					onPickModel: () => {},
					planMode: mode,
					onTogglePlanMode: () => setMode(mode === "plan" ? "none" : "plan"),
					composerFocusToken: focus,
				}),
			);
		}
		const root = createRoot(document.getElementById("root"));
		if (realApp) {
			const storeUrl = "/src/store.ts";
			const appUrl = "/src/App.tsx";
			const { useStore } = await import(storeUrl);
			const { App } = await import(appUrl);
			const approval = {
				approvalId: "r1",
				title: "Task tracker",
				planContent: "Build a tracker.\n\n## Build\n1. Add tasks.",
			};
			useStore.setState({
				selectedSessionId: "s1",
				sessions: [
					{
						id: "s1",
						title: "Review session",
						cwd: "/project",
						createdAt: 1,
						modifiedAt: 1,
						messageCount: 0,
					},
				],
				historyLoaded: { s1: true },
				timelines: { s1: emptyTimeline() },
				plans: {
					s1: {
						mode: "plan",
						content: approval.planContent,
						awaitingApproval: { approvalId: "r1", title: approval.title },
					},
				},
				planApprovals: { s1: approval },
				planModelRoles: { s1: [{ role: "builder", model: "openai/test", scope: "global" }] },
				loadPlan: async () => undefined,
				resolvePlanApproval: async (id: string, decision: Record<string, unknown>) => {
					control.decisions.push({ id, decision });
				},
			});
			root.render(React.createElement(App));
		} else root.render(React.createElement(Fixture));
	}, realApp);
	await page.getByRole("button", { name: "Start implementation", exact: true }).waitFor();
	return page;
}

test("drafts keep normal chat, edits and explicit execution options", async () => {
	const page = await mount();
	try {
		await page.getByRole("button", { name: "Discuss", exact: true }).click();
		const composer = page.locator("textarea");
		await page.waitForFunction(() => document.activeElement?.matches("textarea"));
		await composer.fill("Consider recurring tasks too");
		await composer.press("Enter");
		expect(await page.evaluate(() => window.planControl.messages)).toEqual([
			"Consider recurring tasks too",
		]);
		await page.getByRole("button", { name: "Plan mode", pressed: true }).click();
		await page.getByText("Task tracker", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Plan mode", pressed: false }).click();
		await page.getByRole("button", { name: "Edit plan", exact: true }).click();
		await page
			.getByRole("textbox", { name: "Edit plan markdown" })
			.fill("My local draft.\n\n## Build\n1. Keep this edit.");
		await page.evaluate(() =>
			window.planControl.publish("r2", "New published draft.\n\n## Build\n1. Add recurring tasks."),
		);
		await page.getByText("A newer draft is available.", { exact: false }).waitFor();
		expect(await page.getByRole("textbox", { name: "Edit plan markdown" }).inputValue()).toContain(
			"My local draft",
		);
		expect(
			await page.getByRole("button", { name: "Start implementation", exact: true }).isDisabled(),
		).toBe(true);
		await page.getByRole("button", { name: "Reload draft", exact: true }).click();
		await page.getByText("New published draft.", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Edit plan", exact: true }).click();
		const edited = "Reviewed draft.\n\n## Build\n1. Add recurring tasks.";
		await page.getByRole("textbox", { name: "Edit plan markdown" }).fill(edited);
		await page.getByRole("button", { name: "Done editing", exact: true }).click();
		await page.getByText("Reviewed draft.", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Start implementation", exact: true }).click();
		expect(await page.evaluate(() => window.planControl.decisions.at(-1))).toEqual({
			id: "r2",
			decision: {
				decision: "approve",
				preserveContext: true,
				compactBeforeExecute: false,
				editedContent: edited,
			},
		});
		await page.screenshot({ path: "/tmp/mica-plan-desktop.png" });
		await page.setViewportSize({ width: 390, height: 844 });
		await page.screenshot({ path: "/tmp/mica-plan-phone.png" });
		await page
			.getByRole("button", { name: "Choose plan carry and run profile", exact: true })
			.click();
		await page.getByRole("button", { name: "Plan only", exact: true }).click();
		await page
			.getByRole("button", { name: "Choose plan carry and run profile", exact: true })
			.click();
		await page.getByRole("button", { name: "builder openai/test", exact: true }).click();
		await page.evaluate(() =>
			window.planControl.publish("r3", "Third draft.\n\n## Build\n1. Add tasks."),
		);
		await page.getByRole("button", { name: "Reload draft", exact: true }).click();
		await page.getByRole("button", { name: "Start implementation", exact: true }).click();
		expect(await page.evaluate(() => window.planControl.decisions.at(-1))).toEqual({
			id: "r3",
			decision: { decision: "approve", preserveContext: false, executionModelRole: "builder" },
		});
		await page
			.getByRole("button", { name: "Choose plan carry and run profile", exact: true })
			.click();
		await page.getByRole("button", { name: "Plan and a session summary", exact: true }).click();
		await page.evaluate(() => {
			window.planControl.fail = true;
		});
		await page.getByRole("button", { name: "Start implementation", exact: true }).click();
		await page.getByText("Session is busy. Try again when idle.", { exact: true }).waitFor();
		expect(await page.evaluate(() => window.planControl.decisions.at(-1)?.decision)).toEqual({
			decision: "approve",
			preserveContext: true,
			compactBeforeExecute: true,
			executionModelRole: "builder",
		});
		await page.evaluate(() => window.planControl.busy(true));
		await page.getByText("Start is available when the session is idle.", { exact: true }).waitFor();
		expect(
			await page.getByRole("button", { name: "Start implementation", exact: true }).isDisabled(),
		).toBe(true);
	} finally {
		await page.close();
	}
}, 60_000);

test("a cleared editor stays editable and cannot start a blank plan", async () => {
	const page = await mount();
	try {
		await page.getByRole("button", { name: "Edit plan", exact: true }).click();
		const editor = page.getByRole("textbox", { name: "Edit plan markdown" });
		const start = page.getByRole("button", { name: "Start implementation", exact: true });
		await editor.fill("");
		expect(await editor.isVisible()).toBe(true);
		expect(await start.isDisabled()).toBe(true);
		await editor.fill("   ");
		expect(await start.isDisabled()).toBe(true);
		const replacement = "Replacement draft.\n\n## Build\n1. Ship the replacement.";
		await editor.fill(replacement);
		await page.getByRole("button", { name: "Done editing", exact: true }).click();
		await page.getByText("Replacement draft.", { exact: true }).waitFor();
		await start.click();
		expect(
			await page.evaluate(() => window.planControl.decisions.at(-1)?.decision.editedContent),
		).toBe(replacement);
	} finally {
		await page.close();
	}
}, 60_000);

for (const phone of [false, true]) {
	test(`App Discuss retains dirty edits across ${phone ? "phone" : "desktop"} pane closure`, async () => {
		const page = await mount(true, phone);
		try {
			await page.getByRole("button", { name: "Edit plan", exact: true }).click();
			const editor = page.getByRole("textbox", { name: "Edit plan markdown" });
			await editor.fill("Unsaved reviewed text.");
			await editor.evaluate((node) => {
				node.dataset.retainedEditor = "true";
			});
			await page.getByRole("button", { name: "Discuss", exact: true }).click();
			if (!phone) {
				await page.waitForFunction(
					() => document.activeElement?.getAttribute("aria-label") === "Send a message",
				);
				expect(await editor.isVisible()).toBe(true);
				await page.keyboard.press("Escape");
			}
			await page.waitForFunction(() =>
				document.querySelector(".chat-shell__pane--plan")?.hasAttribute("hidden"),
			);
			// On a phone, focus would open the keyboard over the chat the reader asked to see.
			if (phone)
				expect(
					await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
				).not.toBe("Send a message");
			expect(await page.locator('[data-retained-editor="true"]').count()).toBe(1);
			await page.keyboard.press("Control+/");
			await page.getByRole("button", { name: "Open plan", exact: true }).click();
			await editor.waitFor({ state: "visible" });
			await page.waitForFunction(() => {
				const pane = document.querySelector(".chat-shell__pane--plan");
				if (!pane || pane.getAttribute("data-pane-motion") !== null) return false;
				const bounds = pane.getBoundingClientRect();
				return bounds.width > 0 && bounds.left >= 0 && bounds.right <= window.innerWidth;
			});
			expect(await editor.inputValue()).toBe("Unsaved reviewed text.");
			expect(await editor.getAttribute("data-retained-editor")).toBe("true");
			await page.screenshot({
				path: `/tmp/mica-plan-retained-${phone ? "phone" : "desktop"}.png`,
			});
		} finally {
			await page.close();
		}
	}, 60_000);
}
