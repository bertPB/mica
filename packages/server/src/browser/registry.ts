/**
 * Browser tabs, one browser per session.
 *
 * omp keys its browsers by *kind* in a process-global map, so three subagents that
 * each asked for a spawned browser all received the first one and their distinct
 * profile paths were silently ignored. That contaminated a whole experiment before
 * anyone noticed. The key here is the session id, which the server already has at
 * every call site, so the same mistake is not available.
 *
 * A page is expensive and slow to start, so it is created on first use and kept for
 * the life of the session rather than per tool call.
 */
import { addAbortListener } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserEvent, BrowserInputEvent, BrowserTabInfo } from "@mica/protocol";
import { MicaError } from "@mica/protocol";
import type { BrowserContext, BrowserServer, CDPSession, Page } from "playwright-core";
import { bounded, captureClip } from "./capture.ts";
import { readSignIns } from "./sign-ins.ts";

let playwright: Promise<typeof import("playwright-core")> | undefined;

/**
 * Run Bun's finalizers for a closed browser before anything reuses its descriptors.
 *
 * Under Bun, collecting a closed Chromium's process objects closes its pipe
 * descriptors a second time. Once a relaunch has reused those numbers, that closes
 * the new browser's control pipe: Chromium exits, and Playwright never notices, so
 * every command waits forever. Collecting straight away runs those closes while
 * the numbers are still free. Node does not do this.
 */
function collectClosedPipes(): void {
	Bun.gc(true);
}

/**
 * Upper bound on closing a context.
 *
 * Playwright waits for the process to exit, and a wedged Chromium would otherwise
 * hang session teardown forever. omp caps the same wait for the same reason.
 */
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * Smallest gap between two frames handed to a watcher.
 *
 * CDP will not send the next frame until the current one is acked, so acking at once
 * gives the page's full repaint rate. A page painting an animation can outrun a slow
 * link, and the alternative to dropping is unbounded buffering, so frames inside the
 * gap are dropped and counted, which is the trade the terminal already makes.
 */
const MIN_FRAME_GAP_MS = 80;
/**
 * Upper bound on any one browser operation.
 *
 * Playwright's own default is thirty seconds, which an agent spends learning that a
 * selector it invented is still not there. Failing fast and saying what the page has
 * instead is worth far more than waiting longer.
 */
const OPERATION_TIMEOUT_MS = 5_000;
/**
 * A navigation is not a guess: a dev server compiling a route on its first visit, or a
 * page whose `load` waits for one slow image, is on its way.
 */
const NAVIGATION_TIMEOUT_MS = 15_000;

export function boundOperations(
	context: Pick<BrowserContext, "setDefaultTimeout" | "setDefaultNavigationTimeout">,
): void {
	context.setDefaultTimeout(OPERATION_TIMEOUT_MS);
	context.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
}

/** How often a watcher is told how many frames it missed. */
const DROP_REPORT_MS = 1_000;

const DEFAULT_VIEWPORT = { width: 1440, height: 900 } as const;
/** How long a restart waits for the reopened page to load before running the code anyway. */
const REOPEN_TIMEOUT_MS = 15_000;
/*
 * Helper agents get pages of their own in the session's browser, never shown to the
 * person. Nothing tells the server when a helper finishes, so an idle page is closed
 * on a timer, and a session's oldest one goes when a helper past the cap asks.
 */
const AGENT_PAGE_IDLE_MS = 10 * 60_000;
const MAX_AGENT_PAGES_PER_SESSION = 4;

type AgentPage = {
	sessionId: string;
	page: Promise<Page>;
	usedAt: number;
	idle: ReturnType<typeof setTimeout> | undefined;
};

/** Where a page's frames go while somebody is watching it. */
export type BrowserSink = (event: BrowserEvent) => void;

type Watcher = {
	sink: BrowserSink;
	quality: number;
	maxWidth: number;
	lastSentAt: number;
	dropped: number;
	lastDropReportAt: number;
};

type Tab = {
	info: BrowserTabInfo;
	page: Page;
	cdp: CDPSession | undefined;
	watcher: Watcher | undefined;
	/**
	 * Set while a tool call is driving this page.
	 *
	 * Input from a watching user is refused while it is set. Two hands on one page is
	 * the same fault as two agents on one tab, with a person on one side of it.
	 */
	busy: boolean;
	/** Set while the session's browser restarts, so the old page closing does not close the tab. */
	restarting: boolean;
};

type SessionBrowser = {
	context: BrowserContext;
	/** Monotonic per session and never reused, so a close does not renumber the rest. */
	nextIndex: number;
	/** Fixed at launch; Playwright cannot change it on a running context. */
	deviceScaleFactor: number;
};

export type BrowserRegistryOptions = {
	/** Where per-session Chromium profiles live. */
	profileRoot: string;
	/** Explicit browser binary. Falls back to the environment and then to known paths. */
	/**
	 * A Playwright storage state (cookies, localStorage, IndexedDB per origin) applied
	 * to every new profile, so the agent starts signed in to sites a person signed in
	 * to once. Missing file means no seeding.
	 */
	authStatePath?: string;
	executablePath?: string;
	headless?: boolean;
	viewport?: { width: number; height: number };
	log?: (message: string, detail?: Record<string, unknown>) => void;
	/**
	 * How a context is started. Present so the interesting behaviour here can be
	 * tested without a real Chromium: frame coalescing, a replaced watcher, refusing
	 * input mid-call and bounded teardown are all logic, and none of them need pixels.
	 */
	launch?: (userDataDir: string, options: { deviceScaleFactor: number }) => Promise<BrowserContext>;
	/**
	 * Frame pacing. These two decide what a watched page costs on the wire, and a
	 * client across a slow link wants fewer frames than one beside the server, so
	 * they are settable rather than baked in.
	 */
	minFrameGapMs?: number;
	dropReportMs?: number;
};

const CHROMIUM_CANDIDATES = [
	"/usr/bin/chromium",
	"/usr/bin/chromium-browser",
	"/usr/bin/google-chrome",
	"/usr/bin/google-chrome-stable",
	"/opt/google/chrome/chrome",
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
];

/**
 * Ubuntu's `chromium-browser` is a small script that starts a snap. A snap cannot open the hidden
 * folder that holds the profiles.
 */
const startsSnap = (path: string): boolean =>
	statSync(path).size < 64 * 1024 && readFileSync(path, "utf8").includes("/snap/bin/");

/**
 * Find a browser, or say plainly that there is none.
 *
 * Playwright normally downloads its own build. This server drives whatever Chromium
 * the machine already has, because a container that has one does not want a second
 * copy, and refusing with the list of places looked is more use than a stack trace
 * from deep inside the driver.
 */
export function resolveChromium(explicit?: string): string {
	const fromEnv = process.env.MICA_CHROMIUM ?? process.env.CHROME_PATH;
	for (const candidate of [explicit, fromEnv].filter((value): value is string => !!value)) {
		if (existsSync(candidate)) return candidate;
		throw new MicaError(
			"invalid_state",
			`browser binary not found at ${candidate} on the mica server host. Set MICA_CHROMIUM in the server process to a Chromium or Chrome executable.`,
		);
	}
	for (const candidate of CHROMIUM_CANDIDATES)
		if (existsSync(candidate) && !startsSnap(candidate)) return candidate;
	throw new MicaError(
		"invalid_state",
		`no usable Chromium or Chrome found on the mica server host. Looked in: ${CHROMIUM_CANDIDATES.join(", ")}. On Debian, install the package chromium. On Ubuntu, install Google Chrome from https://www.google.com/chrome, because Chromium from Ubuntu is a snap, which cannot be used here. Or set MICA_CHROMIUM in the server process.`,
	);
}

function mouseEventName(
	type: "move" | "down" | "up" | "wheel",
): "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel" {
	switch (type) {
		case "move":
			return "mouseMoved";
		case "down":
			return "mousePressed";
		case "up":
			return "mouseReleased";
		case "wheel":
			return "mouseWheel";
	}
}

export class BrowserTabRegistry {
	readonly #options: BrowserRegistryOptions;
	readonly #browsers = new Map<string, SessionBrowser>();
	/** In-flight launches by session, so concurrent calls share one Chromium start. */
	readonly #pending = new Map<string, Promise<SessionBrowser>>();
	/**
	 * In-flight first tabs by session.
	 *
	 * Sharing the launch is not enough. Two tool calls landing together both found no
	 * open tab, both created one, and both adopted the context's single blank page, so
	 * one session ended up with two tabs pointing at the same page.
	 */
	readonly #pendingTabs = new Map<string, Promise<{ tabId: string; page: Page }>>();
	/** Serializes attaches per tab, so two watchers cannot both install a session. */
	readonly #attaching = new Map<string, Promise<void>>();
	/** Pixel density each session asked for. Applied when its browser next launches. */
	readonly #scaleFactors = new Map<string, number>();
	/** In-flight density restarts by session, so a tool call never gets the page being replaced. */
	readonly #restarts = new Map<string, Promise<string | undefined>>();
	readonly #tabs = new Map<string, Tab>();
	/** Helper pages by `sessionId\0agentId`, kept out of `#tabs` so no pane lists them. */
	readonly #agentPages = new Map<string, AgentPage>();
	/* A counter, not a clock: several calls can land in one millisecond. */
	#agentPageUses = 0;
	/** So a session's first tab never adopts a helper's page as the context's blank one. */
	readonly #helperPages = new WeakSet<Page>();
	#stopped = false;

	constructor(options: BrowserRegistryOptions) {
		this.#options = options;
	}

	get viewport(): { width: number; height: number } {
		return this.#options.viewport ?? DEFAULT_VIEWPORT;
	}

	/** Every tab this session owns, closed ones included, in strip order. */
	listTabs(sessionId: string): BrowserTabInfo[] {
		return [...this.#tabs.values()]
			.filter((tab) => tab.info.sessionId === sessionId)
			.map((tab) => ({ ...tab.info }))
			.sort((left, right) => left.index - right.index);
	}

	tabInfo(tabId: string): BrowserTabInfo | undefined {
		const tab = this.#tabs.get(tabId);
		return tab ? { ...tab.info } : undefined;
	}

	/** The live page for a tool call, starting a browser and a tab if this is the first. */
	async page(sessionId: string): Promise<{ tabId: string; page: Page }> {
		if (this.#stopped) throw new MicaError("invalid_state", "server is shutting down");
		await this.#restarts.get(sessionId)?.catch(() => undefined);
		const open = [...this.#tabs.values()].find(
			(tab) => tab.info.sessionId === sessionId && !tab.info.closed,
		);
		if (open) return { tabId: open.info.id, page: open.page };
		const pending = this.#pendingTabs.get(sessionId);
		if (pending) return await pending;
		const opening = this.#openTab(sessionId);
		this.#pendingTabs.set(sessionId, opening);
		try {
			return await opening;
		} finally {
			this.#pendingTabs.delete(sessionId);
		}
	}

	/**
	 * A helper agent's own page, opened on first use in the session's browser so it
	 * shares the sign-ins. It never becomes a tab: the person's view stays theirs.
	 */
	async agentPage(sessionId: string, agentId: string): Promise<Page> {
		if (this.#stopped) throw new MicaError("invalid_state", "server is shutting down");
		await this.#restarts.get(sessionId)?.catch(() => undefined);
		const key = `${sessionId}\0${agentId}`;
		const held = this.#agentPages.get(key);
		if (held) {
			const page = await held.page.catch(() => undefined);
			if (page && !page.isClosed() && this.#agentPages.get(key) === held) {
				this.#touchAgentPage(key, held);
				return page;
			}
			if (this.#agentPages.get(key) === held) this.#forgetAgentPage(key);
		}
		const crowded = [...this.#agentPages.entries()]
			.filter(([, entry]) => entry.sessionId === sessionId)
			.sort(([, left], [, right]) => left.usedAt - right.usedAt);
		const excess = Math.max(0, crowded.length - MAX_AGENT_PAGES_PER_SESSION + 1);
		for (const [oldKey] of crowded.slice(0, excess)) {
			this.#closeAgentPage(oldKey);
		}
		const entry: AgentPage = {
			sessionId,
			page: (async () => {
				const browser = await this.#sessionBrowser(sessionId);
				if (this.#stopped || !this.#browsers.has(sessionId)) {
					throw new MicaError("invalid_state", "that session is no longer open");
				}
				const page = await bounded(browser.context.newPage(), "opening a page");
				this.#helperPages.add(page);
				page.on("close", () => {
					if (this.#agentPages.get(key) === entry) this.#forgetAgentPage(key);
				});
				return page;
			})(),
			usedAt: 0,
			idle: undefined,
		};
		this.#agentPages.set(key, entry);
		this.#touchAgentPage(key, entry);
		try {
			return await entry.page;
		} catch (error) {
			if (this.#agentPages.get(key) === entry) this.#forgetAgentPage(key);
			throw error;
		}
	}

	#touchAgentPage(key: string, entry: AgentPage): void {
		this.#agentPageUses += 1;
		entry.usedAt = this.#agentPageUses;
		if (entry.idle !== undefined) clearTimeout(entry.idle);
		entry.idle = setTimeout(() => this.#closeAgentPage(key), AGENT_PAGE_IDLE_MS);
		entry.idle.unref?.();
	}

	#forgetAgentPage(key: string): AgentPage | undefined {
		const entry = this.#agentPages.get(key);
		if (!entry) return undefined;
		this.#agentPages.delete(key);
		if (entry.idle !== undefined) clearTimeout(entry.idle);
		return entry;
	}

	#closeAgentPage(key: string): void {
		const entry = this.#forgetAgentPage(key);
		void entry?.page
			.then((page) => bounded(page.close(), "closing the page"))
			.catch(() => undefined);
	}

	/**
	 * Mark a page as driven by the agent.
	 *
	 * The tools call this around every action rather than the registry inferring it,
	 * because only the caller knows where a call begins and ends.
	 */
	setBusy(tabId: string, busy: boolean): void {
		const tab = this.#tabs.get(tabId);
		if (tab) tab.busy = busy;
	}

	/**
	 * Change the session's pixel density.
	 *
	 * Playwright fixes the density when a context is created, so a change means a new
	 * Chromium on the same profile, which keeps every sign-in. The new page goes into
	 * the existing tab so a watching pane only sees the stream resume. Returns a note
	 * for the model when the browser restarted, undefined when nothing had to.
	 */
	async setDeviceScaleFactor(
		sessionId: string,
		deviceScaleFactor: number,
	): Promise<string | undefined> {
		if (this.#stopped) throw new MicaError("invalid_state", "server is shutting down");
		const previous = this.#restarts.get(sessionId) ?? Promise.resolve(undefined);
		const run = previous
			.catch(() => undefined)
			.then(() => this.#restart(sessionId, deviceScaleFactor));
		this.#restarts.set(sessionId, run);
		try {
			return await run;
		} finally {
			if (this.#restarts.get(sessionId) === run) this.#restarts.delete(sessionId);
		}
	}

	async #restart(sessionId: string, deviceScaleFactor: number): Promise<string | undefined> {
		this.#scaleFactors.set(sessionId, deviceScaleFactor);
		await this.#pendingTabs.get(sessionId)?.catch(() => undefined);
		await this.#pending.get(sessionId)?.catch(() => undefined);
		const browser = this.#browsers.get(sessionId);
		if (!browser || browser.deviceScaleFactor === deviceScaleFactor) return undefined;

		const tab = [...this.#tabs.values()].find(
			(candidate) => candidate.info.sessionId === sessionId && !candidate.info.closed,
		);
		if (!tab) {
			await this.#relaunch(sessionId, browser);
			return `browser restarted at deviceScaleFactor ${deviceScaleFactor}`;
		}
		/*
		 * Queued behind the tab's attaches, and ahead of later ones, so no attach can
		 * start a screencast on either page while the restart is swapping them.
		 */
		const previous = this.#attaching.get(tab.info.id) ?? Promise.resolve();
		const run = previous
			.catch(() => undefined)
			.then(() => this.#relaunchTab(sessionId, browser, tab, deviceScaleFactor));
		const tail = run.then(
			() => undefined,
			() => undefined,
		);
		this.#attaching.set(tab.info.id, tail);
		try {
			return await run;
		} finally {
			if (this.#attaching.get(tab.info.id) === tail) this.#attaching.delete(tab.info.id);
		}
	}

	async #relaunch(sessionId: string, browser: SessionBrowser): Promise<SessionBrowser> {
		this.#browsers.delete(sessionId);
		await this.#closeContext(browser.context, sessionId);
		const next = await this.#sessionBrowser(sessionId);
		next.nextIndex = browser.nextIndex;
		return next;
	}

	async #relaunchTab(
		sessionId: string,
		browser: SessionBrowser,
		tab: Tab,
		deviceScaleFactor: number,
	): Promise<string> {
		const url = tab.page.url();
		/* A failed screencast start clears the tab's watcher, and it still has to be told. */
		const watching = tab.watcher;
		tab.restarting = true;
		await this.#stopScreencast(tab);
		try {
			const next = await this.#relaunch(sessionId, browser);
			let note = `browser restarted at deviceScaleFactor ${deviceScaleFactor}`;

			const page =
				next.context.pages()[0] ?? (await bounded(next.context.newPage(), "opening a page"));
			tab.page = page;
			tab.restarting = false;
			this.#watchPage(tab, page);
			if (url !== "about:blank") {
				const failure = await page
					.goto(url, { waitUntil: "load", timeout: REOPEN_TIMEOUT_MS })
					.then(
						() => undefined,
						(error: unknown) => (error instanceof Error ? error.message : String(error)),
					);
				note +=
					failure === undefined
						? `; reopened ${url}`
						: `; reopening ${url} did not finish loading: ${failure.split("\n")[0]}`;
			}
			const watcher = tab.watcher;
			if (watcher) {
				await this.#startScreencast(tab, watcher);
				/* A detach that landed mid-start would otherwise leave Chromium encoding for nobody. */
				if (tab.watcher !== watcher) {
					await this.#stopScreencast(tab);
					return note;
				}
				const frame = await this.#captureFrame(tab, watcher);
				if (frame) {
					watcher.lastSentAt = Date.now();
					watcher.sink(frame);
				}
			}
			return note;
		} catch (error) {
			/* Closed rather than half-restored, so the pane says so and the next call opens a fresh tab. */
			tab.restarting = false;
			tab.info.closed = true;
			tab.info.attached = false;
			(tab.watcher ?? watching)?.sink({ type: "browser.closed" });
			tab.watcher = undefined;
			await this.#stopScreencast(tab);
			/* The closed record still claims this page, so the next tab would leave it running. */
			await bounded(tab.page.close(), "closing the page").catch(() => undefined);
			throw error;
		}
	}

	async #sessionBrowser(sessionId: string): Promise<SessionBrowser> {
		const existing = this.#browsers.get(sessionId);
		if (existing) return existing;
		const pending = this.#pending.get(sessionId);
		if (pending) return await pending;

		const launch = (async (): Promise<SessionBrowser> => {
			const userDataDir = join(this.#options.profileRoot, sessionId);
			/*
			 * mkdir returns the path only when it created it. A resumed session keeps its
			 * own profile, whose tokens Firebase has since refreshed, and seeding would wipe
			 * that along with anything else the agent signed in to.
			 */
			const fresh = (await mkdir(userDataDir, { recursive: true })) !== undefined;
			const deviceScaleFactor = this.#scaleFactors.get(sessionId) ?? 1;
			const context = this.#options.launch
				? await this.#options.launch(userDataDir, { deviceScaleFactor })
				: await this.#launchChromium(userDataDir, sessionId, deviceScaleFactor);
			if (fresh) await this.#seedAuth(context, sessionId);
			/*
			 * Playwright waits thirty seconds for an element by default, and says only
			 * that it timed out. An agent that guessed a selector then spends half a
			 * minute learning nothing, and guesses again. Five seconds is long enough for
			 * a real page and short enough that a wrong guess is cheap to discover.
			 */
			boundOperations(context);
			return { context, nextIndex: 1, deviceScaleFactor };
		})();

		this.#pending.set(sessionId, launch);
		try {
			const browser = await launch;
			/*
			 * A shutdown can land while a launch is in flight. Closing here rather than
			 * storing it keeps the process from outliving the registry that started it.
			 */
			if (this.#stopped) {
				await this.#closeContext(browser.context, sessionId);
				throw new MicaError("invalid_state", "server is shutting down");
			}
			this.#browsers.set(sessionId, browser);
			/* A Chromium that died on its own must not stay registered, or every later call fails on it. */
			browser.context.on("close", () => {
				if (this.#browsers.get(sessionId) !== browser) return;
				this.#browsers.delete(sessionId);
				this.#options.log?.("browser closed unexpectedly", { sessionId });
			});
			return browser;
		} finally {
			this.#pending.delete(sessionId);
		}
	}

	/** Where the saved sign-ins live, for the settings commands and `restoreSignIns()`. */
	get authStatePath(): string | undefined {
		return this.#options.authStatePath;
	}

	async #seedAuth(context: BrowserContext, sessionId: string): Promise<void> {
		const path = this.#options.authStatePath;
		if (!path) return;
		const state = await readSignIns(path);
		if (!state.origins.length && !state.cookies.length) return;
		try {
			await context.setStorageState(state as Parameters<BrowserContext["setStorageState"]>[0]);
			this.#options.log?.("browser auth seeded", { sessionId });
		} catch (error) {
			// A bad file costs the sign-in, not the browser.
			this.#options.log?.("browser auth seed failed", {
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	async withPreviewPage<T>(
		run: (newPage: () => Promise<Page>) => Promise<T>,
		signal?: AbortSignal,
	): Promise<T> {
		signal?.throwIfAborted();
		const executablePath = resolveChromium(this.#options.executablePath);
		collectClosedPipes();
		playwright ??= import("playwright-core");
		const api = playwright;
		const launch = api.then(({ chromium }) => {
			signal?.throwIfAborted();
			return chromium.launchServer({ executablePath, timeout: 3000 });
		});
		const close = async (server: BrowserServer) => {
			await bounded(server.close(), "close artifact preview browser", CLOSE_TIMEOUT_MS).catch(
				() => {
					server.process().kill("SIGKILL");
				},
			);
		};
		let server: BrowserServer | undefined;
		let finished = false;
		let listener: Disposable | undefined;
		try {
			const capture = async () => {
				const launched = await launch;
				if (finished) throw new Error("Artifact capture ended");
				server = launched;
				const { chromium } = await api;
				const browser = await chromium.connect(server.wsEndpoint());
				if (finished) throw new Error("Artifact capture ended");
				return run(() => browser.newPage({ viewport: { width: 1280, height: 800 } }));
			};
			const abort = new Promise<never>((_, reject) => {
				if (signal) listener = addAbortListener(signal, () => reject(signal.reason));
			});
			return await bounded(Promise.race([capture(), abort]), "capture artifact previews", 8000);
		} finally {
			finished = true;
			listener?.[Symbol.dispose]();
			if (server) await close(server);
			else void launch.then(close).catch(() => undefined);
		}
	}

	async #launchChromium(
		userDataDir: string,
		sessionId: string,
		deviceScaleFactor: number,
	): Promise<BrowserContext> {
		/*
		 * Chromium refuses a profile whose lock names another host, which happens when
		 * the container's hostname changes. The registry is the profile's only owner,
		 * so any lock present at launch is stale.
		 */
		await Promise.all(
			["SingletonLock", "SingletonCookie", "SingletonSocket"].map((name) =>
				rm(join(userDataDir, name), { force: true }),
			),
		);
		const executablePath = resolveChromium(this.#options.executablePath);
		collectClosedPipes();
		playwright ??= import("playwright-core");
		const { chromium } = await playwright;
		const context = await chromium.launchPersistentContext(userDataDir, {
			executablePath,
			headless: this.#options.headless ?? true,
			viewport: this.viewport,
			deviceScaleFactor,
			args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
		});
		this.#options.log?.("browser launched", { sessionId, executablePath, deviceScaleFactor });
		return context;
	}
	async #openTab(sessionId: string): Promise<{ tabId: string; page: Page }> {
		const browser = await this.#sessionBrowser(sessionId);
		/*
		 * The session can be released while this launch is in flight. Writing the tab
		 * anyway would leave a record naming a gone session against a closed context,
		 * which `listTabs` would keep handing out until the server stopped.
		 */
		if (this.#stopped || !this.#browsers.has(sessionId)) {
			throw new MicaError("invalid_state", "that session is no longer open");
		}
		/*
		 * A persistent context starts with one blank page. Adopt it for the session's
		 * first tab instead of leaving it behind, which would show the user an extra
		 * empty page for the life of the browser.
		 */
		const existing = browser.context.pages();
		const adoptable = existing.find(
			(candidate) =>
				![...this.#tabs.values()].some((tab) => tab.page === candidate) &&
				!this.#helperPages.has(candidate) &&
				!candidate.isClosed(),
		);
		const page = adoptable ?? (await bounded(browser.context.newPage(), "opening a page"));
		const id = crypto.randomUUID();
		const tab: Tab = {
			info: {
				id,
				sessionId,
				index: browser.nextIndex,
				url: page.url(),
				title: "",
				viewport: this.viewport,
				createdAt: Date.now(),
				attached: false,
				closed: false,
			},
			page,
			cdp: undefined,
			watcher: undefined,
			busy: false,
			restarting: false,
		};
		browser.nextIndex += 1;
		this.#tabs.set(id, tab);

		this.#watchPage(tab, page);
		return { tabId: id, page };
	}

	#watchPage(tab: Tab, page: Page): void {
		page.on("framenavigated", (frame) => {
			if (frame !== page.mainFrame()) return;
			void this.#noteNavigation(tab);
		});
		page.on("close", () => {
			/* A frozen browser's pages can report closing long after the restart replaced them. */
			if (tab.restarting || tab.page !== page) return;
			tab.info.closed = true;
			tab.info.attached = false;
			tab.watcher?.sink({ type: "browser.closed" });
			tab.watcher = undefined;
			tab.cdp = undefined;
		});
	}

	async #noteNavigation(tab: Tab): Promise<void> {
		tab.info.url = tab.page.url();
		/* A title read races the next navigation, and a stale title is worse than none. */
		tab.info.title = await tab.page.title().catch(() => tab.info.title);
		tab.watcher?.sink({
			type: "browser.navigated",
			url: tab.info.url,
			title: tab.info.title,
		});
	}

	#require(tabId: string): Tab {
		const tab = this.#tabs.get(tabId);
		if (!tab) throw new MicaError("browser_tab_not_found", `no browser tab ${tabId}`);
		return tab;
	}

	/**
	 * Start sending frames to a watcher, and hand back the frame it starts from.
	 *
	 * The first frame is a screenshot rather than the first screencast event, because
	 * CDP emits only on repaint: attaching to a still page would otherwise leave the
	 * pane blank until something happened to it, which looks like a broken view.
	 */
	async attach(
		tabId: string,
		options: { quality: number; maxWidth: number },
		sink: BrowserSink,
	): Promise<{ tab: BrowserTabInfo; frame: BrowserEvent | undefined }> {
		/*
		 * Serialized per tab. Commands other than subscribe run concurrently on a
		 * socket, and the pane can ask from three places at once: its mount, its look
		 * for a tab, and a deep link from the transcript. Two attaches interleaving
		 * used to leave the first CDP session unreachable with its screencast running,
		 * so Chromium encoded and shipped every repaint to nobody for the tab's life.
		 */
		const previous = this.#attaching.get(tabId) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => this.#attachNow(tabId, options, sink));
		const tail = run.then(
			() => undefined,
			() => undefined,
		);
		this.#attaching.set(tabId, tail);
		try {
			return await run;
		} finally {
			if (this.#attaching.get(tabId) === tail) this.#attaching.delete(tabId);
		}
	}

	async #attachNow(
		tabId: string,
		options: { quality: number; maxWidth: number },
		sink: BrowserSink,
	): Promise<{ tab: BrowserTabInfo; frame: BrowserEvent | undefined }> {
		const tab = this.#require(tabId);
		if (tab.info.closed) {
			throw new MicaError("invalid_state", "that browser tab has closed");
		}
		const displaced = tab.watcher;
		if (displaced) await this.#stopScreencast(tab);

		const watcher: Watcher = {
			sink,
			quality: options.quality,
			maxWidth: options.maxWidth,
			lastSentAt: 0,
			dropped: 0,
			lastDropReportAt: Date.now(),
		};
		tab.watcher = watcher;
		tab.info.attached = true;

		await this.#startScreencast(tab, watcher);

		/* Displacing the previous watcher is announced only once this one is live. */
		if (displaced && displaced !== watcher) {
			displaced.sink({ type: "browser.detached", reason: "replaced" });
		}

		const frame = await this.#captureFrame(tab, options);
		if (frame) watcher.lastSentAt = Date.now();
		return { tab: { ...tab.info }, frame };
	}

	async #startScreencast(tab: Tab, watcher: Watcher): Promise<void> {
		let cdp: CDPSession | undefined;
		try {
			cdp = await bounded(tab.page.context().newCDPSession(tab.page), "attaching");
			const session = cdp;
			session.on("Page.screencastFrame", (payload: { data: string; sessionId: number }) => {
				void session
					.send("Page.screencastFrameAck", { sessionId: payload.sessionId })
					.catch(() => undefined);
				if (tab.watcher !== watcher) return;
				this.#deliverFrame(watcher, payload.data);
			});
			await bounded(
				session.send("Page.startScreencast", {
					format: "jpeg",
					quality: watcher.quality,
					maxWidth: watcher.maxWidth,
					maxHeight: Math.round((watcher.maxWidth * this.viewport.height) / this.viewport.width),
					everyNthFrame: 2,
				}),
				"starting the stream",
			);
			tab.cdp = session;
		} catch (error) {
			/*
			 * A page closing mid-attach, or a crashed renderer, must not leave the tab
			 * reading `attached` with no session behind it. That state enables the pane's
			 * take-control button while every event it sends is refused.
			 */
			if (cdp) await bounded(cdp.detach(), "detaching").catch(() => undefined);
			if (tab.watcher === watcher) {
				tab.watcher = undefined;
				tab.info.attached = false;
			}
			throw error;
		}
	}

	#deliverFrame(watcher: Watcher, data: string): void {
		const now = Date.now();
		if (now - watcher.lastSentAt < (this.#options.minFrameGapMs ?? MIN_FRAME_GAP_MS)) {
			watcher.dropped += 1;
			const reportGap = this.#options.dropReportMs ?? DROP_REPORT_MS;
			if (now - watcher.lastDropReportAt >= reportGap && watcher.dropped > 0) {
				watcher.sink({ type: "browser.dropped", frames: watcher.dropped });
				watcher.dropped = 0;
				watcher.lastDropReportAt = now;
			}
			return;
		}
		watcher.lastSentAt = now;
		/*
		 * The frame's own size is not the viewport's when maxWidth scaled it down, and the
		 * client needs the drawn size to map a click back to a page coordinate. CDP reports
		 * it per frame, but only the scaled width is predictable, so it is derived once.
		 */
		watcher.sink({
			type: "browser.frame",
			data,
			width: watcher.maxWidth,
			height: Math.round((watcher.maxWidth * this.viewport.height) / this.viewport.width),
		});
	}

	/**
	 * The frame a watcher starts from.
	 *
	 * Scaled the same way the screencast is. Taken at full size it made the very first
	 * frame the heaviest one of the session, which is the opposite of what somebody
	 * choosing a lighter stream asked for. `clip.scale` is the only way to have
	 * Chromium do the resizing, since Playwright's own screenshot cannot.
	 */
	async #captureFrame(
		tab: Tab,
		options: { quality: number; maxWidth: number },
	): Promise<BrowserEvent | undefined> {
		const { width, height } = this.viewport;
		const deviceScaleFactor = this.#browsers.get(tab.info.sessionId)?.deviceScaleFactor ?? 1;
		const scale = Math.min(1, options.maxWidth / width);
		const scaled = {
			width: Math.max(1, Math.round(width * scale)),
			height: Math.max(1, Math.round(height * scale)),
		};
		const viaCdp = await captureClip(tab.page, deviceScaleFactor, {
			quality: options.quality,
			clip: { x: 0, y: 0, width, height, scale },
		}).catch(() => undefined);
		if (typeof viaCdp === "string" && viaCdp.length > 0) {
			return { type: "browser.frame", data: viaCdp, ...scaled };
		}
		/* A page that will not answer CDP can still usually answer a screenshot. */
		const shot = await tab.page
			.screenshot({ type: "jpeg", quality: options.quality, scale: "css" })
			.catch(() => undefined);
		if (!shot) return undefined;
		return { type: "browser.frame", data: shot.toString("base64"), width, height };
	}

	async #stopScreencast(tab: Tab): Promise<void> {
		const cdp = tab.cdp;
		tab.cdp = undefined;
		if (!cdp) return;
		await bounded(cdp.send("Page.stopScreencast"), "stopping the stream").catch(() => undefined);
		await bounded(cdp.detach(), "detaching").catch(() => undefined);
	}

	/** Stop sending frames. The page keeps running and the agent keeps driving it. */
	async detach(tabId: string, reason?: "server_shutdown" | "session_deleted"): Promise<void> {
		const tab = this.#tabs.get(tabId);
		if (!tab) return;
		const watcher = tab.watcher;
		tab.watcher = undefined;
		tab.info.attached = false;
		await this.#stopScreencast(tab);
		if (watcher && reason) watcher.sink({ type: "browser.detached", reason });
	}

	async navigate(
		tabId: string,
		action: "goto" | "back" | "forward" | "reload",
		url?: string,
	): Promise<void> {
		const tab = this.#require(tabId);
		if (tab.info.closed) throw new MicaError("invalid_state", "that browser tab has closed");
		if (tab.busy || this.#restarts.has(tab.info.sessionId)) {
			throw new MicaError(
				"invalid_state",
				"the agent is driving this page right now. Wait for its call to finish.",
			);
		}
		if (!tab.cdp) throw new MicaError("invalid_state", "attach to the tab before navigating");
		switch (action) {
			case "goto": {
				const text = url?.trim();
				if (!text) throw new MicaError("invalid_request", "enter a URL");
				let target: URL;
				try {
					target = new URL(/^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`);
				} catch {
					throw new MicaError("invalid_request", "invalid URL");
				}
				if (target.protocol !== "http:" && target.protocol !== "https:") {
					throw new MicaError("invalid_request", "only http and https URLs are allowed");
				}
				await tab.page.goto(target.href);
				return;
			}
			case "back":
				await tab.page.goBack();
				return;
			case "forward":
				await tab.page.goForward();
				return;
			case "reload":
				await tab.page.reload();
				return;
		}
	}

	/** Put a real event on the page, on the user's behalf. */
	async input(tabId: string, event: BrowserInputEvent): Promise<void> {
		const tab = this.#require(tabId);
		if (tab.info.closed) throw new MicaError("invalid_state", "that browser tab has closed");
		if (tab.busy || this.#restarts.has(tab.info.sessionId)) {
			throw new MicaError(
				"invalid_state",
				"the agent is driving this page right now. Wait for its call to finish.",
			);
		}
		const cdp = tab.cdp;
		if (!cdp) {
			throw new MicaError("invalid_state", "attach to the tab before sending input");
		}
		switch (event.kind) {
			case "mouse":
				await cdp.send("Input.dispatchMouseEvent", {
					type: mouseEventName(event.type),
					x: event.x,
					y: event.y,
					button: event.button ?? "left",
					clickCount: event.clickCount ?? (event.type === "down" || event.type === "up" ? 1 : 0),
					...(event.type === "wheel"
						? { deltaX: event.deltaX ?? 0, deltaY: event.deltaY ?? 0 }
						: {}),
				});
				return;
			case "key":
				await cdp.send("Input.dispatchKeyEvent", {
					type: event.type === "down" ? "keyDown" : "keyUp",
					key: event.key,
					...(event.code === undefined ? {} : { code: event.code }),
					...(event.text === undefined ? {} : { text: event.text }),
					modifiers: event.modifiers ?? 0,
				});
				return;
			case "text":
				await cdp.send("Input.insertText", { text: event.text });
				return;
		}
	}

	/** Kill one tab. Its record stays, so a finished transcript row can still name it. */
	async closeTab(tabId: string): Promise<void> {
		const tab = this.#require(tabId);
		await this.detach(tabId);
		await bounded(tab.page.close(), "closing the page").catch(() => undefined);
		tab.info.closed = true;
	}

	/**
	 * Everything this session owned, on detach or delete.
	 *
	 * Waits for an in-flight launch **and** an in-flight first tab. Awaiting only the
	 * launch left a tool call able to register its tab after the release loop had
	 * already walked past it.
	 */
	async releaseSession(
		sessionId: string,
		reason: "server_shutdown" | "session_deleted" = "session_deleted",
	): Promise<void> {
		await this.#restarts.get(sessionId)?.catch(() => undefined);
		const openingTab = this.#pendingTabs.get(sessionId);
		if (openingTab) await openingTab.catch(() => undefined);
		const launch = this.#pending.get(sessionId);
		if (launch) await launch.catch(() => undefined);

		for (const tab of [...this.#tabs.values()]) {
			if (tab.info.sessionId !== sessionId) continue;
			await this.detach(tab.info.id, reason);
			this.#attaching.delete(tab.info.id);
			this.#tabs.delete(tab.info.id);
		}
		const browser = this.#browsers.get(sessionId);
		this.#browsers.delete(sessionId);
		this.#scaleFactors.delete(sessionId);
		for (const [key, entry] of [...this.#agentPages.entries()]) {
			if (entry.sessionId === sessionId) this.#forgetAgentPage(key);
		}
		if (browser) await this.#closeContext(browser.context, sessionId);

		/*
		 * A deleted session's profile holds that session's cookies and local storage,
		 * and a persistent Chromium profile is tens of megabytes. Keep it across a
		 * shutdown, where the session comes back, and remove it when the session is
		 * gone for good.
		 */
		if (reason === "session_deleted") {
			await rm(join(this.#options.profileRoot, sessionId), {
				recursive: true,
				force: true,
			}).catch(() => undefined);
		}
	}

	async #closeContext(context: BrowserContext, sessionId: string): Promise<void> {
		/*
		 * Playwright's close resolves when the process has gone. A wedged Chromium never
		 * gets there, so the wait is capped and the browser handle is asked to go too.
		 * Leaking a process is bad; hanging session teardown behind one is worse.
		 */
		const closed = await Promise.race([
			context.close().then(() => true),
			new Promise<false>((resolve) => {
				setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS).unref?.();
			}),
		]).catch(() => false);
		if (!closed) {
			this.#options.log?.("browser close timed out; killing", { sessionId });
			const browser = context.browser();
			if (browser) await bounded(browser.close(), "closing the browser").catch(() => undefined);
		}
		collectClosedPipes();
	}

	/** Server shutdown. Tells every watcher why its view stopped. */
	async stop(): Promise<void> {
		this.#stopped = true;
		const sessions = new Set([...this.#tabs.values()].map((tab) => tab.info.sessionId));
		for (const sessionId of [...sessions, ...this.#browsers.keys(), ...this.#pending.keys()]) {
			await this.releaseSession(sessionId, "server_shutdown");
		}
	}
}
