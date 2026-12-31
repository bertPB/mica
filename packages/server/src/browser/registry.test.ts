import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserEvent } from "@mica/protocol";
import { MicaError } from "@mica/protocol";
import type { BrowserContext } from "playwright-core";
import { BrowserTabRegistry, resolveChromium } from "./registry.ts";

/**
 * A context, a page and a CDP session, faked.
 *
 * Everything worth testing here is bookkeeping: which session owns which browser,
 * who is watching, what is refused while the agent drives, and whether teardown
 * finishes when the browser will not. None of that needs pixels, and a real
 * Chromium would make the suite slow and machine-dependent for no extra coverage.
 */
type FakeCdp = {
	sent: Array<{ method: string; params?: unknown }>;
	fire: (data: string) => void;
	detached: boolean;
};

type Fake = {
	context: BrowserContext;
	cdp: FakeCdp;
	closes: number;
	/** Resolves the context's close, so a test can hold teardown open. */
	releaseClose: () => void;
	navigate: (url: string, title: string) => void;
	closePage: () => void;
	newPages: number;
	/** What the registry bounded browser operations to. */
	defaultTimeoutMs: number | undefined;
	defaultNavigationTimeoutMs: number | undefined;
	storageStates: unknown[];
	deviceScaleFactor: number;
	gotos: string[];
	die: () => void;
	/** A close event arriving late, after the page was already replaced. */
	firePageClose: () => void;
};

function makeFake(
	options: { closeHangs?: boolean; cdpFails?: boolean; deviceScaleFactor?: number } = {},
): Fake {
	const handlers = new Map<string, (payload: unknown) => void>();
	const pageHandlers = new Map<string, (payload: unknown) => void>();
	const contextHandlers = new Map<string, () => void>();
	let url = "about:blank";
	let title = "";
	let closed = false;
	let releaseClose = (): void => undefined;
	const cdp: FakeCdp = {
		sent: [],
		detached: false,
		fire: (data: string) => {
			handlers.get("Page.screencastFrame")?.({ data, sessionId: 1 });
		},
	};
	const fake = {
		closes: 0,
		newPages: 0,
		storageStates: [] as unknown[],
		deviceScaleFactor: options.deviceScaleFactor ?? 1,
		gotos: [] as string[],
	} as Fake;

	const cdpSession = {
		on: (event: string, handler: (payload: unknown) => void) => {
			handlers.set(event, handler);
		},
		send: async (method: string, params?: unknown) => {
			cdp.sent.push({ method, params });
			/* Stands in for a page closing, or a renderer dying, part way through. */
			if (options.cdpFails && method === "Page.startScreencast") {
				throw new Error("Target closed");
			}
			/* Chromium answers this one with the image, and the scaling is its job. */
			if (method === "Page.captureScreenshot") {
				return { data: Buffer.from("scaled-frame").toString("base64") };
			}
			return {};
		},
		detach: async () => {
			cdp.detached = true;
		},
	};

	const page = {
		url: () => url,
		title: async () => title,
		isClosed: () => closed,
		on: (event: string, handler: (payload: unknown) => void) => {
			pageHandlers.set(event, handler);
		},
		close: async () => {
			closed = true;
			pageHandlers.get("close")?.(undefined);
		},
		screenshot: async () => Buffer.from("first-frame"),
		viewportSize: () => ({ width: 1440, height: 900 }),
		context: () => context,
		goto: async (next: string) => {
			fake.gotos.push(next);
			url = next;
		},
		goBack: async () => {
			fake.gotos.push("back");
		},
		goForward: async () => {
			fake.gotos.push("forward");
		},
		reload: async () => {
			fake.gotos.push("reload");
		},
	};

	const mainFrame = { name: "main" };
	const context = {
		on: (event: string, handler: () => void) => {
			contextHandlers.set(event, handler);
		},
		/* Recorded rather than ignored, so the bound is provable and not just intended. */
		setDefaultTimeout: (ms: number) => {
			fake.defaultTimeoutMs = ms;
		},
		setDefaultNavigationTimeout: (ms: number) => {
			fake.defaultNavigationTimeoutMs = ms;
		},
		setStorageState: async (state: unknown) => {
			fake.storageStates.push(state);
		},
		pages: () => (closed ? [] : [page]),
		newPage: async () => {
			fake.newPages += 1;
			return page;
		},
		newCDPSession: async () => cdpSession,
		browser: () => ({ close: async () => undefined }),
		close: async () => {
			closed = true;
			pageHandlers.get("close")?.(undefined);
			fake.closes += 1;
			if (!options.closeHangs) return;
			await new Promise<void>((resolve) => {
				releaseClose = resolve;
			});
		},
	} as unknown as BrowserContext;

	Object.assign(page, { mainFrame: () => mainFrame });

	fake.context = context;
	fake.cdp = cdp;
	/* A Chromium dying on its own: Playwright closes its pages, then the context. */
	fake.die = () => {
		closed = true;
		pageHandlers.get("close")?.(undefined);
		contextHandlers.get("close")?.();
	};
	fake.firePageClose = () => pageHandlers.get("close")?.(undefined);
	fake.releaseClose = () => releaseClose();
	fake.navigate = (nextUrl: string, nextTitle: string) => {
		url = nextUrl;
		title = nextTitle;
		pageHandlers.get("framenavigated")?.(mainFrame);
	};
	fake.closePage = () => {
		closed = true;
		pageHandlers.get("close")?.(undefined);
	};
	return fake;
}

const registries: BrowserTabRegistry[] = [];

async function makeRegistry(
	fakes: Fake[],
	extra: {
		closeHangs?: boolean;
		cdpFails?: boolean;
		minFrameGapMs?: number;
		dropReportMs?: number;
		authStatePath?: string;
	} = {},
): Promise<BrowserTabRegistry & { profileRoot: string }> {
	const profileRoot = await mkdtemp(join(tmpdir(), "mica-browser-"));
	const registry = new BrowserTabRegistry({
		profileRoot,
		minFrameGapMs: extra.minFrameGapMs ?? 20,
		dropReportMs: extra.dropReportMs ?? 20,
		...(extra.authStatePath ? { authStatePath: extra.authStatePath } : {}),
		launch: async (_userDataDir, { deviceScaleFactor }) => {
			const fake = makeFake({
				closeHangs: extra.closeHangs,
				cdpFails: extra.cdpFails,
				deviceScaleFactor,
			});
			fakes.push(fake);
			return fake.context;
		},
	});
	registries.push(registry);
	return Object.assign(registry, { profileRoot });
}

afterEach(async () => {
	while (registries.length > 0) {
		const registry = registries.pop();
		await registry?.stop().catch(() => undefined);
	}
});

const ATTACH = { quality: 60, maxWidth: 1024 };

test("user navigation resolves the registered page and validates URLs", async () => {
	const fakes: Fake[] = [];
	const registry = await makeRegistry(fakes);
	const { tabId } = await registry.page("s1");
	await registry.attach(tabId, ATTACH, () => undefined);
	await registry.navigate(tabId, "goto", "example.com");
	await registry.navigate(tabId, "goto", "http://example.com/path");
	for (const action of ["back", "forward", "reload"] as const)
		await registry.navigate(tabId, action);
	expect(fakes[0]?.gotos).toEqual([
		"https://example.com/",
		"http://example.com/path",
		"back",
		"forward",
		"reload",
	]);
	for (const url of [
		"javascript:alert(1)",
		"file:///tmp/test",
		"data:text/html,test",
		"",
		"https://",
	]) {
		await expect(registry.navigate(tabId, "goto", url)).rejects.toMatchObject({
			code: "invalid_request",
		});
	}
});

describe("one browser per session", () => {
	/*
	 * The defect this pins: omp keys browsers by kind in a process-global map, so
	 * three agents that each asked for a spawned browser all got the first one and
	 * their distinct profiles were ignored. Two sessions must never share.
	 */
	test("two sessions get two browsers", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);

		const first = await registry.page("session-a");
		const second = await registry.page("session-b");

		expect(fakes).toHaveLength(2);
		expect(first.tabId).not.toBe(second.tabId);
		expect(registry.listTabs("session-a")).toHaveLength(1);
		expect(registry.listTabs("session-b")).toHaveLength(1);
	});

	test("a second call in the same session reuses the open tab", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);

		const first = await registry.page("session-a");
		const again = await registry.page("session-a");

		expect(again.tabId).toBe(first.tabId);
		expect(fakes).toHaveLength(1);
	});
	/*
	 * Playwright waits thirty seconds for an element by default and then says only
	 * that it timed out. One bad run spent three of its four minutes that way, with
	 * an agent guessing selectors and learning nothing between guesses.
	 */
	test("every browser operation is bounded, so a wrong selector is cheap", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);

		await registry.page("session-a");

		expect(fakes[0]?.defaultTimeoutMs).toBe(5_000);
		expect(fakes[0]?.defaultNavigationTimeoutMs).toBe(15_000);
	});

	/*
	 * Seeding clears the profile first, so doing it on resume would wipe tokens the
	 * browser has refreshed since and every other site the agent signed in to.
	 */
	test("auth state seeds a new profile, not a resumed one", async () => {
		const fakes: Fake[] = [];
		const dir = await mkdtemp(join(tmpdir(), "mica-auth-"));
		const authStatePath = join(dir, "browser-auth.json");
		const state = { cookies: [], origins: [{ origin: "http://localhost:3000", localStorage: [] }] };
		await writeFile(authStatePath, JSON.stringify(state));
		const registry = await makeRegistry(fakes, { authStatePath });

		await registry.page("session-a");
		await registry.releaseSession("session-a", "server_shutdown");
		await registry.page("session-a");

		expect(fakes).toHaveLength(2);
		expect(fakes[0]?.storageStates).toEqual([state]);
		expect(fakes[1]?.storageStates).toEqual([]);
	});

	/* Two tool calls landing together must share one launch, not storm Chromium. */
	test("concurrent first calls share one launch", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);

		const [left, right] = await Promise.all([
			registry.page("session-a"),
			registry.page("session-a"),
		]);

		expect(fakes).toHaveLength(1);
		expect(left.tabId).toBe(right.tabId);
	});
});

describe("helper agent pages", () => {
	type FakePage = { closed: boolean; isClosed: () => boolean; close: () => Promise<void> };
	async function helperRegistry() {
		const created: FakePage[] = [];
		const profileRoot = await mkdtemp(join(tmpdir(), "mica-browser-"));
		const newPage = async () => {
			const handlers = new Map<string, () => void>();
			const page: FakePage & Record<string, unknown> = {
				closed: false,
				isClosed: () => page.closed,
				close: async () => {
					page.closed = true;
					handlers.get("close")?.();
				},
				on: (event: string, handler: () => void) => handlers.set(event, handler),
				url: () => "about:blank",
				mainFrame: () => ({}),
			};
			created.push(page);
			return page;
		};
		const registry = new BrowserTabRegistry({
			profileRoot,
			launch: async () =>
				({
					on: () => undefined,
					setDefaultTimeout: () => undefined,
					setDefaultNavigationTimeout: () => undefined,
					pages: () => created.filter((page) => !page.closed),
					newPage,
					close: async () => undefined,
				}) as unknown as BrowserContext,
		});
		registries.push(registry);
		return { registry, created };
	}

	test("each helper gets its own page, outside the tab strip", async () => {
		const { registry } = await helperRegistry();
		const first = await registry.agentPage("s", "helper-1");
		expect(await registry.agentPage("s", "helper-1")).toBe(first);
		const second = await registry.agentPage("s", "helper-2");
		expect(second).not.toBe(first);
		expect(registry.listTabs("s")).toEqual([]);
		/* The session's first tab adopts a blank page, and a helper's is not one. */
		const { page } = await registry.page("s");
		expect(page).not.toBe(first);
		expect(page).not.toBe(second);
	});

	test("a session past the cap closes its least recently used helper page", async () => {
		const { registry, created } = await helperRegistry();
		for (const agent of ["a", "b", "c", "d"]) await registry.agentPage("s", agent);
		await registry.agentPage("s", "a");
		await registry.agentPage("s", "e");
		await Bun.sleep(0);
		expect(created.map((page) => page.closed)).toEqual([false, true, false, false, false]);
	});
});

describe("pixel density", () => {
	/*
	 * Playwright fixes the density per context, so a change is a relaunch. The tab has
	 * to survive it: a watching pane holds the tab id, and a new tab would strand it.
	 */
	test("a change relaunches into the same tab and reopens the page", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const first = await registry.page("session-a");
		fakes[0]?.navigate("http://localhost:3000/admin2", "Admin");

		const note = await registry.setDeviceScaleFactor("session-a", 2);
		const after = await registry.page("session-a");

		expect(fakes.map((fake) => fake.deviceScaleFactor)).toEqual([1, 2]);
		expect(fakes[0]?.closes).toBe(1);
		expect(after.tabId).toBe(first.tabId);
		expect(after.page).not.toBe(first.page);
		expect(registry.tabInfo(first.tabId)?.closed).toBe(false);
		expect(fakes[1]?.gotos).toEqual(["http://localhost:3000/admin2"]);
		expect(note).toBe(
			"browser restarted at deviceScaleFactor 2; reopened http://localhost:3000/admin2",
		);
	});

	test("the same density again changes nothing", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		await registry.page("session-a");

		expect(await registry.setDeviceScaleFactor("session-a", 1)).toBeUndefined();
		expect(fakes).toHaveLength(1);
	});

	test("a density set before the first page is used by its launch", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);

		await registry.setDeviceScaleFactor("session-a", 2);
		await registry.page("session-a");

		expect(fakes.map((fake) => fake.deviceScaleFactor)).toEqual([2]);
	});

	test("a watcher keeps its stream across the restart", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		const events: BrowserEvent[] = [];
		await registry.attach(tabId, ATTACH, (event) => events.push(event));

		await registry.setDeviceScaleFactor("session-a", 2);

		expect(registry.tabInfo(tabId)?.attached).toBe(true);
		expect(events.map((event) => event.type)).not.toContain("browser.closed");
		const restarted = fakes[1]?.cdp.sent.map((entry) => entry.method) ?? [];
		expect(restarted).toContain("Page.startScreencast");
		/*
		 * A clipped capture resets a 2x page to 1x unless the capturing session holds
		 * the same metrics, and holding them makes CDP multiply clip.scale by the density.
		 */
		const sent = fakes[1]?.cdp.sent ?? [];
		const override = sent.findIndex(
			(entry) => entry.method === "Emulation.setDeviceMetricsOverride",
		);
		const shot = sent.findIndex((entry) => entry.method === "Page.captureScreenshot");
		expect(override).toBeGreaterThanOrEqual(0);
		expect(override).toBeLessThan(shot);
		expect(sent[override]?.params).toMatchObject({
			width: 1440,
			height: 900,
			deviceScaleFactor: 2,
		});
		expect(sent[shot]?.params).toMatchObject({ clip: { scale: 1024 / 1440 / 2 } });
	});

	/* In the live session, the frozen browser's page reported closing after the tab held the new one. */
	test("the replaced page closing late leaves the tab open", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		await registry.setDeviceScaleFactor("session-a", 2);

		fakes[0]?.firePageClose();

		expect(registry.tabInfo(tabId)?.closed).toBe(false);
		expect((await registry.page("session-a")).tabId).toBe(tabId);
	});

	test("a browser that died on its own is relaunched by the next call", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		await registry.page("session-a");

		fakes[0]?.die();
		await registry.page("session-a");

		expect(fakes).toHaveLength(2);
	});
});

describe("watching a page", () => {
	/*
	 * CDP emits a frame only when the page repaints, so attaching to a still page
	 * yields nothing. Without this first screenshot the pane would sit blank until
	 * something happened, which is indistinguishable from a broken view.
	 */
	test("attach returns a frame straight away", async () => {
		const registry = await makeRegistry([]);
		const { tabId } = await registry.page("session-a");

		const result = await registry.attach(tabId, ATTACH, () => undefined);

		expect(result.frame?.type).toBe("browser.frame");
		expect(result.tab.attached).toBe(true);
	});

	test("a second watcher replaces the first and says so", async () => {
		const registry = await makeRegistry([]);
		const { tabId } = await registry.page("session-a");
		const firstEvents: BrowserEvent[] = [];

		await registry.attach(tabId, ATTACH, (event) => firstEvents.push(event));
		await registry.attach(tabId, ATTACH, () => undefined);

		expect(firstEvents).toEqual([{ type: "browser.detached", reason: "replaced" }]);
	});

	test("frames arriving faster than the gap are dropped and counted", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes, { minFrameGapMs: 10_000, dropReportMs: 0 });
		const { tabId } = await registry.page("session-a");
		const events: BrowserEvent[] = [];

		await registry.attach(tabId, ATTACH, (event) => events.push(event));

		const fake = fakes[0];
		if (!fake) throw new Error("no fake");
		fake.cdp.fire("a");
		fake.cdp.fire("b");
		fake.cdp.fire("c");

		expect(events.filter((event) => event.type === "browser.frame")).toHaveLength(0);
		const dropped = events.filter((event) => event.type === "browser.dropped");
		expect(dropped.length).toBeGreaterThan(0);
		const total = dropped.reduce(
			(sum, event) => sum + (event.type === "browser.dropped" ? event.frames : 0),
			0,
		);
		expect(total).toBe(3);
	});
	/*
	 * Taken at full size this was the heaviest frame of the session, which is the
	 * opposite of what choosing a lighter stream asks for.
	 */
	test("the frame attach starts from is scaled like the stream", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");

		const result = await registry.attach(tabId, { quality: 40, maxWidth: 720 }, () => undefined);

		expect(result.frame).toMatchObject({ type: "browser.frame", width: 720, height: 450 });
		const shot = fakes[0]?.cdp.sent.find((entry) => entry.method === "Page.captureScreenshot");
		expect(shot?.params).toMatchObject({ quality: 40, clip: { scale: 0.5 } });
	});

	for (const fails of [false, true]) {
		test(`a ${fails ? "failed" : "successful"} attach removes its queue tail`, async () => {
			const registry = await makeRegistry([], { cdpFails: fails });
			const { tabId } = await registry.page("session-a");
			const deletion = spyOn(Map.prototype, "delete");
			try {
				const run = registry.attach(tabId, ATTACH, () => undefined);
				if (fails) await expect(run).rejects.toThrow("Target closed");
				else await run;
				expect(deletion.mock.calls.filter(([key]) => key === tabId)).toHaveLength(1);
			} finally {
				deletion.mockRestore();
			}
		});
	}

	test("an older attach does not remove a newer queued tail", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		const context = fakes[0]?.context;
		if (!context) throw new Error("browser context was not created");
		const original = context.newCDPSession.bind(context);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let calls = 0;
		const session = spyOn(context, "newCDPSession").mockImplementation(async (page) => {
			// The first attach opens a stream session and a screenshot session.
			if (++calls === 3) {
				entered.resolve();
				await release.promise;
			}
			return original(page);
		});
		const deletion = spyOn(Map.prototype, "delete");
		try {
			const first = registry.attach(tabId, ATTACH, () => undefined);
			const second = registry.attach(tabId, ATTACH, () => undefined);
			await first;
			await entered.promise;
			expect(deletion.mock.calls.filter(([key]) => key === tabId)).toHaveLength(0);
			release.resolve();
			await second;
			expect(deletion.mock.calls.filter(([key]) => key === tabId)).toHaveLength(1);
		} finally {
			release.resolve();
			session.mockRestore();
			deletion.mockRestore();
		}
	});

	test("a restart removes its tab queue tail", async () => {
		const registry = await makeRegistry([]);
		const { tabId } = await registry.page("session-a");
		const deletion = spyOn(Map.prototype, "delete");
		try {
			await registry.setDeviceScaleFactor("session-a", 2);
			expect(deletion.mock.calls.filter(([key]) => key === tabId)).toHaveLength(1);
		} finally {
			deletion.mockRestore();
		}
	});

	/*
	 * Two attaches for one tab, interleaved. Only `subscribe` is serialized on a
	 * socket, and the pane can ask from three places at once: its mount, its look for
	 * a tab, and a deep link. Before this was serialized the first CDP session was
	 * left unreachable with its screencast running, so Chromium encoded and shipped
	 * every repaint of the page to nobody for the life of the tab.
	 */
	test("two attaches at once leave exactly one live session", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");

		await Promise.all([
			registry.attach(tabId, ATTACH, () => undefined),
			registry.attach(tabId, ATTACH, () => undefined),
		]);

		const fake = fakes[0];
		if (!fake) throw new Error("no fake");
		const started = fake.cdp.sent.filter((entry) => entry.method === "Page.startScreencast");
		const stopped = fake.cdp.sent.filter((entry) => entry.method === "Page.stopScreencast");
		expect(started).toHaveLength(2);
		/* The displaced one was stopped, so only the survivor is still encoding. */
		expect(stopped).toHaveLength(1);

		await registry.detach(tabId);
		expect(fake.cdp.sent.filter((entry) => entry.method === "Page.stopScreencast")).toHaveLength(2);
	});

	/*
	 * A page closing mid-attach must not leave the tab claiming to be attached. That
	 * state is what the pane enables its take-control button on, while every event it
	 * then sends is refused because no session was ever installed.
	 */
	test("a failed attach leaves nothing behind", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes, { cdpFails: true });
		const { tabId } = await registry.page("session-a");

		await expect(registry.attach(tabId, ATTACH, () => undefined)).rejects.toThrow();

		expect(registry.tabInfo(tabId)?.attached).toBe(false);
		await expect(registry.input(tabId, { kind: "text", text: "x" })).rejects.toThrow(/attach/);
	});

	test("a frame past the gap is delivered, scaled to the width asked for", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes, { minFrameGapMs: 0 });
		const { tabId } = await registry.page("session-a");
		const events: BrowserEvent[] = [];
		await registry.attach(tabId, { quality: 60, maxWidth: 720 }, (event) => events.push(event));

		fakes[0]?.cdp.fire("payload");

		const frame = events.find((event) => event.type === "browser.frame");
		expect(frame).toMatchObject({ type: "browser.frame", data: "payload", width: 720 });
	});

	test("the screencast stops when the last watcher leaves", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		await registry.attach(tabId, ATTACH, () => undefined);

		await registry.detach(tabId);

		const methods = fakes[0]?.cdp.sent.map((entry) => entry.method) ?? [];
		expect(methods).toContain("Page.startScreencast");
		expect(methods).toContain("Page.stopScreencast");
		expect(fakes[0]?.cdp.detached).toBe(true);
		expect(registry.tabInfo(tabId)?.attached).toBe(false);
	});

	test("navigation tells the watcher where the page went", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		const events: BrowserEvent[] = [];
		await registry.attach(tabId, ATTACH, (event) => events.push(event));

		fakes[0]?.navigate("https://example.com/", "Example");
		await Bun.sleep(5);

		expect(events).toContainEqual({
			type: "browser.navigated",
			url: "https://example.com/",
			title: "Example",
		});
		expect(registry.tabInfo(tabId)?.url).toBe("https://example.com/");
	});
});

describe("who may touch the page", () => {
	/*
	 * The user and the agent must never drive one page at once. This is the same
	 * fault as two agents sharing a tab, with a person on one side of it.
	 */
	test("input is refused while the agent is driving", async () => {
		const registry = await makeRegistry([]);
		const { tabId } = await registry.page("session-a");
		await registry.attach(tabId, ATTACH, () => undefined);
		registry.setBusy(tabId, true);

		const refused = registry.input(tabId, { kind: "mouse", type: "down", x: 4, y: 4 });

		await expect(refused).rejects.toThrow(/driving this page/);
		registry.setBusy(tabId, false);
		await expect(
			registry.input(tabId, { kind: "mouse", type: "down", x: 4, y: 4 }),
		).resolves.toBeUndefined();
	});

	test("input needs a watcher, because it travels down that session", async () => {
		const registry = await makeRegistry([]);
		const { tabId } = await registry.page("session-a");

		await expect(registry.input(tabId, { kind: "text", text: "hi" })).rejects.toThrow(/attach/);
	});

	test("a mouse event becomes the CDP name for it", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		await registry.attach(tabId, ATTACH, () => undefined);

		await registry.input(tabId, { kind: "mouse", type: "wheel", x: 1, y: 2, deltaY: 120 });

		expect(fakes[0]?.cdp.sent).toContainEqual({
			method: "Input.dispatchMouseEvent",
			params: {
				type: "mouseWheel",
				x: 1,
				y: 2,
				button: "left",
				clickCount: 0,
				deltaX: 0,
				deltaY: 120,
			},
		});
	});

	test("an unknown tab is a coded failure, not a crash", async () => {
		const registry = await makeRegistry([]);

		const missing = registry.input("00000000-0000-4000-8000-000000000000", {
			kind: "text",
			text: "x",
		});

		await expect(missing).rejects.toMatchObject({ code: "browser_tab_not_found" });
	});
});

describe("teardown", () => {
	test("a closed page keeps its record so a finished row can still name it", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		const { tabId } = await registry.page("session-a");
		const events: BrowserEvent[] = [];
		await registry.attach(tabId, ATTACH, (event) => events.push(event));

		fakes[0]?.closePage();

		expect(events).toContainEqual({ type: "browser.closed" });
		expect(registry.tabInfo(tabId)?.closed).toBe(true);
		expect(registry.listTabs("session-a")).toHaveLength(1);
	});

	test("releasing a session closes its browser", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes);
		await registry.page("session-a");

		await registry.releaseSession("session-a");

		expect(fakes[0]?.closes).toBe(1);
		expect(registry.listTabs("session-a")).toEqual([]);
	});

	/*
	 * A deleted session's profile holds that session's cookies and local storage, and
	 * a persistent Chromium profile is tens of megabytes. This deletes a directory, so
	 * it is worth pinning both halves: gone when the session is, kept when the server
	 * is only stopping and the session will come back.
	 */
	test("a deleted session's profile is removed", async () => {
		const registry = await makeRegistry([]);
		await registry.page("session-a");
		const profile = join(registry.profileRoot, "session-a");
		expect(existsSync(profile)).toBe(true);

		await registry.releaseSession("session-a", "session_deleted");

		expect(existsSync(profile)).toBe(false);
		expect(existsSync(registry.profileRoot)).toBe(true);
	});

	test("a shutdown keeps the profile, because the session comes back", async () => {
		const registry = await makeRegistry([]);
		await registry.page("session-a");
		const profile = join(registry.profileRoot, "session-a");

		await registry.releaseSession("session-a", "server_shutdown");

		expect(existsSync(profile)).toBe(true);
	});

	test("a watcher is told why its view stopped", async () => {
		const registry = await makeRegistry([]);
		const { tabId } = await registry.page("session-a");
		const events: BrowserEvent[] = [];
		await registry.attach(tabId, ATTACH, (event) => events.push(event));

		await registry.releaseSession("session-a", "session_deleted");

		expect(events).toContainEqual({
			type: "browser.detached",
			reason: "session_deleted",
		});
	});

	/*
	 * Playwright's close resolves when the process has gone, and a wedged Chromium
	 * never gets there. Leaking a process is bad. Hanging session teardown behind one
	 * is worse, so the wait is capped.
	 */
	test("teardown finishes even when the browser will not close", async () => {
		const fakes: Fake[] = [];
		const registry = await makeRegistry(fakes, { closeHangs: true });
		await registry.page("session-a");

		const started = Date.now();
		await registry.releaseSession("session-a");
		const elapsed = Date.now() - started;

		expect(elapsed).toBeLessThan(9_000);
		expect(fakes[0]?.closes).toBe(1);
		fakes[0]?.releaseClose();
	}, 15_000);

	test("a page opened after stop is refused rather than left running", async () => {
		const registry = await makeRegistry([]);
		await registry.stop();

		await expect(registry.page("session-a")).rejects.toBeInstanceOf(MicaError);
	});
});

describe("finding a browser", () => {
	test("a missing explicit path names the server host", () => {
		expect(() => resolveChromium("/nope/chromium")).toThrow(
			/browser binary not found at \/nope\/chromium on the mica server host/,
		);
	});

	test("the machine's own Chromium is found without configuration", () => {
		/* This box has one. A machine without any is the error path above. */
		expect(resolveChromium()).toMatch(/chrom/i);
	});
});
