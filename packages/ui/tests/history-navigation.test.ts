import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupChromium } from "./chromium-harness.ts";

const suite = setupChromium();
const harness = suite.blankPage;
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

test("returning from history to the same live reader positions the tail and follows streaming DOM growth", async () => {
	const page = await harness();
	try {
		const result = await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const chatUrl = "/src/components/ChatView.tsx";
			const timelineUrl = "/src/lib/timeline.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { ChatView } = await import(chatUrl);
			const { emptyTimeline } = await import(timelineUrl);
			const root = createRoot(document.getElementById("root"));
			const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 100));
			const style = document.createElement("style");
			style.textContent =
				".chat-view__reader { height: 200px; overflow:auto } .chat-view__turns { min-height: 900px }";
			document.head.append(style);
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
			const message = {
				role: "user",
				id: "msg:0",
				index: 0,
				timestamp: 0,
				content: [{ type: "text", text: "history match" }],
			};
			const props = {
				...callbacks,
				sessionId: "session-a",
				timeline: emptyTimeline(),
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
					reset: false,
					messages: [],
				}),
			};
			const history = {
				anchor: { sessionId: "session-a", entryId: "entry", projection: 0 },
				leafId: "entry",
				onSelectedBranch: true,
				compacted: false,
				messageIds: [message.id],
				page: {
					messages: [message],
					totalMessages: 1,
					hasOlder: false,
					cursor: { leafId: "entry", version: "v", compacted: false },
					anchors: [],
				},
			};
			root.render(React.createElement(ChatView, props));
			await settle();
			const oldColumn = document.querySelector(".chat-view__reading-column");
			root.render(React.createElement(ChatView, { ...props, resolvedHistory: history }));
			await settle();
			root.render(React.createElement(ChatView, props));
			await settle();
			const reader = document.querySelector<HTMLElement>(".chat-view__reader");
			const column = document.querySelector<HTMLElement>(".chat-view__reading-column");
			const turns = column?.querySelector<HTMLElement>(".chat-view__turns");
			if (!reader || !turns) throw new Error("Live reader did not remount");
			const atTail = () =>
				Math.abs(reader.scrollTop - (reader.scrollHeight - reader.clientHeight)) < 2;
			const positioned = atTail();
			const streaming = document.createElement("div");
			streaming.style.whiteSpace = "pre-wrap";
			const text = document.createTextNode("delta\n");
			streaming.append(text);
			turns.append(streaming);
			await settle();
			text.appendData("streaming delta\n".repeat(150));
			await settle();
			const followed = atTail();
			reader.scrollTop = 100;
			reader.dispatchEvent(new Event("scroll", { bubbles: true }));
			await settle();
			text.appendData("more streaming delta\n".repeat(150));
			await settle();
			const stayed = Math.abs(reader.scrollTop - 100) < 2;
			root.unmount();
			return { remounted: oldColumn !== column, positioned, followed, stayed };
		});
		expect(result).toEqual({ remounted: true, positioned: true, followed: true, stayed: true });
	} finally {
		await page.close();
	}
}, 20_000);

test("opening a conversation paints its end first, and an identical fresh page changes nothing", async () => {
	const page = await harness();
	try {
		const result = await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const chatUrl = "/src/components/ChatView.tsx";
			const timelineUrl = "/src/lib/timeline.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { ChatView } = await import(chatUrl);
			const { applyHistory, emptyTimeline } = await import(timelineUrl);
			const style = document.createElement("style");
			style.textContent =
				".chat-view__reader { height: 500px; overflow: auto; overflow-anchor: none } .transcript-viewport__row { display: flow-root } .chat-view__reader-end { height: var(--bottom-overlay-height, 0px) }";
			document.head.append(style);
			// Uneven rows: a height estimate is far off, most of all for a long one above short ones.
			// One turn, because older turns fold away and there would be nothing to scroll through.
			const conversation = (name: string) =>
				Array.from({ length: 40 }, (_, index) => ({
					id: `msg:${index}`,
					index,
					role: index === 0 ? "user" : "assistant",
					timestamp: index,
					content: [
						{
							type: "text",
							text:
								index === 39
									? `${name} end`
									: `${name} ${index}\n\n${"A paragraph.\n\n".repeat(index % 2 === 0 ? 1 : index % 8 === 7 ? 200 : (index * 7) % 20)}`,
						},
					],
				}));
			const props = {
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
				onLoadCommands: async () => {},
				onLoadModels: async () => {},
			};
			const ask = {
				askId: "ask",
				questions: [
					{ id: "q", question: "Which one?", options: [{ label: "One" }, { label: "Two" }] },
				],
			};
			const root = createRoot(document.getElementById("root"));
			const timelines: Record<string, unknown> = {
				a: applyHistory(emptyTimeline(), conversation("a")),
				b: applyHistory(emptyTimeline(), conversation("b")),
			};
			const show = (sessionId: string) =>
				root.render(
					React.createElement(ChatView, {
						...props,
						sessionId,
						timeline: timelines[sessionId],
						// Drawn over the end, which moves the end down by its height.
						ask: sessionId === "b" ? ask : null,
					}),
				);
			const reader = () => document.querySelector(".chat-view__reader") as HTMLElement;
			const paint = () => {
				const box = reader().getBoundingClientRect();
				const seen = [...reader().querySelectorAll<HTMLElement>("[data-transcript-row]")].filter(
					(row) => {
						const rect = row.getBoundingClientRect();
						return rect.bottom > box.top + 1 && rect.top < box.bottom - 1;
					},
				);
				const view = reader().querySelector<HTMLElement>("[data-transcript-view]");
				const last = seen.at(-1);
				return {
					session: view?.dataset.transcriptView,
					last: last?.dataset.transcriptRow,
					top: last ? Math.round(last.getBoundingClientRect().top) : null,
				};
			};
			/** What each of the next frames painted: a message posted in a frame runs after its paint. */
			const frames = async (count: number) => {
				const painted: Array<ReturnType<typeof paint>> = [];
				for (let index = 0; index < count; index += 1)
					painted.push(
						await new Promise((resolve) =>
							requestAnimationFrame(() => {
								const channel = new MessageChannel();
								channel.port1.onmessage = () => resolve(paint());
								channel.port2.postMessage(null);
							}),
						),
					);
				return painted;
			};
			show("a");
			await frames(30);
			const switches = [];
			for (const session of ["b", "a", "b"]) {
				// A reader who left the last conversation part way up still opens this one at its end.
				reader().scrollTop = 200;
				await frames(5);
				show(session);
				const painted = (await frames(30)).filter((frame) => frame.session === session);
				switches.push([...new Set(painted.map((frame) => JSON.stringify(frame)))]);
			}
			const rows = [...reader().querySelectorAll("[data-transcript-row]")];
			const top = reader().scrollTop;
			const mutations: string[] = [];
			const observer = new MutationObserver((records) =>
				mutations.push(...records.map((record) => record.type)),
			);
			observer.observe(reader(), {
				attributes: true,
				characterData: true,
				childList: true,
				subtree: true,
			});
			timelines.b = applyHistory(timelines.b, structuredClone(conversation("b")), [], {
				replaceMessages: true,
			});
			show("b");
			await frames(10);
			observer.disconnect();
			const after = [...reader().querySelectorAll("[data-transcript-row]")];
			const unchanged =
				after.length === rows.length &&
				after.every((row, index) => row === rows[index]) &&
				reader().scrollTop === top;
			// Turns above are measured only now, and none of them may move what is being read.
			const jumps: number[] = [];
			for (let step = 0; step < 30; step += 1) {
				const edge = reader().getBoundingClientRect().top;
				const row = [...reader().querySelectorAll<HTMLElement>("[data-transcript-row]")].find(
					(item) => item.getBoundingClientRect().bottom > edge,
				);
				const from = row?.getBoundingClientRect().top ?? 0;
				reader().scrollTop -= 400;
				await frames(4);
				const moved = row?.isConnected ? row.getBoundingClientRect().top - from : 0;
				if (Math.abs(moved - 400) > 1) jumps.push(moved);
			}
			root.unmount();
			return {
				painted: switches.map((states) => states.map((state) => JSON.parse(state).last)),
				mutations,
				unchanged,
				jumps,
			};
		});
		expect(result).toEqual({
			painted: [["message:msg:39"], ["message:msg:39"], ["message:msg:39"]],
			mutations: [],
			unchanged: true,
			jumps: [],
		});
	} finally {
		await page.close();
	}
}, 30_000);

test("a reply re-keyed while the reader scrolls inside it does not move them", async () => {
	const page = await harness();
	try {
		const tops = await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const viewportUrl = "/src/components/TranscriptViewport.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { TranscriptViewport } = await import(viewportUrl);
			const host = document.getElementById("root") as HTMLElement;
			host.style.cssText = "height: 500px; overflow: auto; overflow-anchor: none";
			const root = createRoot(host);
			const scrollRef = { current: host };
			const rowKey = (row: string) => row;
			const show = (reply: string) =>
				root.render(
					React.createElement(TranscriptViewport, {
						rows: ["first", reply, "last"],
						rowKey,
						scrollRef,
						viewId: "a",
						renderRow: (row: string) =>
							React.createElement("div", { style: { height: row === reply ? 2000 : 100 } }, row),
					}),
				);
			const frames = async (count: number) => {
				for (let index = 0; index < count; index += 1)
					await new Promise((resolve) => requestAnimationFrame(resolve));
			};
			show("live");
			await frames(10);
			host.scrollTop = 900;
			// The scroll event has arrived, and the virtualizer counts as scrolling for 150 ms.
			await frames(2);
			const before = host.scrollTop;
			show("saved");
			await frames(20);
			const after = host.scrollTop;
			root.unmount();
			return { before, after };
		});
		expect(tops).toEqual({ before: 900, after: 900 });
	} finally {
		await page.close();
	}
}, 20_000);

test("connection-bound history navigation clears retained targets and ignores stale success and failure", async () => {
	const page = await harness();
	try {
		const result = await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const searchUrl = "/src/lib/transcript-search.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { useHistoryNavigation } = await import(searchUrl);
			const root = createRoot(document.getElementById("root"));
			const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
			let navigation: ReturnType<typeof useHistoryNavigation>;
			function Harness({ client, revision }: { client: object; revision: number }) {
				navigation = useHistoryNavigation(client, revision);
				return React.createElement(
					"div",
					null,
					JSON.stringify({ target: navigation.navigation, error: navigation.error }),
				);
			}
			const a = {},
				b = {};
			const anchor = { sessionId: "same-id", entryId: "entry", projection: 0 };
			const message = {
				id: "msg:0",
				role: "user",
				index: 0,
				timestamp: 0,
				content: [{ type: "text", text: "old server" }],
			};
			const target = {
				anchor,
				leafId: "entry",
				onSelectedBranch: true,
				compacted: false,
				messageIds: [message.id],
				page: {
					messages: [message],
					totalMessages: 1,
					hasOlder: false,
					cursor: { leafId: "entry", version: "v", compacted: false },
					anchors: [],
				},
			};
			root.render(React.createElement(Harness, { client: a, revision: 1 }));
			await settle();
			await navigation.navigate(anchor, async () => target);
			await settle();
			const retained = navigation.navigation !== null;
			root.render(React.createElement(Harness, { client: b, revision: 2 }));
			await settle();
			const cleared = navigation.navigation === null;
			let complete: (value: typeof target) => void = () => {};
			const pending = navigation.navigate(
				anchor,
				() =>
					new Promise((resolve) => {
						complete = resolve;
					}),
			);
			root.render(React.createElement(Harness, { client: a, revision: 3 }));
			await settle();
			complete(target);
			await pending;
			await settle();
			const ignoredSuccess = navigation.navigation === null;
			let reject: (error: Error) => void = () => {};
			const failure = navigation.navigate(
				anchor,
				() =>
					new Promise((_, fail) => {
						reject = fail;
					}),
			);
			root.render(React.createElement(Harness, { client: a, revision: 4 }));
			await settle();
			reject(new Error("old connection failed"));
			await failure;
			await settle();
			const ignoredFailure = navigation.error === null;
			root.unmount();
			return { retained, cleared, ignoredSuccess, ignoredFailure };
		});
		expect(result).toEqual({
			retained: true,
			cleared: true,
			ignoredSuccess: true,
			ignoredFailure: true,
		});
	} finally {
		await page.close();
	}
}, 20_000);

test("a targeted match reveals reasoning and standalone tool output without changing saved preferences", async () => {
	const page = await harness();
	try {
		const result = await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const messageUrl = "/src/components/MessageView.tsx";
			const settingsUrl = "/src/lib/gui-settings.ts";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { MessageView } = await import(messageUrl);
			const { useGuiSettings } = await import(settingsUrl);
			useGuiSettings.setState({ hideReasoning: true, collapseAgentActions: true });
			const saved = localStorage.getItem("mica.gui-settings");
			const root = createRoot(document.getElementById("root"));
			const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
			const assistant = {
				id: "msg:0",
				index: 0,
				timestamp: 0,
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "reasoningneedle" },
					{ type: "toolCall", id: "call", name: "read", arguments: { path: "test" } },
				],
			};
			const tool = {
				id: "msg:1",
				index: 1,
				timestamp: 0,
				role: "toolResult",
				toolCallId: "standalone",
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "toolneedle" }],
			};
			const render = (expandAll?: boolean) =>
				root.render(
					React.createElement(
						React.Fragment,
						null,
						React.createElement(MessageView, { message: assistant, tools: {}, expandAll }),
						React.createElement(MessageView, { message: tool, tools: {}, expandAll }),
					),
				);
			render();
			await settle();
			const hidden = document.querySelector(".message-view__reasoning") === null;
			render(true);
			await settle();
			const reasoning =
				document.querySelector<HTMLDetailsElement>(".message-view__reasoning")?.open === true;
			const output =
				document.querySelector<HTMLDetailsElement>(".message-view__tool-fold")?.open === true;
			const call =
				document.querySelector("[data-tool-call-id=call] details")?.hasAttribute("open") === true;
			const unchanged =
				useGuiSettings.getState().hideReasoning &&
				useGuiSettings.getState().collapseAgentActions &&
				saved === localStorage.getItem("mica.gui-settings");
			render();
			await settle();
			const restored = document.querySelector(".message-view__reasoning") === null;
			root.unmount();
			return { hidden, reasoning, output, call, unchanged, restored };
		});
		expect(result).toEqual({
			hidden: true,
			reasoning: true,
			output: true,
			call: true,
			unchanged: true,
			restored: true,
		});
	} finally {
		await page.close();
	}
}, 20_000);

test("the sidebar keeps polling incomplete indexing while showing committed hits", async () => {
	const page = await harness();
	try {
		await page.evaluate(async () => {
			const reactUrl = "/node_modules/.vite/deps/react.js";
			const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
			const sidebarUrl = "/src/components/SessionSidebar.tsx";
			const React = (await import(reactUrl)).default;
			const { createRoot } = (await import(domUrl)).default;
			const { SessionSidebar } = await import(sidebarUrl);
			const callbacks = Object.fromEntries(
				[
					"onClose",
					"onSelect",
					"onNewSession",
					"onNewSessionHere",
					"onOpenSettings",
					"onCycleMode",
					"onSetSessionArchived",
					"onDeleteSession",
					"onRename",
					"onListCheckouts",
					"onFetchChanges",
					"onDeleteWorktree",
					"onRefreshSessions",
				].map((name) => [name, async () => {}]),
			);
			let calls = 0;
			const root = createRoot(document.getElementById("root"));
			root.render(
				React.createElement(SessionSidebar, {
					...callbacks,
					sessions: [],
					selectedSessionId: null,
					activity: {},
					awaiting: {},
					unseenSessionResults: {},
					asks: {},
					loaded: true,
					error: null,
					skippedProjects: 0,
					mobileOpen: false,
					mode: "dark",
					status: "open",
					archivedSessionIds: [],
					sessionFolders: [],
					onNavigateAnchor: (anchor: { entryId: string }) => {
						document.body.dataset.anchor = anchor.entryId;
					},
					onSearchTranscripts: async (query: {
						sessionId?: string;
						cursor?: { after: number };
					}) => {
						if (query.sessionId)
							return {
								state: { status: "idle" },
								hits: [
									{
										anchor: {
											sessionId: query.sessionId,
											entryId: query.cursor ? "tool" : "individual",
											projection: 0,
										},
										snippet: query.cursor ? "tool decision" : "individual decision",
										role: query.cursor ? "toolResult" : "assistant",
									},
								],
								cursor: query.cursor ? null : { version: 1, after: 1 },
							};
						calls += 1;
						return {
							state:
								calls < 3 ? { status: "indexing", completed: 1, total: 2 } : { status: "idle" },
							hits: [
								{
									anchor: { sessionId: "session", entryId: "entry", projection: 0 },
									snippet: calls < 3 ? "committed decision" : "refreshed decision",
									matchCount: 3,
								},
							],
							cursor: null,
						};
					},
				}),
			);
		});
		await page.locator(".chat-sidebar__search-input").fill("decision");
		await page.getByRole("button", { name: "Search transcripts", exact: true }).click();
		await page.getByText("committed decision", { exact: true }).waitFor();
		expect(await page.getByText("Indexing 1 of 2 sessions…", { exact: true }).isVisible()).toBe(
			true,
		);
		await page.getByText("refreshed decision", { exact: true }).waitFor();
		expect(await page.getByText("Indexing 1 of 2 sessions…", { exact: true }).count()).toBe(0);
		expect(await page.locator(".chat-sidebar__transcript-hit").count()).toBe(1);
		await page.getByText("3 matches", { exact: true }).click();
		await page.getByText("individual decision", { exact: true }).waitFor();
		await page.getByRole("button", { name: "More transcript results", exact: true }).click();
		await page.getByText("tool decision", { exact: true }).waitFor();
		expect(await page.getByText("Tool output", { exact: true }).isVisible()).toBe(true);
		await page.getByText("tool decision", { exact: true }).click();
		expect(await page.evaluate(() => document.body.dataset.anchor)).toBe("tool");
		await page.getByText("3 matches", { exact: true }).click();
		expect(await page.getByText("tool decision", { exact: true }).isVisible()).toBe(false);
	} finally {
		await page.close();
	}
}, 20_000);
