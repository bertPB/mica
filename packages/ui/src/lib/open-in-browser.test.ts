import { afterEach, expect, test } from "bun:test";
import { openInBrowser, TabBlockedError } from "./open-in-browser.ts";

const realWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const shell = globalThis as { __micaOpenExternal?: unknown };
afterEach(() => {
	delete shell.__micaOpenExternal;
	if (realWindow) Object.defineProperty(globalThis, "window", realWindow);
	else delete (globalThis as { window?: unknown }).window;
});

function browser(blocked = false) {
	const log: string[] = [];
	const link = { href: "", rel: "", click: () => log.push(`${link.rel} ${link.href}`) };
	const tab = {
		opener: "app" as unknown,
		document: { createElement: () => link },
		close: () => log.push("closed"),
	};
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: {
			open: (url: string) => {
				log.push(url);
				return blocked ? null : tab;
			},
		},
	});
	return { log, tab };
}

test("the desktop app gives the address to the system browser and opens no window", async () => {
	const { log } = browser();
	const opened: string[] = [];
	shell.__micaOpenExternal = async (url: string) => void opened.push(url);
	await openInBrowser(async () => "https://server.example/s/token?v=1");
	expect(opened).toEqual(["https://server.example/s/token?v=1"]);
	expect(log).toEqual([]);
	shell.__micaOpenExternal = async () => {
		throw new Error("no browser");
	};
	await expect(openInBrowser(async () => "https://server.example/")).rejects.toThrow("no browser");
});

test("a browser opens the tab before asking for the address, without opener or referrer", async () => {
	const { log, tab } = browser();
	await openInBrowser(async () => {
		log.push("asked");
		return "https://server.example/s/token";
	});
	expect(log).toEqual(["about:blank", "asked", "noreferrer https://server.example/s/token"]);
	expect(tab.opener).toBeNull();
});

test("a failed request closes the tab, and a blocked tab is reported", async () => {
	const failed = browser();
	await expect(openInBrowser(() => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
	expect(failed.log).toEqual(["about:blank", "closed"]);
	browser(true);
	await expect(openInBrowser(async () => "https://server.example/")).rejects.toBeInstanceOf(
		TabBlockedError,
	);
});
