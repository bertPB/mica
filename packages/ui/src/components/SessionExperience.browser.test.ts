import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("new conversation drafts survive space switches and composer unmounts", async () => {
	const page = await suite.browser.newPage();
	try {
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
			const componentUrl = "/src/components/SessionStartView.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { SessionStartView } = await import(componentUrl);
			const storeUrl = "/src/store.ts";
			const { useStore } = await import(storeUrl);
			const cssUrl = "/src/index.css";
			await import(cssUrl);
			const container = document.getElementById("root");
			if (!container) throw new Error("Missing test root");
			const root = createRoot(container);
			Object.assign(container.style, { display: "flex", minHeight: "100vh" });
			const noop = () => {};
			const realStore = useStore.getState();
			const render = (experience: "chat" | "code" | null) =>
				root.render(
					experience === null
						? null
						: React.createElement(SessionStartView, {
								experience,
								initialCwd: experience === "code" ? "/project" : undefined,
								onListDirectories: async () => ({ path: "/project", entries: [] }),
								onListCheckouts: async () => ({
									status: "repo",
									cwd: "/project",
									repoRoot: "/project",
									repositoryId: "fixture-id",
									currentBranch: "main",
									defaultBranch: "main",
									originRepository: "owner/repo",
									branches: [{ name: "main" }, { name: "local-only" }],
									worktrees: [{ path: "/project", branch: "main", isPrimary: true }],
								}),
								onCreateWorktree: Reflect.has(window, "wireCheckout")
									? realStore.createWorktree
									: async (
											cwd: string,
											base: string,
											name: string,
											existing: boolean,
											repositoryId?: string,
										) => {
											Object.assign(window, {
												checkoutRequest: { cwd, base, name, existing, repositoryId },
											});
											if (Reflect.has(window, "allowCheckout")) {
												return {
													cwd: "/checkout",
													worktree: "/checkout",
													repoRoot: cwd,
													branch: name,
													baseBranch: base,
													created: true,
												};
											}
											throw new Error("Could not open checkout");
										},
								onStart: async (
									cwd: string | undefined,
									_text: string,
									_images: unknown,
									_files: unknown,
									_target: unknown,
									repoRoot?: string,
									repositoryId?: string,
									ownsCheckout?: boolean,
								) => {
									if (Reflect.has(window, "wireCheckout")) {
										await realStore.createSession(
											cwd,
											"code",
											undefined,
											undefined,
											repoRoot,
											repositoryId,
											ownsCheckout,
										);
										return;
									}
									if (repoRoot && !Reflect.has(window, "allowStart")) {
										Object.assign(window, {
											checkoutStart: { cwd, repoRoot, repositoryId, ownsCheckout },
										});
										throw new Error("Checkout changed");
									}
									root.render(null);
									await new Promise(window.requestAnimationFrame);
									if ((window as unknown as { failStart?: boolean }).failStart) {
										Object.assign(window, { failedStart: true });
										throw new Error("Start failed");
									}
								},
								models: [{ provider: "p", id: "alpha", thinkingLevels: [] }],
								modelLoadState: "ready",
								modelSwitching: false,
								onLoadModelsForDirectory: noop,
								onPickModel: noop,
								usage: [
									{
										provider: "anthropic",
										fetchedAt: 0,
										limits: [
											{
												id: "week",
												label: "week",
												scope: { provider: "anthropic" },
												window: { id: "week", label: "week" },
												amount: { unit: "percent", usedFraction: 0.42 },
												status: "ok",
											},
										],
									},
								],
							}),
				);
			const wireRequests: unknown[] = [];
			useStore.setState({
				client: {
					send: async (request: { command: string }) => {
						wireRequests.push(JSON.parse(JSON.stringify(request)));
						if (request.command === "checkoutPullRequest") throw new Error("PR checkout failed");
						if (request.command === "newSession") throw new Error("Checkout changed");
						return {
							cwd: "/checkout",
							worktree: "/checkout",
							repoRoot: "/project",
							branch: "code-draft-2",
							baseBranch: "main",
							created: true,
						};
					},
				},
			});
			Object.assign(window, { renderSpace: render, wireCheckout: true, wireRequests });
			render("code");
		});
		const input = page.locator("textarea");
		const expectDraft = async (value: string) => {
			await page.waitForFunction(
				(text) => document.querySelector("textarea")?.value === text,
				value,
			);
			expect(await input.inputValue()).toBe(value);
		};
		await input.fill("Code draft");
		await page.getByText("New worktree", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await page.waitForFunction(() => Reflect.get(window, "wireRequests")?.length === 2);
		expect(await page.evaluate(() => Reflect.get(window, "wireRequests"))).toEqual([
			{
				command: "createWorktree",
				cwd: "/project",
				name: "code-draft",
				repositoryId: "fixture-id",
			},
			{
				command: "newSession",
				cwd: "/checkout",
				experience: "code",
				repoRoot: "/project",
				repositoryId: "fixture-id",
				ownsCheckout: true,
			},
		]);
		await page.getByText("code-draft-2", { exact: true }).waitFor();
		await page.evaluate(() => Reflect.get(window, "renderSpace")(null));
		await input.waitFor({ state: "detached" });
		await page.evaluate(() => {
			Reflect.deleteProperty(window, "wireCheckout");
			Reflect.get(window, "renderSpace")("code");
		});
		await input.fill("Review https://github.com/Owner/Repo/pull/42");
		await page.getByText("PR #42", { exact: true }).waitFor();
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await page.getByText("PR checkout failed", { exact: true }).waitFor();
		expect(await page.evaluate(() => Reflect.get(window, "wireRequests").at(-1))).toEqual({
			command: "checkoutPullRequest",
			cwd: "/project",
			number: 42,
			repositoryId: "fixture-id",
		});
		await input.fill("Code draft");
		await page.getByText("New worktree", { exact: true }).waitFor();
		const checkout = page.getByRole("button", { name: "Checkout", exact: true });
		await checkout.click();
		await page.getByRole("option", { name: "local-only", exact: true }).click();
		expect(await page.evaluate(() => Reflect.has(window, "checkoutRequest"))).toBe(false);
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await page.getByText("Could not open checkout", { exact: true }).waitFor();
		await expectDraft("Code draft");
		expect(await page.evaluate(() => Reflect.get(window, "checkoutRequest"))).toEqual({
			cwd: "/project",
			base: undefined,
			name: "local-only",
			existing: true,
			repositoryId: "fixture-id",
		});
		await page.evaluate(() => Object.assign(window, { allowCheckout: true }));
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await page.waitForFunction(() => Reflect.has(window, "checkoutStart"));
		await expectDraft("Code draft");
		expect(await page.evaluate(() => Reflect.get(window, "checkoutStart"))).toEqual({
			cwd: "/checkout",
			repoRoot: "/project",
			repositoryId: "fixture-id",
			ownsCheckout: true,
		});
		await page.evaluate(() => {
			Reflect.deleteProperty(window, "checkoutRequest");
			Reflect.deleteProperty(window, "checkoutStart");
		});
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await page.waitForFunction(() => Reflect.has(window, "checkoutStart"));
		await expectDraft("Code draft");
		expect(await page.evaluate(() => Reflect.has(window, "checkoutRequest"))).toBe(false);
		const renderSpace = async (experience: "chat" | "code" | null) =>
			page.evaluate((next) => {
				(window as unknown as { renderSpace: (value: typeof next) => void }).renderSpace(next);
			}, experience);
		await renderSpace("chat");
		await page.waitForFunction(() => !document.querySelector(".session-start-view__usage"));
		await expectDraft("");
		await input.fill("Conversation draft");
		await renderSpace("code");
		await page.locator(".session-start-view__usage").waitFor();
		await expectDraft("Code draft");
		await renderSpace(null);
		await input.waitFor({ state: "detached" });
		await renderSpace("chat");
		await expectDraft("Conversation draft");
		await renderSpace("code");
		await expectDraft("Code draft");
		await page.evaluate(() => Reflect.set(window, "allowStart", true));
		for (const experience of ["code", "chat"] as const) {
			await renderSpace(experience);
			await input.fill(`Sent ${experience} prompt`);
			await page.locator('input[type="file"]').setInputFiles({
				name: "notes.txt",
				mimeType: "text/plain",
				buffer: Buffer.from("Attached notes"),
			});
			await page.locator('.session-composer__chip[data-state="ready"]').waitFor();
			await page.getByRole("button", { name: "Start", exact: true }).click();
			await input.waitFor({ state: "detached" });
			await renderSpace(experience);
			await expectDraft("");
			expect(await page.locator(".session-composer__chip").count()).toBe(0);
		}
		await page.evaluate(() => Object.assign(window, { failStart: true }));
		await input.fill("Failed start draft");
		await page.locator('input[type="file"]').setInputFiles({
			name: "failed-notes.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("Failed attachment"),
		});
		await page.locator('.session-composer__chip[data-state="ready"]').waitFor();
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await input.waitFor({ state: "detached" });
		await page.waitForFunction(() => (window as unknown as { failedStart: boolean }).failedStart);
		await renderSpace("chat");
		await expectDraft("Failed start draft");
		expect(await page.getByRole("button", { name: "Remove failed-notes.txt" }).count()).toBe(1);
	} finally {
		await page.close();
	}
}, 20_000);

test("App preserves drafts under StrictMode, omits Chat revert, and starts Code in Plan mode", async () => {
	const page = await suite.browser.newPage();
	try {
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
			const appUrl = "/src/App.tsx";
			const storeUrl = "/src/store.ts";
			const timelineUrl = "/src/lib/timeline.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { App } = await import(appUrl);
			const { useStore } = await import(storeUrl);
			const { emptyTimeline } = await import(timelineUrl);
			const timeline = emptyTimeline();
			timeline.order = ["prompt"];
			timeline.byId.prompt = {
				id: "prompt",
				role: "user",
				content: [{ type: "text", text: "Existing conversation" }],
				timestamp: 1000,
				index: 0,
			};
			localStorage.clear();
			location.hash = "#/s/chat-session";
			useStore.setState({
				client: null,
				status: "open",
				sessionsLoaded: true,
				sessions: [
					{
						id: "chat-session",
						path: "/chat",
						cwd: "/managed",
						experience: "chat",
						title: "Existing conversation",
						createdAt: 1,
						modifiedAt: 1,
						messageCount: 1,
						sizeBytes: 1,
					},
				],
				selectedSessionId: "chat-session",
				timelines: { "chat-session": timeline },
				historyLoaded: { "chat-session": true },
				sessionLoadStates: { "chat-session": "ready" },
				branchPoints: {
					"chat-session": [{ entryId: "prompt", role: "user", text: "Existing conversation" }],
				},
				turnRecords: {
					"chat-session": [
						{
							turnId: "turn",
							sessionId: "chat-session",
							cwd: "/managed",
							startedAt: 1001,
							endedAt: 2000,
							tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					],
				},
				newSessionCwd: undefined,
				bootstrapNewSession: async () => {
					Object.assign(window, { bootstrappedCode: true });
					useStore.setState({
						newSessionCwd: "/remembered-code",
						newSessionModelLoadState: "ready",
					});
				},
				loadNewSessionDataForDirectory: async () => {},
				newSessionModels: [{ provider: "p", id: "alpha", thinkingLevels: [] }],
				newSessionModelLoadState: "ready",
				selectSession: async (id: string) => useStore.setState({ selectedSessionId: id }),
				loadTurnRecords: async () => {},
				loadSettingsForDirectory: async (cwd?: string, experience?: string) => {
					Object.assign(window, { settingsTarget: { cwd: cwd ?? null, experience } });
				},
				createSession: async () => {
					await new Promise(window.requestAnimationFrame);
					throw new Error("Creation failed");
				},
				loadModelsForDirectory: async () =>
					useStore.setState({ newSessionModelLoadState: "ready" }),
				listDirectories: async () => ({ path: "/project", entries: [] }),
				listCheckouts: async () => ({ status: "no_repo", cwd: "/project" }),
			});
			createRoot(document.getElementById("root")).render(
				React.createElement(React.StrictMode, null, React.createElement(App)),
			);
		});
		await page.waitForSelector("textarea");
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 900 });
			expect(await page.locator(".chat-shell__stats-chip").count()).toBe(0);
			await page.getByRole("button", { name: "More session controls", exact: true }).click();
			expect(await page.getByText("usage", { exact: true }).count()).toBe(0);
			expect(await page.getByText("Usage", { exact: true }).count()).toBe(0);
			await page.keyboard.press("Escape");
		}
		await page.setViewportSize({ width: 1280, height: 900 });
		await page.evaluate(async () => {
			const storeUrl = "/src/store.ts";
			const { useStore } = await import(storeUrl);
			const previous = useStore.getState().timelines["chat-session"];
			useStore.setState({
				timelines: {
					"chat-session": {
						...previous,
						streaming: true,
						order: [...previous.order, "reply"],
						byId: {
							...previous.byId,
							reply: {
								id: "reply",
								role: "assistant",
								timestamp: 1001,
								index: 1,
								content: [
									{ type: "text", text: "Looking into it." },
									{ type: "toolCall", id: "browse", name: "browser_snapshot", arguments: {} },
								],
							},
						},
						tools: {
							browse: {
								toolCallId: "browse",
								toolName: "browser_snapshot",
								arguments: {},
								status: "running",
							},
						},
					},
				},
			});
		});
		await page.getByText("Browsing", { exact: true }).waitFor();
		expect(await page.locator(".live-row").count()).toBe(1);
		expect(await page.locator(".tool-card, .turn-fold").count()).toBe(0);
		await page.evaluate(async () => {
			const storeUrl = "/src/store.ts";
			const { useStore } = await import(storeUrl);
			const previous = useStore.getState().timelines["chat-session"];
			useStore.setState({ timelines: { "chat-session": { ...previous, streaming: false } } });
		});
		await page.waitForFunction(() => !document.querySelector(".live-row"));
		const input = page.locator("textarea");
		await input.fill("Keep this chat draft");
		expect(await page.getByRole("button", { name: "Revert this turn" }).count()).toBe(0);
		expect(await page.getByRole("button", { name: "Branch from here" }).count()).toBe(1);
		await page.getByRole("button", { name: "Code", exact: true }).click();
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "", undefined, {
			timeout: 2000,
		});
		await input.fill("Keep this Code draft");
		expect(
			await page.evaluate(
				() => (window as unknown as { bootstrappedCode: boolean }).bootstrappedCode,
			),
		).toBe(true);
		expect(await page.getByRole("button", { name: "Choose folder" }).textContent()).toContain(
			"remembered-code",
		);
		expect(await page.getByRole("button", { name: "Start", exact: true }).isEnabled()).toBe(true);
		await page.getByRole("button", { name: "Chat", exact: true }).click();
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Keep this chat draft",
			undefined,
			{ timeout: 2000 },
		);
		expect(await input.inputValue()).toBe("Keep this chat draft");
		await page.getByRole("button", { name: "Code", exact: true }).click();
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Keep this Code draft",
			undefined,
			{ timeout: 2000 },
		);
		expect(await input.inputValue()).toBe("Keep this Code draft");
		await page.getByRole("button", { name: "Chat", exact: true }).click();
		await page.getByRole("button", { name: "New chat", exact: true }).click();
		const planToggle = page.getByRole("button", { name: /^(Enable|Disable) plan mode$/ });
		expect(await planToggle.count()).toBe(0);
		await page.getByRole("button", { name: "Open settings", exact: true }).first().click();
		await page.waitForFunction(
			() => (window as unknown as { settingsTarget?: unknown }).settingsTarget !== undefined,
		);
		expect(
			await page.evaluate(() => (window as unknown as { settingsTarget: unknown }).settingsTarget),
		).toEqual({ cwd: null, experience: "chat" });
		await page.keyboard.press("Escape");

		const starts = await page.evaluateHandle(async () => {
			const storeUrl = "/src/store.ts";
			const { useStore } = await import(storeUrl);
			const createSession = useStore.getState().createSession;
			const projectIds: unknown[] = [];
			useStore.setState({
				projects: [
					{
						id: "reading",
						name: "Reading",
						instructions: "",
						createdAt: 1,
						experience: "chat",
						sessionIds: [],
					},
				],
				createSession: (...args: unknown[]) => {
					projectIds.push(args[7]);
					return createSession(...args);
				},
			});
			return projectIds;
		});
		const inReading = page.locator(".session-composer__tray").getByRole("button", {
			name: "Reading",
		});
		await inReading.click();
		expect(await inReading.getAttribute("aria-pressed")).toBe("true");
		// The choice belongs to the page it was made on, not to the next one that opens.
		await page.getByRole("button", { name: /^Existing conversation/ }).click();
		await inReading.waitFor({ state: "detached" });
		await page.evaluate(async () => {
			const storeUrl = "/src/store.ts";
			const { useStore } = await import(storeUrl);
			useStore.setState({ selectedSessionId: null });
		});
		expect(await inReading.getAttribute("aria-pressed")).toBe("false");
		await inReading.click();

		await input.fill("Recover failed chat");
		await page.getByRole("button", { name: "Start", exact: true }).click();
		await page.getByText("Creation failed", { exact: true }).waitFor();
		expect(await starts.evaluate((projectIds) => projectIds)).toEqual(["reading"]);
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Recover failed chat",
		);
		expect(await input.inputValue()).toBe("Recover failed chat");

		const startup = await page.evaluateHandle(async () => {
			const storeUrl = "/src/store.ts";
			const { useStore } = await import(storeUrl);
			const state = {
				creates: 0,
				planCalls: [] as unknown[],
				prompts: [] as unknown[],
				releasePlan: () => {},
			};
			const planGate = new Promise<void>((resolve) => {
				state.releasePlan = resolve;
			});
			const { sessions } = useStore.getState();
			useStore.setState({
				createSession: async (cwd: string, experience: string) => {
					const id = `new-code-session-${++state.creates}`;
					useStore.setState({
						selectedSessionId: id,
						sessions: [...sessions, { ...sessions[0], id, cwd, experience, messageCount: 0 }],
					});
					return id;
				},
				setPlanMode: async (mode: string, options: unknown) => {
					state.planCalls.push([mode, options]);
					if (state.planCalls.length === 1) throw new Error("Planning failed");
					await planGate;
				},
				sendPrompt: async (text: string, _images: unknown, sessionId: string) => {
					state.prompts.push([text, sessionId]);
				},
			});
			return state;
		});
		const planOff = page.getByRole("button", { name: "Plan mode", pressed: false });
		const planOn = page.getByRole("button", { name: "Plan mode", pressed: true });
		const newCode = page.getByRole("button", { name: "New session", exact: true });
		const start = page.getByRole("button", { name: "Start", exact: true });
		await page.getByRole("button", { name: "Code", exact: true }).click();
		await newCode.click();
		await planOff.click();
		await planOn.click();
		await planOff.click();
		await planOn.waitFor();
		expect(await startup.evaluate(({ creates }) => creates)).toBe(0);
		await input.fill("Start in Plan mode");
		await start.click();
		await page.getByText("Planning failed", { exact: true }).waitFor();
		await planOn.waitFor();
		await page.waitForFunction(
			() => document.querySelector("textarea")?.value === "Start in Plan mode",
		);
		await start.click();
		await page.waitForFunction((state) => state.planCalls.length === 2, startup);
		expect(await startup.evaluate(({ planCalls }) => planCalls)).toEqual([
			["plan", { sessionId: "new-code-session-1" }],
			["plan", { sessionId: "new-code-session-2" }],
		]);
		expect(await startup.evaluate(({ prompts }) => prompts)).toEqual([]);
		await newCode.click();
		await planOff.click();
		await input.fill("Next Code draft");
		await startup.evaluate(({ releasePlan }) => releasePlan());
		await page.waitForFunction((state) => state.prompts.length > 0, startup);
		expect(await startup.evaluate(({ prompts }) => prompts)).toEqual([
			["Start in Plan mode", "new-code-session-2"],
		]);
		await planOn.waitFor();
		expect(await input.inputValue()).toBe("Next Code draft");
	} finally {
		await page.close();
	}
}, 20_000);

test("a new session opens in place and a failed start hands the prompt back", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.setViewportSize({ width: 1280, height: 800 });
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
			const cssUrl = "/src/index.css";
			await import(cssUrl);
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const appUrl = "/src/App.tsx";
			const storeUrl = "/src/store.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { App } = await import(appUrl);
			const { useStore } = await import(storeUrl);
			localStorage.clear();
			location.hash = "";
			const gate = { open: () => {}, fail: () => {} };
			Object.assign(window, { gate });
			useStore.setState({
				client: null,
				status: "open",
				sessionsLoaded: true,
				sessions: [],
				selectedSessionId: null,
				newSessionCwd: "/project",
				bootstrapNewSession: async () => {},
				loadNewSessionDataForDirectory: async () => {},
				newSessionModels: [{ provider: "p", id: "alpha", thinkingLevels: [] }],
				newSessionModelLoadState: "ready",
				loadModelsForDirectory: async () => {},
				selectSession: async (id: string) => useStore.setState({ selectedSessionId: id }),
				loadTurnRecords: async () => {},
				loadSettingsForDirectory: async () => {},
				listDirectories: async () => ({ path: "/project", entries: [] }),
				listCheckouts: async () => ({ status: "no_repo", cwd: "/project" }),
				createSession: (cwd: string, experience: string) =>
					new Promise<string>((resolve, reject) => {
						gate.fail = () => reject(new Error("Opening failed"));
						gate.open = () => {
							const state = useStore.getState();
							useStore.setState({
								selectedSessionId: "opened",
								historyLoaded: { ...state.historyLoaded, opened: true },
								sessionLoadStates: { ...state.sessionLoadStates, opened: "ready" },
								sessions: [
									{
										id: "opened",
										path: "/opened",
										cwd,
										experience,
										createdAt: 1,
										modifiedAt: 1,
										messageCount: 0,
										sizeBytes: 1,
									},
								],
							});
							resolve("opened");
						};
					}),
				sendPrompt: (text: string, images: unknown[], sessionId: string, files: unknown[]) => {
					const state = useStore.getState();
					useStore.setState({
						outgoing: {
							...state.outgoing,
							[sessionId]: [{ text, images, files, localId: "first" }],
						},
						pending: { ...state.pending, [sessionId]: true },
					});
					return new Promise(() => {});
				},
			});
			createRoot(document.getElementById("root")).render(React.createElement(App));
		});
		const input = page.locator("textarea");
		const bubble = page.locator("article .message-view__user-bubble");
		const place = () =>
			page.evaluate(() => ({
				message: document
					.querySelector("article .message-view__user-bubble")
					?.getBoundingClientRect().top,
				composer: document.querySelector("textarea")?.getBoundingClientRect().top,
			}));

		await input.fill("Open in place");
		await input.press("Enter");
		await bubble.getByText("Open in place").waitFor();
		await page.getByText("Starting the agent", { exact: true }).waitFor();
		await page.evaluate(() => (window as unknown as { gate: { fail(): void } }).gate.fail());
		await page.getByText("Opening failed", { exact: true }).waitFor();
		await page.waitForFunction(() => document.querySelector("textarea")?.value === "Open in place");
		expect(await bubble.count()).toBe(0);

		await input.press("Enter");
		await bubble.getByText("Open in place").waitFor();
		await page.waitForFunction(
			() =>
				document.querySelector("footer")?.getAnimations().length === 0 &&
				!document.querySelector("section > .message-view__user-bubble"),
		);
		const starting = await place();
		await page.evaluate(() => (window as unknown as { gate: { open(): void } }).gate.open());
		await page.getByPlaceholder("Reply to the agent").waitFor();
		expect(await page.getByText("No messages yet.", { exact: true }).count()).toBe(0);
		const opened = await place();
		expect(opened.composer).toBe(starting.composer);
		// The transcript centres a short conversation on whole pixels and the start view does not.
		expect(Math.abs((opened.message ?? 0) - (starting.message ?? 0))).toBeLessThan(1);
	} finally {
		await page.close();
	}
}, 20_000);

test("plan edits retain their source revision while the Code pane is unmounted", async () => {
	const page = await suite.browser.newPage();
	try {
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
				decisions: [],
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const componentUrl = "/src/components/PlanView.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { PlanView } = await import(componentUrl);
			const root = createRoot(document.getElementById("root"));
			const render = (revision: string | null) =>
				root.render(
					revision === null
						? "Chat"
						: React.createElement(
								React.StrictMode,
								null,
								React.createElement(PlanView, {
									sessionId: "shelved-plan-session",
									plan: { mode: "plan" },
									approval: {
										approvalId: revision,
										title: "A draft",
										planContent: `Source ${revision}`,
									},
									roles: [{ role: "default", scope: "global" }],
									loadPlan: async () => undefined,
									loadPlanModelRoles: async () => [],
									resolvePlanApproval: async (approvalId: string, decision: unknown) => {
										(window as unknown as { decisions: unknown[] }).decisions.push({
											approvalId,
											decision,
										});
									},
								}),
							),
				);
			Object.assign(window, { renderPlan: render });
			render("revision-1");
		});
		await page.getByRole("button", { name: "Edit plan", exact: true }).click();
		const editor = page.getByRole("textbox", { name: "Edit plan markdown" });
		await editor.fill("Unsaved plan edits");
		const renderPlan = (revision: string | null) =>
			page.evaluate((next) => {
				(window as unknown as { renderPlan: (value: string | null) => void }).renderPlan(next);
			}, revision);
		await renderPlan(null);
		await editor.waitFor({ state: "detached" });
		expect(
			await page.getByRole("button", { name: "Start implementation", exact: true }).count(),
		).toBe(0);
		await renderPlan("revision-1");
		await editor.waitFor();
		expect(await editor.inputValue()).toBe("Unsaved plan edits");
		expect(
			await page.getByRole("button", { name: "Start implementation", exact: true }).isEnabled(),
		).toBe(true);
		await renderPlan(null);
		await editor.waitFor({ state: "detached" });
		await renderPlan("revision-2");
		await editor.waitFor();
		expect(await editor.inputValue()).toBe("Unsaved plan edits");
		expect(
			await page.getByRole("button", { name: "Start implementation", exact: true }).isDisabled(),
		).toBe(true);
		await page.getByRole("button", { name: "Reload draft", exact: true }).click();
		await page.getByRole("button", { name: "Start implementation", exact: true }).click();
		expect(
			await page.evaluate(() => (window as unknown as { decisions: unknown[] }).decisions),
		).toEqual([
			{
				approvalId: "revision-2",
				decision: { decision: "approve", preserveContext: true, compactBeforeExecute: false },
			},
		]);
	} finally {
		await page.close();
	}
}, 20_000);

test("Chat sidebar filters hidden roles in initial and paginated search results", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const refreshUrl = "/@react-refresh";
			(await import(refreshUrl)).default.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const sidebarUrl = "/src/components/SessionSidebar.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { SessionSidebar } = await import(sidebarUrl);
			const hit = (entryId: string, role: string, snippet: string) => ({
				anchor: { sessionId: "chat", entryId, projection: 0 },
				role,
				snippet,
				matchCount: 3,
			});
			let pageNumber = 0;
			const noop = () => {};
			createRoot(document.getElementById("root")).render(
				React.createElement(SessionSidebar, {
					experience: "chat",
					sessions: [
						{
							id: "chat",
							path: "/chat",
							experience: "chat",
							title: "Chat",
							cwd: "/managed",
							createdAt: 1,
							modifiedAt: 1,
							messageCount: 1,
							sizeBytes: 1,
						},
					],
					selectedSessionId: "chat",
					activity: {},
					awaiting: {},
					unseenSessionResults: {},
					asks: {},
					loaded: true,
					error: null,
					skippedProjects: 0,
					mobileOpen: false,
					onSelect: noop,
					onNewSession: noop,
					onNewSessionHere: noop,
					onOpenSettings: noop,
					mode: "light",
					onSetMode: noop,
					status: "open",
					archivedSessionIds: [],
					sessionFolders: [],
					setSessionFolders: async () => undefined,
					onSetSessionArchived: async () => {},
					onDeleteSession: async () => {},
					onRename: async () => {},
					onListCheckouts: async () => ({ status: "no_repo" }),
					onFetchChanges: async () => ({}),
					onDeleteWorktree: async () => ({}),
					onRefreshSessions: async () => {},
					onSearchTranscripts: async (query: { sessionId?: string }) => ({
						state: { status: "idle" },
						hits: query.sessionId
							? [
									hit(`visible-${++pageNumber}`, "assistant", `Visible page ${pageNumber}`),
									hit("hidden", "toolResult", "Paginated tool secret"),
									hit("custom", "custom", "Paginated custom secret"),
								]
							: [
									hit("first", "assistant", "Visible initial answer"),
									hit("initial-tool", "toolResult", "Initial tool secret"),
									hit("initial-custom", "custom", "Initial custom secret"),
								],
						cursor: query.sessionId && pageNumber === 1 ? { version: 1, after: 3 } : null,
					}),
				}),
			);
		});
		await page.getByRole("textbox", { name: "Search sessions" }).fill("needle");
		await page.getByRole("button", { name: "Search transcripts", exact: true }).click();
		await page.getByText("Visible initial answer", { exact: true }).waitFor();
		expect(await page.getByText("Initial tool secret", { exact: true }).count()).toBe(0);
		expect(await page.getByText("Initial custom secret", { exact: true }).count()).toBe(0);
		await page.getByText("3 matches", { exact: true }).click();
		await page.getByText("Visible page 1", { exact: true }).waitFor();
		await page.getByRole("button", { name: "More transcript results", exact: true }).click();
		await page.getByText("Visible page 2", { exact: true }).waitFor();
		expect(await page.getByText("Paginated tool secret", { exact: true }).count()).toBe(0);
		expect(await page.getByText("Paginated custom secret", { exact: true }).count()).toBe(0);
	} finally {
		await page.close();
	}
});

test("active checkout choices stay in the original repository after cwd is reused", async () => {
	const page = await suite.browser.newPage();
	try {
		await page.route(suite.origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(suite.origin);
		await page.evaluate(async () => {
			const refreshUrl = "/@react-refresh";
			(await import(refreshUrl)).default.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const storeUrl = "/src/store.ts";
			const composerUrl = "/src/components/SessionComposer.tsx";
			const timelineUrl = "/src/lib/timeline.ts";
			const cssUrl = "/src/index.css";
			await import(cssUrl);
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { useStore } = await import(storeUrl);
			const { SessionComposer } = await import(composerUrl);
			const { emptyTimeline } = await import(timelineUrl);
			const noop = () => {};
			useStore.setState({
				sessions: [
					{ id: "active", cwd: "/reused", workspaceOriginCwd: "/origin", repoRoot: "/repo" },
				],
				listCheckouts: async (cwd: string) => ({
					branches: [{ name: "original-main" }, { name: "local-only" }],
					defaultBranch: "original-main",
					status: "repo",
					cwd,
					repoRoot: cwd,
					worktrees:
						cwd === "/repo"
							? [
									{
										path: "/repo",
										branch: Reflect.has(window, "moveRequest") ? "original-main" : "topic",
										isCurrent: true,
										isPrimary: true,
									},
									{ path: "/reused", branch: "old-checkout", isCurrent: false },
								]
							: [{ path: "/unrelated", branch: "unrelated-branch", isCurrent: false }],
				}),
				client: {
					send: async (request: unknown) => {
						Reflect.set(window, "moveRequest", JSON.parse(JSON.stringify(request)));
						return { branch: "topic", cwd: "/topic", stash: "123456789" };
					},
				},
				switchSessionWorkspace: async (sessionId: string, selection: unknown) => {
					Object.assign(window, { switchedCheckout: { sessionId, selection } });
				},
			});
			const container = document.getElementById("root");
			if (!container) throw new Error("Missing test root");
			container.style.padding = "420px 32px 0";
			createRoot(container).render(
				React.createElement(SessionComposer, {
					mode: "session",
					experience: "code",
					sessionId: "active",
					branchLabel: "old-checkout",
					timeline: emptyTimeline(),
					pending: false,
					queued: [],
					models: [],
					modelLoadState: "ready",
					modelSwitching: false,
					onLoadModels: noop,
					onPickModel: noop,
					onSend: noop,
					onAbort: noop,
					onSteer: noop,
					onFollowUp: noop,
				}),
			);
		});
		const picker = page.getByRole("button", { name: "Checkout", exact: true });
		await picker.click();
		await page.getByRole("button", { name: "Move to worktree" }).click();
		await page.getByText("Changes kept in stash 1234567; apply them in /topic").waitFor();
		expect(await page.evaluate(() => Reflect.get(window, "moveRequest"))).toEqual({
			command: "moveMainCheckout",
			cwd: "/repo",
		});
		await page.getByRole("option", { name: "original-main /repo" }).waitFor({ timeout: 5000 });
		expect(await page.getByRole("option", { name: /old-checkout/u }).count()).toBe(0);
		expect(await page.getByText("unrelated-branch", { exact: true }).count()).toBe(0);
		await page.getByRole("textbox", { name: "Filter checkouts" }).fill("/repo");
		expect(await page.getByRole("option", { name: "original-main /repo" }).count()).toBe(1);
		// Not by role: the base branch menu has an option of the same name.
		const localOnly = page.locator(".picker__name", { hasText: "local-only" });
		expect(await localOnly.count()).toBe(0);
		await page.getByRole("textbox", { name: "Filter checkouts" }).fill("local-only");
		await localOnly.click();
		expect(
			await page.evaluate(
				() => (window as unknown as { switchedCheckout: unknown }).switchedCheckout,
			),
		).toEqual({
			sessionId: "active",
			selection: { branch: "local-only" },
		});
		await picker.click();
		await page.getByRole("textbox", { name: "New branch name" }).fill("feature/new");
		const base = page.getByRole("combobox", { name: "Base branch" });
		expect(await base.inputValue()).toBe("original-main");
		await base.selectOption("local-only");
		await page.getByRole("button", { name: "Create and use" }).click();
		expect(
			await page.evaluate(
				() => (window as unknown as { switchedCheckout: unknown }).switchedCheckout,
			),
		).toEqual({
			sessionId: "active",
			selection: { branch: "feature/new", baseBranch: "local-only" },
		});
	} finally {
		await page.close();
	}
}, 20_000);
