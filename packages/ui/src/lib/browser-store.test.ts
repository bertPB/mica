import { describe, expect, test } from "bun:test";
import type { BrowserTabInfo } from "@mica/protocol";
import { useStore } from "../store.ts";
import { type SessionBrowser, useBrowserStore } from "./browser-store.ts";
import { BROWSER_STREAM_SETTINGS, useGuiSettings } from "./gui-settings.ts";

const SESSION = "s1";
const TAB_ID = "11111111-1111-4111-8111-111111111111";

function tab(overrides: Partial<BrowserTabInfo> = {}): BrowserTabInfo {
	return {
		id: overrides.id ?? TAB_ID,
		sessionId: SESSION,
		index: 1,
		url: "https://example.test/",
		title: "Example",
		viewport: { width: 1440, height: 900 },
		createdAt: 1,
		attached: true,
		closed: false,
		...overrides,
	};
}

function browser(overrides: Partial<SessionBrowser> = {}): SessionBrowser {
	return {
		tabs: [tab()],
		activeId: TAB_ID,
		loading: false,
		error: null,
		frame: { data: "old", width: 1440, height: 900 },
		controlling: false,
		...overrides,
	};
}

function reset(overrides: Partial<SessionBrowser> = {}): void {
	useBrowserStore.setState({
		bySession: { [SESSION]: browser(overrides) },
		openToken: 0,
		requestedTabId: null,
	});
}

test("navigation requires control, sends the session and displays failures", async () => {
	const previous = useStore.getState();
	const sent: unknown[] = [];
	let fail = false;
	useStore.setState({
		selectedSessionId: SESSION,
		client: {
			send: async (command: unknown) => {
				sent.push(command);
				if (fail) throw new Error("navigation failed");
				return {};
			},
		} as unknown as NonNullable<typeof previous.client>,
	});
	try {
		reset();
		await useBrowserStore.getState().navigate(TAB_ID, "reload");
		expect(sent).toEqual([]);
		useBrowserStore.getState().setControlling(TAB_ID, true);
		await useBrowserStore.getState().navigate(TAB_ID, "goto", "example.com");
		expect(sent).toEqual([
			{
				command: "browserNavigate",
				sessionId: SESSION,
				tabId: TAB_ID,
				action: "goto",
				url: "example.com",
			},
		]);
		fail = true;
		await useBrowserStore.getState().navigate(TAB_ID, "back");
		expect(useBrowserStore.getState().bySession[SESSION]?.error).toBe("navigation failed");
		fail = false;
		await useBrowserStore.getState().navigate(TAB_ID, "reload");
		expect(useBrowserStore.getState().bySession[SESSION]?.error).toBeNull();
	} finally {
		useStore.setState(previous);
	}
});

describe("browser events", () => {
	test("a frame replaces the current frame", () => {
		reset();

		useBrowserStore.getState().receive(TAB_ID, {
			type: "browser.frame",
			data: "new",
			width: 1280,
			height: 800,
		});

		expect(useBrowserStore.getState().bySession[SESSION]?.frame).toEqual({
			data: "new",
			width: 1280,
			height: 800,
		});
	});

	test("navigation updates the active tab", () => {
		reset();

		useBrowserStore.getState().receive(TAB_ID, {
			type: "browser.navigated",
			url: "https://example.test/next",
			title: "Next page",
		});

		expect(useBrowserStore.getState().bySession[SESSION]?.tabs[0]).toMatchObject({
			url: "https://example.test/next",
			title: "Next page",
		});
	});

	test("a closed tab keeps its last frame", () => {
		reset();
		const frame = useBrowserStore.getState().bySession[SESSION]?.frame;

		useBrowserStore.getState().receive(TAB_ID, { type: "browser.closed" });

		const state = useBrowserStore.getState().bySession[SESSION];
		expect(state?.tabs[0]?.closed).toBe(true);
		expect(state?.tabs[0]?.attached).toBe(false);
		expect(state?.frame).toBe(frame);
	});

	test("detaching clears attachment and explains why", () => {
		reset();

		useBrowserStore.getState().receive(TAB_ID, {
			type: "browser.detached",
			reason: "replaced",
		});

		const state = useBrowserStore.getState().bySession[SESSION];
		expect(state?.tabs[0]?.attached).toBe(false);
		expect(state?.error).toBe("This page is now open on another device.");
	});
});

test("requestOpen increments its token and records the requested tab", () => {
	reset();

	useBrowserStore.getState().requestOpen(TAB_ID);
	const first = useBrowserStore.getState();
	useBrowserStore.getState().requestOpen();
	const second = useBrowserStore.getState();

	expect(first.openToken).toBe(1);
	expect(first.requestedTabId).toBe(TAB_ID);
	expect(second.openToken).toBe(2);
	expect(second.requestedTabId).toBeNull();
});

/*
 * The pair used to be two constants in this file, so a server across a slow link
 * had no way to be sent less. The point of the setting is that it reaches the wire.
 */
describe("what a watched page costs", () => {
	test("every choice is a real pair, ordered by weight", () => {
		const { light, balanced, sharp } = BROWSER_STREAM_SETTINGS;

		expect(light.quality).toBeLessThan(balanced.quality);
		expect(balanced.quality).toBeLessThan(sharp.quality);
		expect(light.maxWidth).toBeLessThan(balanced.maxWidth);
		expect(balanced.maxWidth).toBeLessThan(sharp.maxWidth);
	});

	test("the chosen pair is what attach sends", async () => {
		reset({ tabs: [tab({ attached: false })], activeId: null });
		useGuiSettings.setState({ browserStream: "light" });
		const sent: Array<Record<string, unknown>> = [];
		useStore.setState({
			client: {
				send: async (command: Record<string, unknown>) => {
					sent.push(command);
					if (command.command === "attachBrowserTab") return { tab: tab() };
					return {};
				},
			} as never,
			selectedSessionId: SESSION,
			connectionRevision: 1,
			/* Attaching a pane must not drag a whole live-session handshake in with it. */
			ensureSessionLive: async () => undefined,
		} as never);

		await useBrowserStore
			.getState()
			.attach(TAB_ID)
			.catch(() => undefined);

		const attach = sent.find((command) => command.command === "attachBrowserTab");
		expect(attach).toMatchObject({
			quality: BROWSER_STREAM_SETTINGS.light.quality,
			maxWidth: BROWSER_STREAM_SETTINGS.light.maxWidth,
		});
		useGuiSettings.setState({ browserStream: "balanced" });
	});
});
