import { afterAll, beforeAll, expect, test } from "bun:test";
import type { CodeProject, Project, SessionFolder } from "@mica/protocol";
import type { Page } from "../../../server/node_modules/playwright-core";
import { setupChromium } from "../../tests/chromium-harness.ts";

const suite = setupChromium();
beforeAll(() => suite.start(), 60_000);
afterAll(() => suite.stop(), 60_000);

async function mountSidebar(
	page: Page,
	shown: {
		cwds: readonly string[];
		sessionFolders: readonly SessionFolder[];
		projects?: readonly Project[];
	},
) {
	await page.route(suite.origin, (route) =>
		route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }),
	);
	await page.goto(suite.origin);
	await page.evaluate(async ({ cwds, sessionFolders, projects }) => {
		const refreshUrl = "/@react-refresh";
		const refresh = (await import(refreshUrl)).default;
		refresh.injectIntoGlobalHook(window);
		Object.assign(window, {
			$RefreshReg$: () => {},
			$RefreshSig$: () => (type: unknown) => type,
			__vite_plugin_react_preamble_installed__: true,
			selected: [],
		});
		const reactUrl = "/node_modules/.vite/deps/react.js";
		const domUrl = "/node_modules/.vite/deps/react-dom_client.js";
		const componentUrl = "/src/components/SessionSidebar.tsx";
		const storeUrl = "/src/store.ts";
		const stylesUrl = "/src/index.css";
		await import(stylesUrl);
		const React = (await import(reactUrl)).default;
		const { createRoot } = (await import(domUrl)).default;
		const { SessionSidebar } = await import(componentUrl);
		(await import(storeUrl)).useStore.setState({ sessionFolders });
		const noop = () => {};
		const root = createRoot(document.getElementById("root"));
		const show = (changed: object) =>
			root.render(
				React.createElement(SessionSidebar, {
					sessions: ["one", "two", "three", "four"].slice(0, cwds.length).map((id, index) => ({
						id,
						title: `Keyboard ${id}`,
						cwd: cwds[index],
						path: `/project/${id}.jsonl`,
						createdAt: 1,
						modifiedAt: 10 - index,
						messageCount: 1,
						sizeBytes: 1,
					})),
					selectedSessionId: "one",
					activity: {},
					awaiting: {},
					unseenSessionResults: { three: { outcome: "success" } },
					asks: {},
					loaded: true,
					error: null,
					skippedProjects: 0,
					mobileOpen: false,
					onSelect: (id: string) => (window as unknown as { selected: string[] }).selected.push(id),
					onNewSession: noop,
					onNewSessionHere: noop,
					onOpenSettings: noop,
					mode: "light",
					onSetMode: noop,
					status: "open",
					archivedSessionIds: [],
					sessionFolders,
					projects,
					setSessionFolders: async (saved: SessionFolder[]) => {
						Object.assign(window, { saved });
						await Reflect.get(window, "saving");
					},
					onSetSessionArchived: async () => {},
					onDeleteSession: async () => {},
					onRename: async () => {},
					onListCheckouts: async () => ({ status: "not-repo" }),
					onFetchChanges: async () => ({}),
					onDeleteWorktree: async () => ({}),
					onRefreshSessions: async () => {},
					onSearchTranscripts: async () => ({
						state: { status: "idle" },
						hits: [
							{
								anchor: { sessionId: "transcript", entryId: "message", projection: "message" },
								snippet: "Transcript keyboard hit",
								role: "user",
							},
						],
					}),
					onNavigateAnchor: (anchor: { sessionId: string }) =>
						(window as unknown as { selected: string[] }).selected.push(anchor.sessionId),
					...changed,
				}),
			);
		Object.assign(window, { show });
		show({});
	}, shown);
}

const show = (page: Page, props: object) =>
	page.evaluate(
		(changed) => (window as unknown as { show(props: object): void }).show(changed),
		props,
	);

/** A project with "one" as its coordinator and these sessions as threads. */
const projectWith = (...ids: string[]): Project => ({
	id: "p",
	name: "Billing",
	instructions: "",
	repositories: ["/work/home"],
	coordinatorSessionId: "one",
	createdAt: 1,
	threads: ids.map((id, index) => ({
		id,
		title: id,
		repoRoot: "/work/home",
		sessionId: id,
		state: "idle",
		added: true,
		createdAt: index,
	})),
	artifacts: [],
});

const groups = (page: Page) => ({
	names: () => page.locator("[data-group] .chat-sidebar__group-name").allInnerTexts(),
	header: (name: string) =>
		page
			.locator("[data-group]", { has: page.getByRole("button", { name, exact: true }) })
			.locator("[data-moves]")
			.first(),
});

const atRest = (page: Page) =>
	page.waitForFunction(() =>
		document
			.getAnimations()
			.every(
				({ playState, effect }) =>
					playState !== "running" || effect?.getComputedTiming().iterations === Infinity,
			),
	);

/** The middle of an element once nothing in the list moves any more. */
async function restingPlace(page: Page, target: ReturnType<Page["locator"]>) {
	await atRest(page);
	const box = await target.boundingBox();
	if (!box) throw new Error("Nothing to point at");
	return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test("a dragged session stands in the group that takes it, and lands there or goes back", async () => {
	const page = await suite.browser.newPage();
	try {
		const folder: SessionFolder = {
			id: "later",
			name: "Later",
			experience: "code",
			sessionIds: ["one"],
		};
		await mountSidebar(page, {
			cwds: ["/work/home", "/work/home", "/work/other"],
			sessionFolders: [folder],
		});
		const { header } = groups(page);
		const row = page.locator('[data-session-id="one"]');
		const copy = page.locator(".carried");
		const pickUp = async () => {
			const { x, y } = await restingPlace(page, row);
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x, y + 8);
			await copy.waitFor();
		};
		/** The group the row is listed in with the pointer over the header of one. */
		const over = async (name: string) => {
			const { x, y } = await restingPlace(page, header(name));
			await page.mouse.move(x, y);
			return row.evaluate(
				(element) =>
					element.closest("[data-group]")?.querySelector(".chat-sidebar__group-name")?.textContent,
			);
		};
		const saved = () =>
			page.evaluate(() => (window as unknown as { saved?: SessionFolder[] }).saved ?? null);

		await pickUp();
		expect(await over("other")).toBe("Later");
		expect(await over("home")).toBe("home");
		await page.keyboard.press("Escape");
		await copy.waitFor({ state: "detached" });
		await page.mouse.up();
		expect(await over("Later")).toBe("Later");
		expect(await saved()).toBeNull();

		const opened = () =>
			page.evaluate(() => (window as unknown as { selected: string[] }).selected.length);
		const before = await opened();
		await pickUp();
		await over("home");
		await page.mouse.up();
		expect(await saved()).toEqual([{ ...folder, sessionIds: [] }]);
		await copy.waitFor({ state: "detached" });
		expect(await page.locator("[data-held]").count()).toBe(0);
		expect(await opened()).toBe(before);

		// A folded group has no place to show: the list stays as it is, so the pointer stays on it.
		await header("home").click();
		await pickUp();
		expect(await over("home")).toBe("Later");
		expect(await page.locator(".chat-sidebar__group--takes").count()).toBe(1);
		// Let go, it is in there, however long saving takes.
		await page.evaluate(() => Object.assign(window, { saving: new Promise(() => {}) }) && null);
		await page.mouse.up();
		await copy.waitFor({ state: "detached" });
		expect(await row.count()).toBe(0);
	} finally {
		await page.close();
	}
}, 60_000);

test("a drag starts in the row itself, and one called back does not open the session", async () => {
	const page = await suite.browser.newPage();
	try {
		// Sessions of before their folder was recorded stand in a group with an empty key.
		await mountSidebar(page, {
			cwds: ["", "", "/work/other"],
			sessionFolders: [{ id: "later", name: "Later", experience: "code", sessionIds: ["one"] }],
		});
		const row = page.locator('[data-session-id="one"]');
		const copy = page.locator(".carried");
		const drag = async (from: ReturnType<Page["locator"]>) => {
			const { x, y } = await restingPlace(page, from);
			await page.mouse.move(x, y);
			await page.mouse.down();
			await page.mouse.move(x, y + 8);
		};
		const selected = () =>
			page.evaluate(() => (window as unknown as { selected: string[] }).selected);

		await row.hover();
		await page.getByRole("button", { name: "Session actions" }).first().click();
		await drag(page.getByRole("button", { name: "Rename", exact: true }));
		expect(await copy.count()).toBe(0);
		await page.mouse.up();
		await page.keyboard.press("Escape");

		await drag(row);
		await copy.waitFor();
		await page.keyboard.press("Escape");
		await page.mouse.up();
		await copy.waitFor({ state: "detached" });
		expect(await selected()).toEqual([]);
		await row.click();
		expect(await selected()).toEqual(["one"]);

		await drag(row);
		const { x, y } = await restingPlace(page, groups(page).header("Unknown repository"));
		await page.mouse.move(x, y);
		await page.mouse.up();
		await copy.waitFor({ state: "detached" });
		expect(
			await page.evaluate(
				() => (window as unknown as { saved: SessionFolder[] }).saved[0]?.sessionIds,
			),
		).toEqual([]);
	} finally {
		await page.close();
	}
}, 60_000);

test("a dragged repository takes the place under the pointer and keeps it", async () => {
	const page = await suite.browser.newPage();
	try {
		await mountSidebar(page, {
			cwds: ["/work/first", "/work/second", "/work/third"],
			sessionFolders: [],
		});
		await page.evaluate(async () => {
			const url = "/src/lib/sidebar-preferences.ts";
			(await import(url)).useSidebarPreferences.getState().setProjectOrder("manual");
		});
		const { names, header } = groups(page);
		expect(await names()).toEqual(["first", "second", "third"]);

		const from = await restingPlace(page, header("first"));
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(from.x, from.y + 8);
		await page.locator(".carried").waitFor();
		expect(await page.locator("[data-group] [data-session-id]").count()).toBe(0);
		const last = await restingPlace(page, header("third"));
		await page.mouse.move(last.x, last.y + 4);
		expect(await names()).toEqual(["second", "third", "first"]);
		await page.mouse.up();
		await page.locator(".carried").waitFor({ state: "detached" });
		expect(await names()).toEqual(["second", "third", "first"]);
		expect(await page.locator("[data-group] [data-session-id]").count()).toBe(3);
	} finally {
		await page.close();
	}
}, 60_000);

test("rows go to a new place from their old one, and one that leaves is gone after it", async () => {
	const page = await suite.blankPage();
	try {
		await page.evaluate(async () => {
			const load = (url: string) => import(url);
			const React = (await load("/node_modules/.vite/deps/react.js")).default;
			const { createRoot } = (await load("/node_modules/.vite/deps/react-dom_client.js")).default;
			const { Reflow } = await load("/src/components/ui/Reflow.tsx");
			const rootRef = React.createRef();
			const Fixture = () => {
				const [rows, setRows] = React.useState(["a", "b", "c"]);
				Object.assign(window, { setRows });
				return React.createElement(
					Reflow,
					{ rootRef, className: "rows", view: "one", side: 1 },
					rows.map((row) =>
						React.createElement(
							"div",
							{ key: row, "data-moves": row, style: { height: 40 } },
							React.createElement("div", null, row),
						),
					),
				);
			};
			createRoot(document.getElementById("root")).render(React.createElement(Fixture));
		});
		await page.locator('[data-moves="c"]').waitFor();
		const shown = await page.evaluate(() => {
			const top = (key: string) =>
				document.querySelector(`[data-moves="${key}"]`)?.getBoundingClientRect().top ?? Number.NaN;
			const before = top("c");
			(window as unknown as { setRows(rows: string[]): void }).setRows(["c", "b"]);
			return new Promise((resolve) => {
				const look = () => {
					if (!Number.isNaN(top("a"))) return requestAnimationFrame(look);
					resolve({
						stillNear: Math.abs(top("c") - before) < 20,
						copies: document.querySelectorAll("[data-ghost]").length,
					});
				};
				look();
			});
		});
		expect(shown).toEqual({ stillNear: true, copies: 1 });
		await atRest(page);
		expect(await page.locator(".rows > *").allInnerTexts()).toEqual(["c", "b"]);
	} finally {
		await page.close();
	}
}, 60_000);

test("working and asking threads keep their place, and a folded project speaks for them", async () => {
	const page = await suite.browser.newPage();
	try {
		await mountSidebar(page, {
			cwds: ["/work/home", "/work/home", "/work/home", "/work/other"],
			sessionFolders: [],
			projects: [projectWith("two", "three")],
		});
		const project = page.locator('[data-group="project:p"]');
		const rows = () =>
			page
				.locator("[data-session-id]")
				.evaluateAll((all) => all.map((row) => (row as HTMLElement).dataset.sessionId));
		const order = ["one", "three", "two", "four"];
		const asks = { two: { askId: "a", questions: [{}] } };

		await project.waitFor();
		expect(await rows()).toEqual(order);
		await show(page, { activity: { two: true } });
		await project.getByRole("img", { name: "Keyboard two is working" }).waitFor();
		expect(await rows()).toEqual(order);
		await show(page, { asks, unseenSessionResults: {} });
		await project.locator("li", { hasText: "1 question" }).waitFor();
		expect(await rows()).toEqual(order);
		expect(await groups(page).names()).toEqual(["Billing", "other"]);
		expect(await page.locator("[data-group]").count()).toBe(2);

		await groups(page).header("Billing").hover();
		await page.getByRole("button", { name: "Hide Billing" }).click();
		await project.getByText("1 question").waitFor();
		await atRest(page);
		expect(await rows()).toEqual(["one", "four"]);
		await page.keyboard.press("Alt+Shift+ArrowDown");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected),
		).toEqual(["two"]);
		await show(page, { asks, unseenSessionResults: {}, selectedSessionId: "two" });
		await page.keyboard.press("Alt+ArrowDown");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected),
		).toEqual(["two", "four"]);
	} finally {
		await page.close();
	}
}, 60_000);

test("a session that waits for a job keeps its mark and its place until the job is done", async () => {
	const page = await suite.browser.newPage();
	try {
		const billing = projectWith("two", "three") as CodeProject;
		await mountSidebar(page, {
			cwds: ["/work/home", "/work/home", "/work/home", "/work/other"],
			sessionFolders: [],
			projects: [{ ...billing, threads: billing.threads.map(({ added, ...thread }) => thread) }],
		});
		const rows = () =>
			page
				.locator("[data-session-id]")
				.evaluateAll((all) => all.map((row) => (row as HTMLElement).dataset.sessionId));
		const marks = page.locator('[aria-label$="is working"]');
		const runs = { two: true, four: true };
		const unseenSessionResults = { two: "finished" };
		for (const width of [1280, 390]) {
			await page.setViewportSize({ width, height: 800 });
			await show(page, { activity: runs });
			await page.waitForFunction(
				() => document.querySelectorAll('[aria-label$="is working"]').length === 2,
			);
			expect(await rows()).toEqual(["four", "one", "two"]);

			await show(page, { awaiting: runs, unseenSessionResults });
			await atRest(page);
			expect(await marks.count()).toBe(2);
			expect(await rows()).toEqual(["four", "one", "two"]);

			await show(page, { unseenSessionResults });
			await marks.first().waitFor({ state: "detached" });
			await atRest(page);
			expect(await rows()).toEqual(["one", "four"]);
		}
	} finally {
		await page.close();
	}
}, 60_000);

test("a working thread dragged out of its project brings up no group above it", async () => {
	const page = await suite.browser.newPage();
	try {
		await mountSidebar(page, {
			cwds: ["/work/home", "/work/home", "/work/home"],
			sessionFolders: [],
			projects: [projectWith("two")],
		});
		await page.locator('[data-session-id="two"]').waitFor();
		await show(page, { activity: { two: true } });
		await page.getByRole("img", { name: "Keyboard two is working" }).waitFor();
		const row = page.locator('[data-session-id="two"]');
		const from = await restingPlace(page, row);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(from.x, from.y + 8);
		await page.locator(".carried").waitFor();
		const to = await restingPlace(page, groups(page).header("home"));
		await page.mouse.move(to.x, to.y);
		expect(
			await row.evaluate((element) => element.closest<HTMLElement>("[data-group]")?.dataset.group),
		).toBe("/work/home");
		await page.keyboard.press("Escape");
		await page.mouse.up();
	} finally {
		await page.close();
	}
}, 60_000);

test("sidebar search and session navigation use rendered row order without stealing drafts", async () => {
	const page = await suite.browser.newPage();
	try {
		await mountSidebar(page, { cwds: ["/project", "/project", "/project"], sessionFolders: [] });
		const input = page.getByRole("textbox", { name: "Search sessions" });
		await input.fill("Keyboard");
		await input.press("ArrowDown");
		await input.press("ArrowDown");
		await input.press("Enter");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected.at(-1)),
		).toBe("two");
		expect(await input.evaluate((node) => node === document.activeElement)).toBe(true);
		await input.fill("Keyboard three");
		expect(await page.locator("[data-search-highlight]").count()).toBe(0);
		await input.press("Enter");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected.at(-1)),
		).toBe("three");
		await input.press("Escape");
		await input.press("Alt+ArrowDown");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected.at(-1)),
		).toBe("two");
		await input.press("Alt+Shift+ArrowDown");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected.at(-1)),
		).toBe("three");
		await input.fill("draft");
		const count = await page.evaluate(
			() => (window as unknown as { selected: string[] }).selected.length,
		);
		await input.press("Alt+ArrowDown");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected.length),
		).toBe(count);
		await input.fill("only transcript");
		await page.getByRole("button", { name: "Search transcripts", exact: true }).click();
		await page.locator(".chat-sidebar__transcript-hit").waitFor();
		await input.press("ArrowDown");
		await input.press("Enter");
		expect(
			await page.evaluate(() => (window as unknown as { selected: string[] }).selected.at(-1)),
		).toBe("transcript");
	} finally {
		await page.close();
	}
}, 60_000);
