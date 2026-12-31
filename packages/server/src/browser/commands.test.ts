import { describe, expect, test } from "bun:test";
import {
	type BrowserEvent,
	type BrowserInputEvent,
	type BrowserTabInfo,
	MicaError,
	type ServerFrame,
} from "@mica/protocol";
import { type DispatchContext, dispatch, releaseBrowserSocket } from "../dispatch.ts";
import type { ClientHub, ClientSocket } from "../hub.ts";
import type { BrowserTabRegistry } from "./registry.ts";

const TAB_ID = "00000000-0000-4000-8000-000000000001";
const OTHER_TAB_ID = "00000000-0000-4000-8000-000000000002";

const tab: BrowserTabInfo = {
	id: TAB_ID,
	sessionId: "s1",
	index: 1,
	url: "https://example.test/",
	title: "Example",
	viewport: { width: 1440, height: 900 },
	createdAt: 1,
	attached: false,
	closed: false,
};

function socket(): ClientSocket {
	return { send: () => undefined };
}

class FakeRegistry {
	busy = false;
	sink: ((event: BrowserEvent) => void) | undefined;
	detached: string[] = [];
	tabs = [tab];
	navigations: unknown[] = [];
	async navigate(tabId: string, action: string, url?: string): Promise<void> {
		this.navigations.push({ tabId, action, url });
	}

	listTabs(sessionId: string): BrowserTabInfo[] {
		return this.tabs.filter((entry) => entry.sessionId === sessionId);
	}

	tabInfo(tabId: string): BrowserTabInfo | undefined {
		return this.tabs.find((entry) => entry.id === tabId);
	}

	async attach(
		tabId: string,
		_options: { quality: number; maxWidth: number },
		sink: (event: BrowserEvent) => void,
	): Promise<{ tab: BrowserTabInfo; frame: BrowserEvent }> {
		const attached = this.tabInfo(tabId);
		if (!attached) throw new MicaError("browser_tab_not_found", "missing tab");
		this.sink = sink;
		return {
			tab: { ...attached, attached: true },
			frame: { type: "browser.frame", data: "jpeg", width: 1440, height: 900 },
		};
	}

	async detach(tabId: string): Promise<void> {
		this.detached.push(tabId);
	}

	async input(_tabId: string, _event: BrowserInputEvent): Promise<void> {
		if (this.busy) throw new MicaError("invalid_state", "busy");
	}

	async closeTab(tabId: string): Promise<void> {
		this.detached.push(tabId);
	}

	async releaseSession(sessionId: string): Promise<void> {
		for (const entry of this.tabs) {
			if (entry.sessionId === sessionId) this.detached.push(entry.id);
		}
	}
}

function context(
	registry: FakeRegistry,
	client: ClientSocket,
	frames: ServerFrame[] = [],
): DispatchContext {
	const hub = {
		isSubscribed: () => true,
		sendTo: (_socket: ClientSocket, frame: ServerFrame) => frames.push(frame),
	} as unknown as ClientHub;
	return {
		browser: registry as unknown as BrowserTabRegistry,
		browserSockets: new Map([[client, new Set<string>()]]),
		hub,
		socket: client,
	} as unknown as DispatchContext;
}

describe("browser command dispatch", () => {
	test("dispatches each navigation action and refuses a different session", async () => {
		const registry = new FakeRegistry();
		const ctx = context(registry, socket());
		for (const action of ["goto", "back", "forward", "reload"] as const) {
			await dispatch(
				{ command: "browserNavigate", sessionId: "s1", tabId: TAB_ID, action, url: "example.com" },
				ctx,
			);
			expect(registry.navigations.at(-1)).toEqual({ tabId: TAB_ID, action, url: "example.com" });
		}
		await expect(
			dispatch(
				{ command: "browserNavigate", sessionId: "other", tabId: TAB_ID, action: "reload" },
				ctx,
			),
		).rejects.toMatchObject({ code: "invalid_request" });
	});
	test("lists the registry's tabs", async () => {
		const registry = new FakeRegistry();
		const client = socket();
		const result = await dispatch(
			{ command: "listBrowserTabs", sessionId: "s1" },
			context(registry, client),
		);

		expect(result).toEqual({ tabs: [tab] });
	});

	test("attaches with the first frame and sends events through the requesting socket", async () => {
		const registry = new FakeRegistry();
		const client = socket();
		const frames: ServerFrame[] = [];
		const ctx = context(registry, client, frames);
		const result = await dispatch(
			{
				command: "attachBrowserTab",
				tabId: TAB_ID,
				quality: 80,
				maxWidth: 1200,
			},
			ctx,
		);

		expect(result).toEqual({
			tab: { ...tab, attached: true },
			frame: { type: "browser.frame", data: "jpeg", width: 1440, height: 900 },
		});
		const event: BrowserEvent = {
			type: "browser.navigated",
			url: "https://example.test/next",
			title: "Next",
		};
		registry.sink?.(event);
		expect(frames).toEqual([{ kind: "browser-event", tabId: TAB_ID, event }]);
	});

	test("rejects user input while the registry reports the tab busy", async () => {
		const registry = new FakeRegistry();
		registry.busy = true;
		const client = socket();
		await expect(
			dispatch(
				{
					command: "browserInput",
					tabId: TAB_ID,
					event: { kind: "mouse", type: "move", x: 2, y: 3 },
				},
				context(registry, client),
			),
		).rejects.toMatchObject({ code: "invalid_state" });
	});

	test("rejects an unknown tab id with browser_tab_not_found", async () => {
		const registry = new FakeRegistry();
		const client = socket();
		await expect(
			dispatch(
				{
					command: "browserInput",
					tabId: OTHER_TAB_ID,
					event: { kind: "text", text: "hello" },
				},
				context(registry, client),
			),
		).rejects.toMatchObject({ code: "browser_tab_not_found" });
	});

	test("closing a socket detaches the tabs it was watching", async () => {
		const registry = new FakeRegistry();
		const client = socket();
		const sockets = new Map<ClientSocket, Set<string>>([[client, new Set([TAB_ID])]]);

		await releaseBrowserSocket(client, registry as unknown as BrowserTabRegistry, sockets);

		expect(registry.detached).toEqual([TAB_ID]);
		expect(sockets.has(client)).toBe(false);
	});
});
