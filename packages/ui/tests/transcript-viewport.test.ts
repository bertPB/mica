import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
let browser: typeof suite.browser;
let origin: string;
beforeAll(async () => {
	await suite.start();
	({ browser, origin } = suite);
}, 60_000);
afterAll(() => suite.stop(), 60_000);

test("measured rows bound mounting, preserve disclosure, focus and selection, prepend and remeasure", async () => {
	const page = await browser.newPage();
	try {
		await page.route(origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }),
		);
		await page.goto(origin);
		await page.evaluate(async () => {
			const url = "/@react-refresh";
			const refresh = (await import(url)).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
		});
		const result = await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js",
				domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const viewportUrl = "/src/components/TranscriptViewport.tsx",
				detailsUrl = "/src/components/TranscriptDetails.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { TranscriptViewport } = await import(viewportUrl);
			const { TranscriptDetails } = await import(detailsUrl);
			const root = createRoot(document.getElementById("root"));
			const style = document.createElement("style");
			style.textContent =
				".transcript-viewport { overflow-anchor:none } .transcript-viewport__row { display:flow-root }";
			document.head.append(style);
			const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 200));
			const scrollRef = React.createRef();
			let rows = Array.from({ length: 2000 }, (_, index) => `row:${index}`);
			const rowKey = (row: string) => row;
			const renderRow = (row: string) =>
				React.createElement(
					"div",
					{ style: { minHeight: 100, display: "flow-root" } },
					row === "row:1" ? null : React.createElement("button", null, row),
					React.createElement("p", null, `${row} selectable prose `.repeat(20)),
					row === "row:1"
						? null
						: React.createElement(
								TranscriptDetails,
								{ disclosureKey: row },
								React.createElement("summary", null, "disclose"),
								React.createElement("p", null, "saved body"),
							),
				);
			const render = (targetKey?: string) =>
				root.render(
					React.createElement(
						"div",
						{ ref: scrollRef, style: { height: 300, width: 600, overflow: "auto" } },
						React.createElement("div", { id: "preceding", style: { height: 0 } }),
						React.createElement(TranscriptViewport, {
							viewId: "fixture",
							rows,
							rowKey,
							scrollRef,
							renderRow,
							target: targetKey && { key: targetKey },
						}),
					),
				);
			render();
			await settle();
			const reader = scrollRef.current as HTMLElement;
			Object.assign(window, {
				fixtureReader: reader,
				fixturePrepend: () => {
					rows = [...Array.from({ length: 20 }, (_, index) => `older:${index}`), ...rows];
					render();
				},
				fixtureReset: () => {
					rows = ["replacement"];
					render();
				},
				fixtureNavigate: () => render("row:1500"),
			});
			const count = () => document.querySelectorAll("[data-transcript-row]").length;
			const initialCount = count();
			const summary = document.querySelector<HTMLElement>("summary");
			if (!summary) throw new Error("No initial row");
			return { initialCount };
		});
		expect(result.initialCount).toBeLessThan(30);
		await page.locator("summary").first().click();
		await page.locator("button").first().focus();
		await page.evaluate(() => {
			const reader = (window as unknown as { fixtureReader: HTMLElement }).fixtureReader;
			reader.scrollTop = 150000;
		});
		await page.waitForTimeout(300);
		expect(await page.locator('[data-transcript-row="row:0"]').count()).toBe(1);
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("row:0");
		expect(await page.locator("[data-transcript-row]").count()).toBeLessThan(35);
		await page.keyboard.press("Tab");
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("disclose");
		await page.keyboard.press("Tab");
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("row:2");
		await page.evaluate(() => {
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.scrollTop = 150000;
		});
		await page.waitForTimeout(300);
		await page.keyboard.press("Shift+Tab");
		expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("disclose");
		await page.evaluate(() => {
			(document.activeElement as HTMLElement).blur();
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.scrollTop = 150000;
		});
		await page.waitForTimeout(100);
		expect(await page.locator('[data-transcript-row="row:0"]').count()).toBe(0);
		await page.evaluate(() => {
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.scrollTop = 0;
		});
		await page.waitForTimeout(300);
		expect(
			await page
				.locator('[data-transcript-row="row:0"] details')
				.evaluate((element) => (element as HTMLDetailsElement).open),
		).toBe(true);
		const selected = await page.evaluate(() => {
			const first = document.querySelector('[data-transcript-row="row:0"] p')?.firstChild;
			const last = document.querySelector('[data-transcript-row="row:2"] p')?.firstChild;
			if (!first || !last) throw new Error("Missing selection endpoints");
			const range = document.createRange();
			range.setStart(first, 0);
			range.setEnd(last, 20);
			const selection = document.getSelection();
			selection?.removeAllRanges();
			selection?.addRange(range);
			return selection?.toString();
		});
		await page.waitForTimeout(100);
		await page.evaluate(() => {
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.scrollTop = 200000;
		});
		await page.waitForTimeout(300);
		expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selected);
		await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
		await page.keyboard.press("Control+c");
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(selected);
		const counts = await page.locator("[data-transcript-row]").count();
		expect(counts).toBeLessThan(40);
		console.log(
			`2000-row fixture mounted: initial=${result.initialCount}, selection-pinned=${counts}`,
		);
		await page.evaluate(() => {
			document.getSelection()?.removeAllRanges();
		});
		await page.waitForTimeout(300);
		await page.evaluate(() => {
			(window as unknown as { fixtureNavigate: () => void }).fixtureNavigate();
		});
		await page.waitForTimeout(300);
		expect(await page.locator('[data-transcript-row="row:1500"]').count()).toBe(1);
		const wideHeight = await page
			.locator('[data-transcript-row="row:1500"]')
			.evaluate((element) => element.getBoundingClientRect().height);
		await page.evaluate(() => {
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.style.width = "300px";
		});
		await page.waitForTimeout(300);
		const narrowHeight = await page
			.locator('[data-transcript-row="row:1500"]')
			.evaluate((element) => element.getBoundingClientRect().height);
		expect(narrowHeight).toBeGreaterThan(wideHeight);
		expect(await page.locator("[data-transcript-row]").count()).toBeLessThan(35);
		await page.evaluate(() => {
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.scrollTop = 0;
		});
		await page.waitForTimeout(200);
		const before = await page
			.locator('[data-transcript-row="row:0"]')
			.evaluate((element) => element.getBoundingClientRect().top);
		await page.evaluate(() => {
			(window as unknown as { fixturePrepend: () => void }).fixturePrepend();
		});
		await page.waitForTimeout(300);
		const after = await page
			.locator('[data-transcript-row="row:0"]')
			.evaluate((element) => element.getBoundingClientRect().top);
		expect(Math.abs(after - before)).toBeLessThan(3);
		await page.evaluate(() => {
			(window as unknown as { fixtureReset: () => void }).fixtureReset();
		});
		await page.waitForTimeout(300);
		expect(await page.locator('[data-transcript-row="replacement"]').count()).toBe(1);
		expect(await page.locator('[data-transcript-row="row:0"]').count()).toBe(0);
		expect(await page.locator("[data-transcript-row]").count()).toBeLessThan(35);
		await page.evaluate(() => {
			(window as unknown as { fixturePrepend: () => void }).fixturePrepend();
			const preceding = document.getElementById("preceding");
			if (!preceding) throw new Error("Missing preceding content");
			preceding.style.height = "20000px";
		});
		await page.waitForTimeout(300);
		await page.evaluate(() => {
			const preceding = document.getElementById("preceding");
			if (!preceding) throw new Error("Missing preceding content");
			preceding.style.height = "0px";
			(window as unknown as { fixtureReader: HTMLElement }).fixtureReader.scrollTop = 1000;
		});
		await page.waitForTimeout(300);
		expect(
			await page.evaluate(() => {
				const reader = (
					window as unknown as { fixtureReader: HTMLElement }
				).fixtureReader.getBoundingClientRect();
				return [...document.querySelectorAll("[data-transcript-row]")].some((row) => {
					const rect = row.getBoundingClientRect();
					return rect.top < reader.bottom && rect.bottom > reader.top;
				});
			}),
		).toBe(true);
	} finally {
		await page.close();
	}
}, 30_000);

test("main and helper transcripts navigate mounted targets, retain folds and follow only at the tail", async () => {
	const page = await browser.newPage();
	try {
		await page.route(origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' }),
		);
		await page.goto(origin);
		await page.evaluate(async () => {
			const url = "/@react-refresh";
			const refresh = (await import(url)).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const reactUrl = "/node_modules/.vite/deps/react.js",
				domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const chatUrl = "/src/components/ChatView.tsx",
				helperUrl = "/src/components/SubagentTranscript.tsx",
				timelineUrl = "/src/lib/timeline.ts",
				cssUrl = "/src/index.css";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { ChatView } = await import(chatUrl);
			const { SubagentTranscript } = await import(helperUrl);
			const { emptyTimeline, applyHistory } = await import(timelineUrl);
			const settingsUrl = "/src/lib/gui-settings.ts";
			const { useGuiSettings } = await import(settingsUrl);
			useGuiSettings.setState({ hideReasoning: true, collapseAgentActions: true });
			await import(cssUrl);
			const style = document.createElement("style");
			style.textContent =
				"#root { height:700px; display:flex } .chat-view__reader { flex:none; height:400px }";
			document.head.append(style);
			const root = createRoot(document.getElementById("root"));
			const motionUrl = "/node_modules/.vite/deps/motion_react.js";
			const { LazyMotion, domAnimation } = await import(motionUrl);
			const render = (element: unknown) =>
				root.render(
					React.createElement(LazyMotion, { features: domAnimation, strict: true }, element),
				);
			// One long turn, so the stack of folded ones never covers what is clicked.
			const messages = Array.from({ length: 400 }, (_, turn) => [
				{
					id: `msg:${turn * 4}`,
					index: turn * 4,
					role: turn === 0 ? "user" : "assistant",
					timestamp: turn * 1000,
					content: [{ type: "text", text: `needle:${turn} prompt` }],
				},
				{
					id: `msg:${turn * 4 + 1}`,
					index: turn * 4 + 1,
					role: "assistant",
					timestamp: turn * 1000 + 100,
					content: [
						{
							type: "toolCall",
							id: `call:${turn}`,
							name: "read",
							arguments: { path: `/fixture/${turn}` },
						},
					],
				},
				{
					id: `msg:${turn * 4 + 2}`,
					index: turn * 4 + 2,
					role: "toolResult",
					toolCallId: `call:${turn}`,
					toolName: "read",
					isError: false,
					timestamp: turn * 1000 + 200,
					content: [{ type: "text", text: `output:${turn}` }],
				},
				{
					id: `msg:${turn * 4 + 3}`,
					index: turn * 4 + 3,
					role: "assistant",
					timestamp: turn * 1000 + 300,
					content: [{ type: "text", text: `answer:${turn} `.repeat(30) }],
				},
			]).flat();
			messages[1].content = Array.from({ length: 8 }, (_, index) => ({
				type: "toolCall",
				id: index === 0 ? "call:0" : `call:0:${index}`,
				name: "read",
				arguments: { path: `/fixture/0/${index}` },
			}));
			messages[1].content.unshift({ type: "thinking", thinking: "hiddenneedle:0" });
			messages[messages.length - 1].index = 1600;
			messages.splice(
				messages.length - 1,
				0,
				Object.assign({}, messages.at(-1), {
					content: [{ type: "text", text: "Source helper" }],
					id: "msg:1599",
					index: 1599,
					role: "custom",
					display: true,
					customType: "subagent-notification",
					details: { id: "call:0", status: "completed", description: "Source helper" },
				}),
			);
			for (const message of messages) {
				message.id = `msg:${message.index + 80}`;
				message.index += 80;
			}
			const callbacks = Object.fromEntries(
				[
					"onAnswerAsk",
					"onChatAboutAsk",
					"onSend",
					"onAbort",
					"onDismissError",
					"onDismissExtensionNotices",
					"onLoadOlder",
					"onReload",
					"onResolveApproval",
					"onLoadModels",
					"onPickModel",
					"onSteer",
					"onFollowUp",
					"onLoadCommands",
				].map((name) => [name, async () => {}]),
			);
			const props = {
				...callbacks,
				sessionId: "fixture",
				timeline: applyHistory(emptyTimeline(), messages),
				compactedMessages: [],
				sessionLoadState: "ready",
				pending: false,
				historyLoaded: true,
				outgoing: [],
				queued: [],
				ask: null,
				extensionNotices: [],
				consumeRestoredDraft: () => null,
				hasOlder: false,
				loadingOlder: false,
				actions: [],
				models: [],
				modelLoadState: "idle",
				modelSwitching: false,
				commands: [],
				onFetchSubagentTranscript: async () => ({
					sessionFile: "",
					nextByte: 0,
					reset: true,
					messages,
				}),
				onLoadOlder: async () =>
					render(
						React.createElement(ChatView, {
							...props,
							hasOlder: false,
							timeline: applyHistory(
								props.timeline,
								Array.from({ length: 80 }, (_, index) => ({
									id: `msg:${index}`,
									index,
									timestamp: index,
									role: "assistant",
									content: [{ type: "text", text: `older:${index}` }],
								})),
							),
						}),
					),
			};
			render(React.createElement(ChatView, props));
			Object.assign(window, {
				fixtureHistory: () =>
					render(
						React.createElement(ChatView, {
							...props,
							resolvedHistory: {
								anchor: { sessionId: "fixture", entryId: "entry", projection: 0 },
								leafId: "entry",
								onSelectedBranch: true,
								compacted: false,
								messageIds: [messages[0].id],
								page: {
									messages: [messages[0]],
									totalMessages: 1,
									hasOlder: false,
									cursor: { leafId: "entry", version: "v", compacted: false },
									anchors: [],
								},
							},
						}),
					),
				fixtureReturn: () => render(React.createElement(ChatView, props)),
				fixtureHasOlder: () => render(React.createElement(ChatView, { ...props, hasOlder: true })),
				fixtureGrow: () => {
					const id = props.timeline.order.at(-1);
					const tail = props.timeline.byId[id];
					props.timeline = {
						...props.timeline,
						streaming: true,
						byId: {
							...props.timeline.byId,
							[id]: {
								...tail,
								content: [
									{ type: "text", text: `${tail.content[0].text}${"streamed tail ".repeat(400)}` },
								],
							},
						},
					};
					render(React.createElement(ChatView, props));
				},
				fixtureGrowHelper: () => {
					const column = document.querySelector(".subagent-transcript__run");
					const text = document.createElement("p");
					text.textContent = "helper streamed tail ".repeat(400);
					column?.append(text);
				},
				fixtureReplace: () =>
					render(
						React.createElement(ChatView, {
							...props,
							timeline: applyHistory(
								props.timeline,
								[
									{
										...messages[0],
										id: "msg:9999",
										index: 9999,
										content: [{ type: "text", text: "rewound branch" }],
									},
								],
								[],
								{ replaceMessages: true },
							),
						}),
					),
				fixtureHelper: () =>
					render(
						React.createElement(SubagentTranscript, {
							run: {
								id: "helper",
								toolCallId: "parent-call",
								state: "running",
								description: "Fixture helper",
							},
							depth: 0,
							onFetch: props.onFetchSubagentTranscript,
							onClose: () => {},
							onOpenSubagent: () => {},
							onRevealToolCall: (id: string) => {
								document.body.dataset.sourceCall = id;
							},
							revealCallId: "call:0",
						}),
					),
			});
		});
		await page.waitForTimeout(800);
		const mainCount = await page.locator("[data-transcript-row]").count();
		expect(mainCount).toBeLessThan(45);
		const atTail = () =>
			page
				.locator(".chat-view__reader")
				.evaluate(
					(reader) => Math.abs(reader.scrollHeight - reader.clientHeight - reader.scrollTop) < 3,
				);
		expect(await atTail()).toBe(true);
		await page.evaluate(() => {
			(window as unknown as { fixtureGrow: () => void }).fixtureGrow();
		});
		const tailRow = await page.locator("[data-transcript-row]").last().elementHandle();
		await page.waitForTimeout(300);
		expect(await atTail()).toBe(true);
		expect(await tailRow?.evaluate((element) => element.isConnected)).toBe(true);
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 0;
		});
		await page.waitForTimeout(300);
		await page.locator(".turn-fold__row").first().click();
		await page.waitForTimeout(500);
		await page.locator(".turn-fold__more").first().click();
		await page.locator('[data-tool-call-id="call:0"] summary').click();
		await page.evaluate(() => {
			(document.activeElement as HTMLElement).blur();
		});
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 80000;
		});
		await page.waitForTimeout(300);
		expect(await page.locator('[data-transcript-row="run:msg:81"]').count()).toBe(0);
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 0;
		});
		await page.waitForTimeout(300);
		expect(await page.locator(".turn-fold__row").first().getAttribute("aria-expanded")).toBe(
			"true",
		);
		expect(
			await page.locator('[data-transcript-row="run:msg:81"] [data-tool-call-id]').count(),
		).toBe(8);
		expect(
			await page
				.locator('[data-tool-call-id="call:0"] details')
				.evaluate((element) => (element as HTMLDetailsElement).open),
		).toBe(true);
		await page.evaluate(() => {
			(window as unknown as { fixtureGrow: () => void }).fixtureGrow();
		});
		await page.waitForTimeout(300);
		expect(
			await page.locator(".chat-view__reader").evaluate((reader) => reader.scrollTop),
		).toBeLessThan(3);
		await page.getByRole("button", { name: "jump to live", exact: true }).click();
		await page.waitForTimeout(800);
		expect(await atTail()).toBe(true);
		await page.keyboard.press("Control+f");
		await page.locator(".chat-view__search-input").fill("needle:0 prompt");
		await page.waitForTimeout(500);
		expect(await page.locator('[data-message-id="msg:80"]').count()).toBe(1);
		expect(
			await page.locator('[data-message-id="msg:80"]').evaluate((element) => {
				const reader = document.querySelector(".chat-view__reader")?.getBoundingClientRect();
				const target = element.getBoundingClientRect();
				return reader && target.top >= reader.top && target.bottom <= reader.bottom;
			}),
		).toBe(true);
		await page.locator(".chat-view__search-input").fill("output:0");
		await page.waitForTimeout(500);
		expect(
			await page
				.locator('[data-tool-call-id="call:0"] details')
				.evaluate((element) => (element as HTMLDetailsElement).open),
		).toBe(true);
		await page.locator(".chat-view__search-input").fill("hiddenneedle:0");
		await page.waitForTimeout(500);
		expect(
			await page
				.locator('[data-message-id="msg:81"] .message-view__reasoning')
				.evaluate((element) => (element as HTMLDetailsElement).open),
		).toBe(true);
		await page.keyboard.press("Escape");
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 0;
		});
		await page.waitForTimeout(300);
		await page.keyboard.press("Control+f");
		await page.locator(".chat-view__search-input").fill("Source helper");
		await page.waitForTimeout(300);
		await page.locator("button.work-row", { hasText: "Source helper" }).click();
		await page.waitForTimeout(500);
		await page.locator('.subagent-transcript__parent-link[title="call:0"]').click();
		await page.waitForTimeout(500);
		await page.locator('[data-transcript-row="run:msg:81"] .turn-fold__row').click();
		await page.waitForTimeout(300);
		expect(
			await page
				.locator('[data-transcript-row="run:msg:81"] .turn-fold__row')
				.getAttribute("aria-expanded"),
		).toBe("false");
		await page.evaluate(() =>
			(window as unknown as { fixtureHistory: () => void }).fixtureHistory(),
		);
		await page.waitForTimeout(300);
		await page.evaluate(() => (window as unknown as { fixtureReturn: () => void }).fixtureReturn());
		await page.waitForTimeout(500);
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 0;
		});
		await page.waitForTimeout(300);
		expect(
			await page
				.locator('[data-transcript-row="run:msg:81"] .turn-fold__row')
				.getAttribute("aria-expanded"),
		).toBe("false");
		await page.keyboard.press("Control+f");
		await page.locator(".chat-view__search-input").fill("answer:300");
		await page.waitForTimeout(500);
		expect(await page.locator('[data-message-id="msg:1283"]').count()).toBe(1);
		expect(
			await page.locator('[data-message-id="msg:1283"]').evaluate((element) => {
				const reader = document.querySelector(".chat-view__reader")?.getBoundingClientRect();
				const rect = element.getBoundingClientRect();
				return reader && rect.bottom > reader.top && rect.top < reader.bottom;
			}),
		).toBe(true);
		await page.keyboard.press("Escape");
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 1000;
		});
		await page.evaluate(() =>
			(window as unknown as { fixtureHasOlder: () => void }).fixtureHasOlder(),
		);
		await page.waitForTimeout(300);
		expect(await page.getByText("older:79", { exact: true }).count()).toBe(0);
		// Older turns come by themselves once the reader is near the top, and move nothing.
		await page.locator(".chat-view__reader").evaluate((reader) => {
			reader.scrollTop = 20;
		});
		const beforeOlder = await page
			.locator('[data-message-id="msg:80"]')
			.evaluate((element) => element.getBoundingClientRect().top);
		await page.getByText("older:79", { exact: true }).first().waitFor({ state: "attached" });
		await page.waitForTimeout(500);
		const afterOlder = await page
			.locator('[data-message-id="msg:80"]')
			.evaluate((element) => element.getBoundingClientRect().top);
		expect(Math.abs(afterOlder - beforeOlder)).toBeLessThan(3);
		await page.evaluate(() => {
			(window as unknown as { fixtureReplace: () => void }).fixtureReplace();
		});
		await page.waitForTimeout(300);
		expect(await page.locator("[data-transcript-row]", { hasText: "rewound branch" }).count()).toBe(
			1,
		);
		expect(await page.locator('[data-message-id="msg:80"]').count()).toBe(0);
		await page.evaluate(() => {
			(window as unknown as { fixtureHelper: () => void }).fixtureHelper();
		});
		await page.waitForTimeout(600);
		const helperCount = await page.locator("[data-transcript-row]").count();
		expect(helperCount).toBeLessThan(45);
		expect(await page.locator('[data-tool-call-id="call:0"]').count()).toBe(1);
		expect(
			await page.locator('[data-tool-call-id="call:0"]').evaluate((element) => {
				const reader = document
					.querySelector(".subagent-transcript__scroll")
					?.getBoundingClientRect();
				const target = element.getBoundingClientRect();
				return reader && target.bottom > reader.top && target.top < reader.bottom;
			}),
		).toBe(true);
		await page.locator('.subagent-transcript__parent-link[title="parent-call"]').click();
		expect(await page.evaluate(() => document.body.dataset.sourceCall)).toBe("parent-call");
		await page.getByRole("button", { name: "jump to live", exact: true }).click();
		await page.waitForTimeout(300);
		await page.evaluate(() => {
			(window as unknown as { fixtureGrowHelper: () => void }).fixtureGrowHelper();
		});
		await page.waitForTimeout(300);
		const helperAtTail = () =>
			page
				.locator(".subagent-transcript__scroll")
				.evaluate(
					(reader) => Math.abs(reader.scrollHeight - reader.clientHeight - reader.scrollTop) < 3,
				);
		expect(await helperAtTail()).toBe(true);
		await page.locator(".subagent-transcript__scroll").evaluate((reader) => {
			reader.scrollTop = 0;
		});
		await page.waitForTimeout(300);
		await page.evaluate(() => {
			(window as unknown as { fixtureGrowHelper: () => void }).fixtureGrowHelper();
		});
		await page.waitForTimeout(300);
		expect(
			await page.locator(".subagent-transcript__scroll").evaluate((reader) => reader.scrollTop),
		).toBeLessThan(3);
		await page.getByRole("button", { name: "jump to live", exact: true }).click();
		await page.waitForTimeout(300);
		expect(await helperAtTail()).toBe(true);
		console.log(`1600-message fixture mounted: main=${mainCount}, helper=${helperCount}`);
	} finally {
		await page.close();
	}
}, 30_000);

test("skill, receipt and file diff choices survive transcript row remounts", async () => {
	const page = await browser.newPage();
	try {
		await page.route(origin, (route) =>
			route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
		);
		await page.goto(origin);
		await page.evaluate(async () => {
			const refresh = (await import("/@react-refresh")).default;
			refresh.injectIntoGlobalHook(window);
			Object.assign(window, {
				$RefreshReg$: () => {},
				$RefreshSig$: () => (type: unknown) => type,
				__vite_plugin_react_preamble_installed__: true,
			});
			const React = (await import("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await import("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { MessageView } = await import("/src/components/MessageView.tsx");
			const { ToolCard } = await import("/src/components/ToolCard.tsx");
			const { TranscriptDisclosure, TranscriptDisclosureContext } = await import(
				"/src/lib/transcript-disclosure.ts"
			);
			const store = new TranscriptDisclosure();
			const root = createRoot(document.getElementById("root"));
			const render = (mounted: boolean) =>
				root.render(
					React.createElement(
						TranscriptDisclosureContext.Provider,
						{ value: store },
						mounted
							? [
									React.createElement(MessageView, {
										key: "skill",
										tools: {},
										message: {
											id: "msg:1",
											index: 1,
											role: "user",
											timestamp: 0,
											content: [
												{
													type: "text",
													text: '<skill name="test" location="/test">\nReferences are relative to /test\n\nInstructions\n</skill>',
												},
											],
										},
									}),
									React.createElement(ToolCard, {
										key: "receipt",
										callId: "receipt",
										name: "task",
										args: {},
										open: true,
										activity: {
											toolCallId: "receipt",
											toolName: "task",
											arguments: {},
											status: "ok",
											output: "Receipt",
										},
									}),
									React.createElement(ToolCard, {
										key: "edit",
										callId: "edit",
										name: "edit",
										args: {},
										open: true,
										activity: {
											toolCallId: "edit",
											toolName: "edit",
											arguments: {},
											status: "ok",
											details: { diff: "@@ -1 +1 @@\n-old\n+new", path: "file.ts" },
										},
									}),
								]
							: null,
					),
				);
			render(true);
			Object.assign(window, {
				fixtureUnmount: () => render(false),
				fixtureRemount: () => render(true),
			});
		});
		await page.waitForTimeout(300);
		await page.locator(".message-view__skill > summary").click();
		const receipt = page.locator("details", {
			has: page.locator(":scope > summary", { hasText: "Details" }),
		});
		await receipt.locator(":scope > summary").click();
		await page.locator(".diff-view__file > summary").click();
		await page.evaluate(() =>
			(window as unknown as { fixtureUnmount: () => void }).fixtureUnmount(),
		);
		await page.waitForTimeout(100);
		await page.evaluate(() =>
			(window as unknown as { fixtureRemount: () => void }).fixtureRemount(),
		);
		await page.waitForTimeout(300);
		for (const details of [page.locator(".message-view__skill"), receipt]) {
			expect(await details.evaluate((element) => (element as HTMLDetailsElement).open)).toBe(true);
		}
		expect(
			await page
				.locator(".diff-view__file")
				.evaluate((element) => (element as HTMLDetailsElement).open),
		).toBe(false);
	} finally {
		await page.close();
	}
}, 20_000);
