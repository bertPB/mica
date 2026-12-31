import type { BrowserEvent, BrowserInputEvent, BrowserTabInfo } from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import { CommandError, type MicaClient } from "./client.ts";
import { BROWSER_STREAM_SETTINGS, useGuiSettings } from "./gui-settings.ts";

export type BrowserFrame = Omit<Extract<BrowserEvent, { type: "browser.frame" }>, "type">;

export type SessionBrowser = {
	tabs: BrowserTabInfo[];
	/** The tab being shown, or null when this session has none yet. */
	activeId: string | null;
	loading: boolean;
	error: string | null;
	/** The latest paint for the active tab, retained after a page closes. */
	frame: BrowserFrame | null;
	/** Whether the user has asked to send input to the active page. */
	controlling: boolean;
};

type BrowserState = {
	bySession: Record<string, SessionBrowser>;
	/** Changes whenever a transcript row asks the shell to reveal this pane. */
	openToken: number;
	requestedTabId: string | null;
};

type BrowserListResult = {
	tabs: BrowserTabInfo[];
};

type BrowserAttachResult = {
	tab: BrowserTabInfo;
	frame?: Extract<BrowserEvent, { type: "browser.frame" }>;
};

export type BrowserStore = BrowserState & {
	load: (sessionId: string) => Promise<void>;
	attach: (tabId: string) => Promise<void>;
	detach: (tabId: string) => Promise<void>;
	close: (tabId: string) => Promise<void>;
	sendInput: (tabId: string, event: BrowserInputEvent) => Promise<void>;
	navigate: (
		tabId: string,
		action: "goto" | "back" | "forward" | "reload",
		url?: string,
	) => Promise<void>;
	setControlling: (tabId: string, on: boolean) => void;
	receive: (tabId: string, event: BrowserEvent) => void;
	requestOpen: (tabId?: string) => void;
	forgetConnection: () => void;
	removeSession: (sessionId: string) => void;
};

/*
 * Read at attach time rather than captured once, so changing the setting takes
 * effect the next time a pane opens instead of on a reload.
 */
function streamSettings(): { quality: number; maxWidth: number } {
	return BROWSER_STREAM_SETTINGS[useGuiSettings.getState().browserStream];
}
const listLoadTokens = new Map<string, number>();

type TabMatch = {
	sessionId: string;
};

const blank = (): SessionBrowser => ({
	tabs: [],
	activeId: null,
	loading: false,
	error: null,
	frame: null,
	controlling: false,
});

function protocolMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function protocolCode(error: unknown): string | undefined {
	return error instanceof CommandError ? error.protocolError.code : undefined;
}

function currentConnection(): { client: MicaClient; revision: number } | null {
	const app = useStore.getState();
	return app.client ? { client: app.client, revision: app.connectionRevision } : null;
}

function requestIsCurrent(client: MicaClient, sessionId: string, revision: number): boolean {
	const app = useStore.getState();
	return (
		app.client === client &&
		app.selectedSessionId === sessionId &&
		app.connectionRevision === revision
	);
}

async function ensureLive(sessionId: string): Promise<void> {
	await useStore.getState().ensureSessionLive(sessionId);
}

function sessionForTab(bySession: Record<string, SessionBrowser>, tabId: string): TabMatch | null {
	for (const [sessionId, state] of Object.entries(bySession)) {
		if (state.tabs.some((candidate) => candidate.id === tabId)) return { sessionId };
	}
	return null;
}

function framePayload(frame: Extract<BrowserEvent, { type: "browser.frame" }>): BrowserFrame {
	return { data: frame.data, width: frame.width, height: frame.height };
}

function detachedMessage(
	reason: Extract<BrowserEvent, { type: "browser.detached" }>["reason"],
): string {
	switch (reason) {
		case "replaced":
			return "This page is now open on another device.";
		case "server_shutdown":
			return "The server stopped the browser view.";
		case "session_deleted":
			return "The session was deleted.";
	}
}

export const useBrowserStore = create<BrowserStore>((set, get) => ({
	bySession: {},
	openToken: 0,
	requestedTabId: null,

	load: async (sessionId) => {
		const connection = currentConnection();
		if (!connection) return;
		const { client, revision } = connection;
		const listToken = (listLoadTokens.get(sessionId) ?? 0) + 1;
		listLoadTokens.set(sessionId, listToken);
		const requestIsLive = (): boolean =>
			requestIsCurrent(client, sessionId, revision) && listLoadTokens.get(sessionId) === listToken;
		set((state) => {
			const current = state.bySession[sessionId] ?? blank();
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, loading: true, error: null },
				},
			};
		});
		try {
			await ensureLive(sessionId);
			const result = await client.send<BrowserListResult>({
				command: "listBrowserTabs",
				sessionId,
			});
			if (!requestIsLive()) return;
			set((state) => {
				const current = state.bySession[sessionId] ?? blank();
				const activeId =
					current.activeId && result.tabs.some((tab) => tab.id === current.activeId)
						? current.activeId
						: (result.tabs.find((tab) => tab.attached && !tab.closed)?.id ??
							result.tabs.find((tab) => !tab.closed)?.id ??
							result.tabs[0]?.id ??
							null);
				return {
					bySession: {
						...state.bySession,
						[sessionId]: {
							...current,
							tabs: result.tabs,
							activeId,
							loading: false,
							error: null,
							frame: activeId === current.activeId ? current.frame : null,
							controlling: activeId === current.activeId ? current.controlling : false,
						},
					},
				};
			});
		} catch (error) {
			if (!requestIsLive()) return;
			set((state) => {
				const current = state.bySession[sessionId] ?? blank();
				return {
					bySession: {
						...state.bySession,
						[sessionId]: { ...current, loading: false, error: protocolMessage(error) },
					},
				};
			});
		}
	},

	attach: async (tabId) => {
		const match = sessionForTab(get().bySession, tabId);
		if (!match) throw new Error(`unknown browser tab ${tabId}`);
		const connection = currentConnection();
		if (!connection) throw new Error("not connected");
		const { client, revision } = connection;
		const { sessionId } = match;
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current) return state;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: { ...current, loading: true, error: null },
				},
			};
		});
		try {
			await ensureLive(sessionId);
			const stream = streamSettings();
			const result = await client.send<BrowserAttachResult>({
				command: "attachBrowserTab",
				tabId,
				quality: stream.quality,
				maxWidth: stream.maxWidth,
			});
			if (!requestIsCurrent(client, sessionId, revision)) return;
			const previousId = get().bySession[sessionId]?.activeId;
			set((state) => {
				const current = state.bySession[sessionId] ?? blank();
				const tabs = current.tabs.some((tab) => tab.id === result.tab.id)
					? current.tabs.map((tab) => (tab.id === result.tab.id ? result.tab : tab))
					: [...current.tabs, result.tab];
				return {
					bySession: {
						...state.bySession,
						[sessionId]: {
							...current,
							tabs,
							activeId: result.tab.id,
							loading: false,
							error: null,
							frame: result.frame?.type === "browser.frame" ? framePayload(result.frame) : null,
							controlling: false,
						},
					},
				};
			});
			if (previousId && previousId !== tabId)
				await client
					.send({ command: "detachBrowserTab", tabId: previousId })
					.catch(() => undefined);
		} catch (error) {
			if (requestIsCurrent(client, sessionId, revision)) {
				set((state) => {
					const current = state.bySession[sessionId];
					if (!current) return state;
					return {
						bySession: {
							...state.bySession,
							[sessionId]: { ...current, loading: false, error: protocolMessage(error) },
						},
					};
				});
			}
			throw error;
		}
	},

	detach: async (tabId) => {
		const match = sessionForTab(get().bySession, tabId);
		const connection = currentConnection();
		if (connection)
			await connection.client.send({ command: "detachBrowserTab", tabId }).catch(() => undefined);
		if (!match) return;
		set((state) => {
			const current = state.bySession[match.sessionId];
			if (!current) return state;
			return {
				bySession: {
					...state.bySession,
					[match.sessionId]: {
						...current,
						tabs: current.tabs.map((tab) => (tab.id === tabId ? { ...tab, attached: false } : tab)),
						controlling: current.activeId === tabId ? false : current.controlling,
					},
				},
			};
		});
	},

	close: async (tabId) => {
		const match = sessionForTab(get().bySession, tabId);
		if (!match) return;
		const connection = currentConnection();
		if (!connection) throw new Error("not connected");
		try {
			await connection.client.send({ command: "closeBrowserTab", tabId });
		} catch (error) {
			if (protocolCode(error) !== "browser_tab_not_found") {
				set((state) => {
					const current = state.bySession[match.sessionId];
					if (!current) return state;
					return {
						bySession: {
							...state.bySession,
							[match.sessionId]: { ...current, error: protocolMessage(error) },
						},
					};
				});
				return;
			}
		}
		set((state) => {
			const current = state.bySession[match.sessionId];
			if (!current) return state;
			return {
				bySession: {
					...state.bySession,
					[match.sessionId]: {
						...current,
						tabs: current.tabs.map((tab) =>
							tab.id === tabId ? { ...tab, attached: false, closed: true } : tab,
						),
						controlling: current.activeId === tabId ? false : current.controlling,
					},
				},
			};
		});
	},

	sendInput: async (tabId, event) => {
		const match = sessionForTab(get().bySession, tabId);
		const connection = currentConnection();
		if (!connection) return;
		try {
			await connection.client.send({ command: "browserInput", tabId, event });
		} catch (error) {
			if (!match) return;
			set((state) => {
				const current = state.bySession[match.sessionId];
				if (!current) return state;
				return {
					bySession: {
						...state.bySession,
						[match.sessionId]: { ...current, error: protocolMessage(error) },
					},
				};
			});
		}
	},

	navigate: async (tabId, action, url) => {
		const match = sessionForTab(get().bySession, tabId);
		const connection = currentConnection();
		if (!match || !connection) return;
		const current = get().bySession[match.sessionId];
		if (!current?.controlling || current.activeId !== tabId) return;
		const { client, revision } = connection;
		let error: string | null = null;
		try {
			await client.send({
				command: "browserNavigate",
				sessionId: match.sessionId,
				tabId,
				action,
				...(url === undefined ? {} : { url }),
			});
		} catch (cause) {
			error = protocolMessage(cause);
		}
		if (!requestIsCurrent(client, match.sessionId, revision)) return;
		set((state) => {
			const current = state.bySession[match.sessionId];
			if (!current || current.activeId !== tabId) return state;
			return { bySession: { ...state.bySession, [match.sessionId]: { ...current, error } } };
		});
	},

	setControlling: (tabId, on) => {
		const match = sessionForTab(get().bySession, tabId);
		if (!match) return;
		set((state) => {
			const current = state.bySession[match.sessionId];
			if (!current) return state;
			const quietInputNote =
				"The agent is driving this page right now. Wait for its call to finish.";
			return {
				bySession: {
					...state.bySession,
					[match.sessionId]: {
						...current,
						controlling: on,
						error: !on && current.error === quietInputNote ? null : current.error,
					},
				},
			};
		});
	},

	receive: (tabId, event) => {
		const match = sessionForTab(get().bySession, tabId);
		if (!match) return;
		set((state) => {
			const current = state.bySession[match.sessionId];
			if (!current) return state;
			const tab = current.tabs.find((candidate) => candidate.id === tabId);
			if (!tab) return state;
			switch (event.type) {
				case "browser.frame":
					if (current.activeId !== tabId) return state;
					return {
						bySession: {
							...state.bySession,
							[match.sessionId]: {
								...current,
								frame: framePayload(event),
								tabs: current.tabs.map((candidate) =>
									candidate.id === tabId ? { ...candidate, attached: true } : candidate,
								),
							},
						},
					};
				case "browser.dropped":
					return state;
				case "browser.navigated":
					return {
						bySession: {
							...state.bySession,
							[match.sessionId]: {
								...current,
								tabs: current.tabs.map((candidate) =>
									candidate.id === tabId
										? { ...candidate, url: event.url, title: event.title }
										: candidate,
								),
							},
						},
					};
				case "browser.closed":
					return {
						bySession: {
							...state.bySession,
							[match.sessionId]: {
								...current,
								tabs: current.tabs.map((candidate) =>
									candidate.id === tabId
										? { ...candidate, closed: true, attached: false }
										: candidate,
								),
								controlling: current.activeId === tabId ? false : current.controlling,
							},
						},
					};
				case "browser.detached":
					return {
						bySession: {
							...state.bySession,
							[match.sessionId]: {
								...current,
								tabs: current.tabs.map((candidate) =>
									candidate.id === tabId ? { ...candidate, attached: false } : candidate,
								),
								controlling: current.activeId === tabId ? false : current.controlling,
								error: detachedMessage(event.reason),
							},
						},
					};
			}
		});
	},

	requestOpen: (tabId) => {
		set((state) => ({
			openToken: state.openToken + 1,
			requestedTabId: tabId ?? null,
		}));
	},

	forgetConnection: () => {
		listLoadTokens.clear();
		set((state) => ({
			bySession: Object.fromEntries(
				Object.entries(state.bySession).map(([sessionId, session]) => [
					sessionId,
					{
						...session,
						loading: false,
						controlling: false,
						tabs: session.tabs.map((tab) => ({ ...tab, attached: false })),
					},
				]),
			),
		}));
	},

	removeSession: (sessionId) => {
		listLoadTokens.delete(sessionId);
		set((state) => {
			const bySession = { ...state.bySession };
			delete bySession[sessionId];
			return { bySession };
		});
	},
}));
