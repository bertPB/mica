import type { CDPSession, Page } from "playwright-core";

const DEFAULT_BOUND_MS = 5_000;

/**
 * Cap one call into Chromium.
 *
 * A CDP call sent to a frozen Chromium never settles, not even once the process is
 * killed, and one such await held a density restart, and every call queued behind
 * it, for good.
 */
export function bounded<T>(promise: Promise<T>, label: string, ms = DEFAULT_BOUND_MS): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`${label} timed out: the browser is not responding`)),
			ms,
		);
		timer.unref?.();
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

const sessions = new WeakMap<Page, Promise<CDPSession>>();

type Clip = { x: number; y: number; width: number; height: number; scale: number };

/**
 * A clipped `Page.captureScreenshot` that leaves the page's pixel density alone.
 *
 * Chromium restores the capturing session's own device metrics after a clipped
 * capture, and a session with none resets a 2x page to 1x until Playwright's next
 * screenshot. So each page keeps one capture session that mirrors the page's
 * metrics first, and it is never detached, because detaching drops them the same
 * way. Mirrored, CDP multiplies `clip.scale` by the density, so it is divided out.
 */
export async function captureClip(
	page: Page,
	deviceScaleFactor: number,
	params: { quality: number; clip: Clip; captureBeyondViewport?: boolean },
): Promise<string | undefined> {
	let session = sessions.get(page);
	if (!session) {
		session = bounded(page.context().newCDPSession(page), "attaching for a capture");
		sessions.set(page, session);
	}
	try {
		const cdp = await session;
		const viewport = page.viewportSize();
		const mirrored = deviceScaleFactor !== 1 && viewport !== null;
		if (mirrored) {
			await bounded(
				cdp.send("Emulation.setDeviceMetricsOverride", {
					...viewport,
					deviceScaleFactor,
					mobile: false,
					screenWidth: viewport.width,
					screenHeight: viewport.height,
				}),
				"matching the page's metrics",
			);
		}
		const scale = mirrored ? params.clip.scale / deviceScaleFactor : params.clip.scale;
		const result = (await bounded(
			cdp.send("Page.captureScreenshot", {
				format: "jpeg",
				...params,
				clip: { ...params.clip, scale },
			}),
			"capturing the page",
		)) as { data?: string };
		return typeof result.data === "string" && result.data.length > 0 ? result.data : undefined;
	} catch (error) {
		sessions.delete(page);
		throw error;
	}
}
