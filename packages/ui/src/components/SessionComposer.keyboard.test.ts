import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

for (const shortcut of [
	"Enter",
	"Control+Enter",
	"Meta+Enter",
	"Shift+Enter",
	"mentions",
	"recall",
	"tap",
	"phone-running",
]) {
	test(`new-session composer handles ${shortcut}`, async () => {
		const page = await suite.browser.newPage(
			shortcut === "tap" || shortcut === "phone-running"
				? { hasTouch: true, viewport: { width: 390, height: 844 } }
				: {},
		);
		try {
			await page.route(suite.origin, (route) =>
				route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
			);
			await page.goto(suite.origin);
			await page.evaluate(
				async ({ recall, tap, phoneRunning }) => {
					const refreshUrl = "/@react-refresh";
					const refresh = (await import(refreshUrl)).default;
					refresh.injectIntoGlobalHook(window);
					Object.assign(window, {
						$RefreshReg$: () => {},
						$RefreshSig$: () => (type: unknown) => type,
						__vite_plugin_react_preamble_installed__: true,
						starts: 0,
						picks: [],
					});
					const reactUrl = "/node_modules/.vite/deps/react.js";
					const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
					const componentUrl = "/src/components/SessionComposer.tsx";
					const React = (await import(reactUrl)).default;
					const { createRoot } = (await import(domUrl)).default;
					const { SessionComposer } = await import(componentUrl);
					const storeUrl = "/src/store.ts";
					const { useStore } = await import(storeUrl);
					useStore.setState({ client: { send: async () => ({ paths: ["src/example.ts"] }) } });
					const noop = () => {};
					const timelineUrl = "/src/lib/timeline.ts";
					const { emptyTimeline } = await import(timelineUrl);
					const timeline = emptyTimeline();
					timeline.streaming = phoneRunning;
					for (const [index, text] of ["older", "newer", "newer", ""].entries()) {
						const id = String(index);
						timeline.order.push(id);
						timeline.byId[id] = { id, role: "user", content: [{ type: "text", text }], index };
					}
					if (tap || phoneRunning) {
						// The palette mounts in the start view's column, and the bug needs its real layout.
						const stylesUrl = "/src/index.css";
						await import(stylesUrl);
						document.getElementById("root")?.classList.add("session-start-view");
					}
					const root = createRoot(document.getElementById("root"));
					const renderComposer = (composerFocusToken: number) =>
						root.render(
							React.createElement(SessionComposer, {
								mode: "new",
								composerFocusToken,
								onStart: () => {
									(window as unknown as { starts: number }).starts += 1;
								},
								folder: { label: "project", path: "/project" },
								branch: { label: "main", name: "main" },
								folderItems: [],
								folderBrowserPath: "/",
								folderPathDraft: "",
								branchItems: [],
								onFolderOpen: noop,
								onBranchOpen: noop,
								onFolderNavigate: noop,
								onFolderPathDraftChange: noop,
								onFolderPathSubmit: noop,
								onFolderChoose: noop,
								onBranchSelect: noop,
								folderLoading: false,
								folderError: null,
								branchLoading: false,
								branchError: null,
								models: [{ provider: "p", id: "alpha", thinkingLevels: [] }],
								modelLoadState: "ready",
								modelSwitching: false,
								onLoadModels: noop,
								onPickModel: noop,
								...(tap
									? {
											models: ["Alpha", "Beta"].map((name) => ({
												provider: "p",
												id: name.toLowerCase(),
												name,
												thinkingLevels: ["low", "medium", "high"],
											})),
											currentModel: { provider: "p", id: "alpha" },
											currentThinkingLevel: "medium",
											onPickModel: (
												provider: string,
												id: string,
												options: { thinkingLevel?: string },
											) => {
												(window as unknown as { picks: string[] }).picks.push(
													`${provider}/${id}/${options.thinkingLevel}`,
												);
											},
										}
									: {}),
								...(recall || phoneRunning
									? {
											mode: "session",
											sessionId: "keyboard-recall",
											timeline,
											pending: false,
											running: phoneRunning,
											queued: [],
											onSend: noop,
											onAbort: () => {
												(window as unknown as { starts: number }).starts += 1;
											},
											onSteer: () => {
												(window as unknown as { picks: string[] }).picks.push("steer");
											},
											onFollowUp: () => {
												(window as unknown as { picks: string[] }).picks.push("queue");
											},
										}
									: {}),
							}),
						);
					Object.assign(window, { renderComposer });
					renderComposer(1);
				},
				{
					recall: shortcut === "recall",
					tap: shortcut === "tap",
					phoneRunning: shortcut === "phone-running",
				},
			);
			if (shortcut === "phone-running") {
				const input = page.getByRole("textbox", {
					name: "Send a message",
					exact: true,
				});
				const stop = page.getByRole("button", { name: "Stop", exact: true });
				expect(await stop.boundingBox().then((box) => [box?.width, box?.height])).toEqual([44, 44]);
				expect(await page.getByRole("button", { name: "Queue", exact: true }).count()).toBe(0);
				await input.fill("queue me");
				await page.getByRole("button", { name: "Queue", exact: true }).tap();
				await input.fill("interject now");
				await page.getByRole("button", { name: "Interject", exact: true }).tap();
				await stop.tap();
				expect(await page.evaluate(() => (window as unknown as { picks: string[] }).picks)).toEqual(
					["queue", "steer"],
				);
				expect(await page.evaluate(() => (window as unknown as { starts: number }).starts)).toBe(1);
				return;
			}
			if (shortcut === "tap") {
				const picks = () => page.evaluate(() => (window as unknown as { picks: string[] }).picks);
				const focused = () => page.evaluate(() => document.activeElement?.tagName);
				await page.locator("textarea").waitFor();
				await page.evaluate(() => new Promise(requestAnimationFrame));
				expect(await focused()).not.toBe("TEXTAREA");
				await page.evaluate(() => {
					(window as unknown as { renderComposer: (token: number) => void }).renderComposer(2);
				});
				await page.evaluate(
					() =>
						new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
				);
				expect(await focused()).not.toBe("TEXTAREA");
				await page.locator("textarea").tap();
				expect(await focused()).toBe("TEXTAREA");
				await page.locator("textarea").fill("First line\nSecond line\nThird line");
				await page.waitForFunction(() => {
					const field = document.querySelector("textarea");
					if (!field) return false;
					const style = getComputedStyle(field);
					return (
						field.clientHeight >=
						3 * Number.parseFloat(style.lineHeight) +
							Number.parseFloat(style.paddingTop) +
							Number.parseFloat(style.paddingBottom) -
							1
					);
				});
				await page.locator("textarea").fill("");
				// A tap's click arrives after the palette opens, and must not pick the row under it.
				// Nor may it focus a field and raise the keyboard over the list.
				const send = page.getByRole("button", { name: "Start", exact: true });
				expect(await send.boundingBox().then((box) => [box?.width, box?.height])).toEqual([44, 44]);
				await page.getByRole("button", { name: "Choose folder", exact: true }).tap();
				await page.locator(".picker-sheet").waitFor();
				expect(await page.getByRole("dialog", { name: "Folder", exact: true }).count()).toBe(1);
				await page.keyboard.press("Escape");
				await page.locator(".picker-sheet").waitFor({ state: "detached" });
				await page.evaluate(() => new Promise(requestAnimationFrame));
				expect(await focused()).not.toBe("TEXTAREA");
				await page.locator(".session-composer__model").tap();
				await page.locator(".model-sheet").waitFor();
				await page.waitForTimeout(300);
				expect(await picks()).toEqual([]);
				expect(await focused()).not.toBe("INPUT");
				await page.locator(".model-sheet__seg button", { hasText: "High" }).tap();
				expect(await picks()).toEqual(["p/alpha/high"]);
				expect(await page.locator(".model-sheet").isVisible()).toBe(true);
				await page.locator(".model-sheet__row", { hasText: "Beta" }).tap();
				await page.locator(".model-sheet").waitFor({ state: "detached" });
				expect((await picks())[1]).toStartWith("p/beta/");
				await page.waitForTimeout(300);
				expect(await focused()).not.toBe("TEXTAREA");
				await page.setViewportSize({ width: 1100, height: 844 });
				await page.locator(".session-composer__model").click();
				await page.locator(".model-menu").waitFor();
				expect(await focused()).toBe("INPUT");
				await page.locator(".model-menu .picker__row", { hasText: "Alpha" }).click();
				await page.locator(".model-menu").waitFor({ state: "detached" });
				expect((await picks())[2]).toStartWith("p/alpha/");
				await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
				return;
			}
			const input = page.getByRole("textbox", {
				name: shortcut === "recall" ? "Send a message" : "Describe the session",
				exact: true,
			});
			await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
			await input.evaluate((element) => element.blur());
			await page.evaluate(() => {
				(window as unknown as { renderComposer: (token: number) => void }).renderComposer(2);
			});
			await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");
			if (shortcut === "recall") {
				await input.press("ArrowUp");
				expect(await input.inputValue()).toBe("newer");
				await input.press("ArrowUp");
				expect(await input.inputValue()).toBe("older");
				await input.press("ArrowDown");
				expect(await input.inputValue()).toBe("newer");
				await input.press("ArrowDown");
				expect(await input.inputValue()).toBe("");
				await input.press("ArrowUp");
				// The recall places the caret on the next frame; a person cannot press sooner.
				await page.waitForFunction(() => document.querySelector("textarea")?.selectionStart === 0);
				await input.press("ArrowRight");
				await input.press("ArrowDown");
				expect(await input.inputValue()).toBe("newer");
				await input.fill("edited draft");
				await input.press("ArrowUp");
				expect(await input.inputValue()).toBe("edited draft");
				return;
			}
			if (shortcut === "mentions") {
				await input.fill("email@example");
				expect(await page.locator('[data-picker="file"]').count()).toBe(0);
				await input.fill("@example");
				await page.locator('[data-picker="file"] button').waitFor();
				await input.press("Tab");
				await page.waitForFunction(
					() => document.querySelector("textarea")?.value === "src/example.ts ",
				);
				await input.fill("look @example");
				await page.locator('[data-picker="file"] button').waitFor();
				await input.press("Escape");
				await page.locator('[data-picker="file"]').waitFor({ state: "detached" });
				expect(await input.inputValue()).toBe("look @example");
				return;
			}
			await input.fill("hello");
			await input.press(shortcut);
			if (shortcut === "Shift+Enter") {
				expect(await input.inputValue()).toBe("hello\n");
				expect(await page.evaluate(() => (window as unknown as { starts: number }).starts)).toBe(0);
			} else {
				await page.waitForFunction(() => (window as unknown as { starts: number }).starts === 1);
			}
		} finally {
			await page.close();
		}
	}, 60_000);
}
