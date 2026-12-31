/** The small browser surface given to model-authored code. */

import { setTimeout as delay } from "node:timers/promises";
import type { BrowserDetails, BrowserStep } from "@mica/protocol";
import type { Locator, Page } from "playwright-core";
import { captureClip } from "../browser/capture.ts";
import { boundOperations } from "../browser/registry.ts";
import { restoreSignIns } from "../browser/sign-ins.ts";
import { type Settled, type SettleOptions, settlePage } from "./browser-page-state.ts";

export const MAX_THUMBNAILS = 3;
const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
const WAIT_POLL_MS = 50;
/**
 * How long reading a region may take before it gives up.
 *
 * Short on purpose. An element that is not there in two seconds is not coming, and
 * the useful answer at that point is what the page has instead.
 */
const SNAPSHOT_TIMEOUT_MS = 2_000;
/**
 * How wide an image handed to the model may be.
 *
 * A model pays per pixel, so this is the line between legible and expensive. 900
 * reads as well as the full page for anything that is mostly text.
 */
const DEFAULT_SCREENSHOT_WIDTH = 900;
const SCREENSHOT_QUALITY = 80;
/**
 * Raw CDP sends carry no timeout, and Chromium can leave a capture unanswered for
 * good (a tab that is not producing frames). Unbounded, that hung the tool call.
 */
const CDP_CAPTURE_TIMEOUT_MS = 5_000;
const FALLBACK_SCREENSHOT_TIMEOUT_MS = 15_000;

export function withTimeout<T>(
	promise: Promise<T>,
	ms: number,
	label: string,
	onTimeout?: () => void,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`${label} timed out after ${ms}ms`));
			onTimeout?.();
		}, ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type WaitOptions = { timeoutMs?: number; label?: string };
type ReloadOptions = { bustCache?: boolean };
type Rect = { x: number; y: number; width: number; height: number };
type LookOptions = { page?: Page; selector?: string; clip?: Rect; fullPage?: boolean };
export type LookImage = { type: "image"; mimeType: string; data: string };

/* Each image costs the model about as much as a screenful of text. */
export const MAX_LOOKS = 4;

/*
 * A real phone at an enlarged display size, measured from its screenshot: 374x813 CSS px
 * at about 3x, a 44px status bar and a 16px gesture bar.
 */
const PHONE = {
	viewport: { width: 374, height: 813 },
	deviceScaleFactor: 3,
	insets: { top: 44, bottom: 16, left: 0, right: 0 },
};
/*
 * Keyed by the page that asked, so a restarted browser gets a fresh phone and each
 * helper agent's page has its own rather than driving the main agent's.
 */
const phones = new WeakMap<Page, Promise<Page>>();

export type BrowserCandidate = {
	tag: string;
	id: string;
	class: string;
	text: string;
	"aria-label": string;
};

export type BrowserScope = {
	page: Page;
	wait<T>(predicate: () => T | Promise<T>, options?: WaitOptions): Promise<Awaited<T>>;
	settle(options?: SettleOptions): Promise<Settled>;
	reload(options?: ReloadOptions): Promise<void>;
	type(selector: string, text: string): Promise<void>;
	candidates(selector: string): Promise<BrowserCandidate[]>;
	snapshot(selector?: string): Promise<string>;
	shot(): Promise<void>;
	look(options?: LookOptions): Promise<string>;
	phone(): Promise<Page>;
	restoreSignIns(): Promise<string[]>;
};

type StepEntry = {
	step: BrowserStep;
	capture: boolean;
	fixedThumbnail: boolean;
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function pageState(page: Page): Promise<{ url: string; title: string }> {
	let url = "";
	let title = "";
	try {
		url = page.url();
	} catch {
		// A closed page has no current URL to report.
	}
	try {
		title = await withTimeout(page.title(), CDP_CAPTURE_TIMEOUT_MS, "page title");
	} catch {
		// A closed page has no title to report.
	}
	return { url, title };
}

export async function waitForPage<T>(
	predicate: () => T | Promise<T>,
	options: WaitOptions = {},
	signal?: AbortSignal,
	/** When the run itself has to be over. A longer wait ends here, while it can still say why. */
	runEndsAt = Number.POSITIVE_INFINITY,
): Promise<Awaited<T>> {
	if (typeof predicate !== "function") throw new TypeError("wait needs a predicate function");
	const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
		throw new RangeError("wait timeoutMs must be a non-negative finite number");
	}
	const label = options.label?.trim() || "condition";
	const deadline = Math.min(Date.now() + timeoutMs, runEndsAt);
	for (;;) {
		signal?.throwIfAborted();
		try {
			const value = await predicate();
			signal?.throwIfAborted();
			if (value) return value as Awaited<T>;
		} catch {
			// The page may not have the requested element yet. Keep polling until the deadline.
		}
		signal?.throwIfAborted();
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			const cut = deadline === runEndsAt ? " (one run may take 90 s; wait again in the next)" : "";
			throw new Error(`wait timed out: ${label}${cut}`);
		}
		await delay(Math.min(WAIT_POLL_MS, remaining), undefined, { signal });
	}
}

export async function reloadPage(page: Page, options: ReloadOptions = {}): Promise<void> {
	if (!options.bustCache) {
		await page.reload();
		return;
	}

	const cdp = await page.context().newCDPSession(page);
	try {
		await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
		await page.reload();
	} finally {
		await cdp.detach().catch(() => undefined);
	}
}

export async function typeIntoPage(page: Page, selector: string, text: string): Promise<void> {
	await page.locator(selector).focus();
	await page.keyboard.type(text);
}

function describeCandidates(locator: Locator, wanted: string[]): Promise<BrowserCandidate[]> {
	return locator.evaluateAll((elements, words) => {
		const matches = (element: Element) => {
			const name =
				`${element.textContent ?? ""} ${element.getAttribute("aria-label") ?? ""}`.toLowerCase();
			return words.filter((word) => name.includes(word)).length;
		};
		const ranked =
			words.length === 0
				? elements
				: elements
						.map((element) => ({ element, score: matches(element) }))
						.sort((left, right) => right.score - left.score)
						.map(({ element }) => element);
		return ranked.slice(0, 20).map((element) => ({
			tag: element.tagName.toLowerCase(),
			id: element.getAttribute("id") ?? "",
			class: element.getAttribute("class") ?? "",
			text: (element.textContent ?? "").replace(/\s+/gu, " ").trim().slice(0, 200),
			"aria-label": element.getAttribute("aria-label") ?? "",
		}));
	}, wanted);
}

export async function findCandidates(
	page: Page,
	selector: string,
	signal?: AbortSignal,
	/** Lowercase words of what was looked for. Elements that share them come first. */
	wanted: string[] = [],
): Promise<BrowserCandidate[]> {
	signal?.throwIfAborted();
	try {
		const matches = await describeCandidates(page.locator(selector), wanted);
		if (matches.length > 0) return matches;
	} catch {
		// An invalid or stale selector should still produce useful page context.
	}

	for (const fallback of ["body *", "*"]) {
		signal?.throwIfAborted();
		try {
			return await describeCandidates(page.locator(fallback), wanted);
		} catch {
			// A fake page or a page that closed may not support the fallback query.
		}
	}
	signal?.throwIfAborted();
	return [];
}

/**
 * Read a page, or one region of it, as an accessibility tree.
 *
 * Three things here exist because of one bad run. A selector that matched nothing
 * used to sit on Playwright's thirty second default and then say only that it timed
 * out, so the tool meant for "I do not know this page" punished not knowing it
 * hardest. A selector matching several elements threw on strict mode instead of
 * showing any of them. And neither failure said what the page did have.
 *
 * `count()` resolves at once and never waits, so a miss costs nothing.
 */
export async function snapshotPage(
	page: Page,
	selector?: string,
	signal?: AbortSignal,
): Promise<string> {
	const target = selector ?? "body";
	const locator = page.locator(target);
	const count = await locator.count().catch(() => 0);
	if (count === 0) {
		const nearby = await findCandidates(page, target, signal);
		return [
			`Nothing matches ${target}. Here is what the page does have:`,
			JSON.stringify(nearby, null, 1),
		].join("\n");
	}
	const tree = await locator.first().ariaSnapshot({ timeout: SNAPSHOT_TIMEOUT_MS });
	if (count === 1) return tree;
	return `${target} matches ${count} elements. This is the first one.\n\n${tree}`;
}

/**
 * CDP clips are in document coordinates, not viewport ones, so a clip at 0,0 on a
 * scrolled page captures the top of the document instead of what is on screen.
 */
async function viewportState(
	page: Page,
): Promise<{ scroll: { x: number; y: number }; deviceScaleFactor: number }> {
	const state = await withTimeout(
		page.evaluate(() => ({ x: window.scrollX, y: window.scrollY, dpr: window.devicePixelRatio })),
		CDP_CAPTURE_TIMEOUT_MS,
		"scroll offset",
	).catch(() => undefined);
	return {
		scroll: { x: state?.x ?? 0, y: state?.y ?? 0 },
		deviceScaleFactor: state?.dpr || 1,
	};
}

async function captureThumbnail(page: Page): Promise<string | undefined> {
	try {
		const viewport = page.viewportSize();
		if (!viewport || viewport.width <= 0 || viewport.height <= 0) throw new Error("no viewport");
		const { scroll, deviceScaleFactor } = await viewportState(page);
		const data = await captureClip(page, deviceScaleFactor, {
			quality: 40,
			clip: { ...scroll, width: viewport.width, height: viewport.height, scale: 0.25 },
		});
		if (data) return data;
	} catch {
		// Some Chromium targets do not expose a CDP session. Playwright still can capture a still.
	}

	try {
		const bytes = await page.screenshot({
			type: "jpeg",
			quality: 40,
			scale: "css",
			timeout: FALLBACK_SCREENSHOT_TIMEOUT_MS,
		});
		return Buffer.from(bytes).toString("base64");
	} catch {
		return undefined;
	}
}

export type ScreenshotCapture = {
	data: string;
	width: number;
	height: number;
	bytes: number;
};

async function screenshotDimensions(
	page: Page,
	selector: string | undefined,
	fullPage: boolean,
	clip: Rect | undefined,
): Promise<{ width: number; height: number }> {
	if (clip !== undefined) {
		return {
			width: Math.max(1, Math.round(clip.width)),
			height: Math.max(1, Math.round(clip.height)),
		};
	}
	if (selector !== undefined) {
		const box = await page
			.locator(selector)
			.boundingBox()
			.catch(() => null);
		if (box)
			return {
				width: Math.max(1, Math.round(box.width)),
				height: Math.max(1, Math.round(box.height)),
			};
	}
	if (fullPage && selector === undefined) {
		try {
			const dimensions = await page.evaluate(() => ({
				width: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
				height: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0),
			}));
			if (dimensions.width > 0 && dimensions.height > 0) return dimensions;
		} catch {
			// A fake page may not implement evaluate. The viewport remains useful.
		}
	}
	const viewport = page.viewportSize();
	return {
		width: Math.max(1, viewport?.width ?? 1),
		height: Math.max(1, viewport?.height ?? 1),
	};
}

/**
 * Capture a page, or one element, with a bound on how wide the image gets.
 *
 * The bound is not cosmetic. A model pays for an image in proportion to its pixels,
 * roughly width times height over 750 tokens, so a full 1440x900 costs about 1,700
 * and the same page at 900 wide costs about 675 and reads just as well. `clip.scale`
 * is the only way to have Chromium do the resizing, since Playwright's screenshot
 * cannot, and a page that will not answer CDP still usually answers a screenshot.
 */
export async function captureScreenshot(
	page: Page,
	options: {
		fullPage?: boolean;
		selector?: string;
		clip?: Rect;
		maxWidth?: number;
		/*
		 * The CDP path mirrors the page's metrics with `mobile: false` on a session of its
		 * own, and that override outlives the capture. A phone context showing a page with
		 * no viewport tag went from a 980px layout to 374px and stayed there. The session's
		 * own page never emulates a phone.
		 */
		viaCdp?: boolean;
	} = {},
): Promise<ScreenshotCapture> {
	const fullPage = options.fullPage ?? false;
	const { selector, clip } = options;
	const full = await screenshotDimensions(page, selector, fullPage, clip);
	const maxWidth = options.maxWidth ?? DEFAULT_SCREENSHOT_WIDTH;
	const scale = Math.min(1, maxWidth / full.width);
	const scaled = {
		width: Math.max(1, Math.round(full.width * scale)),
		height: Math.max(1, Math.round(full.height * scale)),
	};

	const view = await viewportState(page);
	const scroll = fullPage ? { x: 0, y: 0 } : view.scroll;
	const origin =
		clip !== undefined
			? { x: scroll.x + clip.x, y: scroll.y + clip.y }
			: selector === undefined
				? scroll
				: await page
						.locator(selector)
						.boundingBox()
						.then((box) => (box ? { x: box.x + scroll.x, y: box.y + scroll.y } : scroll))
						.catch(() => scroll);
	const viaCdp =
		options.viaCdp === false
			? undefined
			: await captureClip(page, view.deviceScaleFactor, {
					quality: SCREENSHOT_QUALITY,
					captureBeyondViewport: fullPage,
					clip: { ...origin, width: full.width, height: full.height, scale },
				}).catch(() => undefined);
	if (typeof viaCdp === "string" && viaCdp.length > 0) {
		return {
			data: viaCdp,
			...scaled,
			bytes: Math.round((viaCdp.length * 3) / 4),
		};
	}

	const bytes =
		selector === undefined
			? await page.screenshot({
					type: "jpeg",
					quality: SCREENSHOT_QUALITY,
					fullPage,
					...(clip === undefined ? {} : { clip }),
					scale: "css",
					timeout: FALLBACK_SCREENSHOT_TIMEOUT_MS,
				})
			: await page.locator(selector).screenshot({
					type: "jpeg",
					quality: SCREENSHOT_QUALITY,
					scale: "css",
					timeout: FALLBACK_SCREENSHOT_TIMEOUT_MS,
				});
	return {
		data: Buffer.from(bytes).toString("base64"),
		...full,
		bytes: bytes.length,
	};
}

export class BrowserStepRecorder {
	readonly #page: Page;
	readonly #steps: StepEntry[] = [];
	#captures = 0;

	constructor(page: Page) {
		this.#page = page;
	}

	get stepCount(): number {
		return this.#steps.length;
	}

	get lastStepIndex(): number {
		return this.#steps.length - 1;
	}

	/**
	 * Run one action and record what it did.
	 *
	 * A still is taken here, while the page still looks the way this step left it.
	 * Taking them all at the end instead attributed the final state to every step,
	 * which is exactly the thing the trail exists to avoid claiming.
	 *
	 * One slot is held back for the closing state, so a run always shows where it
	 * ended even after the budget has gone on the way there.
	 */
	async action<T>(
		label: string,
		operation: () => T | Promise<T>,
		options: { capture?: boolean } = {},
	): Promise<T> {
		const startedAt = Date.now();
		let failure: string | undefined;
		try {
			return await operation();
		} catch (error) {
			failure = errorMessage(error);
			throw error;
		} finally {
			const state = await pageState(this.#page);
			const entry: StepEntry = {
				step: {
					label,
					...state,
					durationMs: Math.max(0, Date.now() - startedAt),
					...(failure === undefined ? {} : { error: failure }),
				},
				capture: options.capture ?? true,
				fixedThumbnail: false,
			};
			this.#steps.push(entry);
			/*
			 * The first step, a failure, and anything that asked for a still are worth a
			 * picture at their own moment. Everything else is covered by the closing one.
			 */
			const wanted =
				entry.capture &&
				(this.#steps.length === 1 || failure !== undefined || options.capture === true);
			if (wanted && this.#captures < MAX_THUMBNAILS - 1) {
				const data = await captureThumbnail(this.#page);
				if (data !== undefined) {
					entry.step.thumbnail = data;
					this.#captures += 1;
				}
			}
		}
	}

	setThumbnail(index: number, data: string): void {
		const entry = this.#steps[index];
		if (!entry || data.length === 0) return;
		if (entry.step.thumbnail === undefined) {
			if (this.#captures >= MAX_THUMBNAILS) return;
			this.#captures += 1;
		}
		entry.step.thumbnail = data;
		entry.fixedThumbnail = true;
	}

	async finish(tabId?: string): Promise<BrowserDetails> {
		/*
		 * The last step ends where the run ends, so a still taken now genuinely shows
		 * it. That is why this one is left until here rather than taken in `action`.
		 */
		const last = [...this.#steps].reverse().find((entry) => entry.capture);
		if (last && last.step.thumbnail === undefined && this.#captures < MAX_THUMBNAILS) {
			const data = await captureThumbnail(this.#page);
			if (data !== undefined) {
				last.step.thumbnail = data;
				this.#captures += 1;
			}
		}
		const state = await pageState(this.#page);
		return {
			...(tabId === undefined ? {} : { tabId }),
			...state,
			steps: this.#steps.map((entry) => entry.step),
		};
	}
}

/*
 * A context from the session's own browser, so it closes with it. The sign-ins are
 * copied once, when the phone opens.
 */
async function openPhone(owner: Page): Promise<Page> {
	const context = owner.context();
	const browser = context.browser();
	if (!browser) throw new Error("phone() needs the session's browser");
	const phone = await browser.newContext({
		viewport: PHONE.viewport,
		deviceScaleFactor: PHONE.deviceScaleFactor,
		isMobile: true,
		hasTouch: true,
		storageState: await context.storageState({ indexedDB: true }),
	});
	/* Its own context outlives the session's, so it goes with the page that opened it. */
	owner.once("close", () => void phone.close().catch(() => undefined));
	boundOperations(phone);
	const page = await phone.newPage();
	const cdp = await phone.newCDPSession(page);
	await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: PHONE.insets });
	return page;
}

async function phonePage(owner: Page, signal?: AbortSignal): Promise<Page> {
	signal?.throwIfAborted();
	let opening = phones.get(owner);
	if (!opening) {
		opening = openPhone(owner);
		phones.set(owner, opening);
		opening.catch(() => phones.delete(owner));
	}
	const page = await opening;
	if (!page.isClosed()) return page;
	if (phones.get(owner) === opening) phones.delete(owner);
	return await phonePage(owner, signal);
}

export function browserScopeFor(
	page: Page,
	recorder: BrowserStepRecorder,
	looks: LookImage[] = [],
	signal?: AbortSignal,
	authStatePath?: string,
	runEndsAt?: number,
): BrowserScope {
	return {
		page,
		wait: (predicate, options) =>
			recorder.action(`wait: ${options?.label?.trim() || "condition"}`, () =>
				waitForPage(predicate, options, signal, runEndsAt),
			),
		settle: ({ page: target = page, timeoutMs } = {}) =>
			recorder.action("settle", () =>
				settlePage(target, timeoutMs === undefined ? {} : { timeoutMs }, signal),
			),
		reload: (options) => recorder.action("reload", () => reloadPage(page, options)),
		type: (selector, text) =>
			recorder.action(`type: ${selector}`, () => typeIntoPage(page, selector, text)),
		candidates: (selector) =>
			recorder.action(`candidates: ${selector}`, () => findCandidates(page, selector, signal)),
		snapshot: (selector) =>
			recorder.action(`snapshot${selector === undefined ? "" : `: ${selector}`}`, () =>
				snapshotPage(page, selector, signal),
			),
		/* The one helper whose whole purpose is a still, so it asks for one explicitly. */
		shot: () => recorder.action("shot", () => undefined, { capture: true }),
		/*
		 * The model's own eyes inside a run. `browser_screenshot` sees only the session's
		 * page, so a page the run opened, such as a phone-shaped context, was invisible to
		 * the model. The image also becomes the step's still, so the person sees it too.
		 */
		look: async (options = {}) => {
			if (looks.length >= MAX_LOOKS) {
				throw new Error(`look() returns at most ${MAX_LOOKS} images per run`);
			}
			const target = options.page ?? page;
			const label = options.selector === undefined ? "look" : `look: ${options.selector}`;
			const shot = await recorder.action(
				label,
				() =>
					captureScreenshot(target, {
						fullPage: options.fullPage ?? false,
						...(options.selector === undefined ? {} : { selector: options.selector }),
						...(options.clip === undefined ? {} : { clip: options.clip }),
						viaCdp: target === page,
					}),
				{ capture: false },
			);
			recorder.setThumbnail(recorder.lastStepIndex, shot.data);
			looks.push({ type: "image", mimeType: "image/jpeg", data: shot.data });
			return `${shot.width}x${shot.height}`;
		},
		phone: () => recorder.action("phone", () => phonePage(page, signal), { capture: false }),
		restoreSignIns: () =>
			recorder.action(
				"restoreSignIns",
				async () => (authStatePath ? await restoreSignIns(page.context(), authStatePath) : []),
				{ capture: false },
			),
	};
}

export { errorMessage, pageState };
