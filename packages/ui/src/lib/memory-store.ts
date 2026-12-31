import type { MemorySearchResult } from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import type { MicaClient } from "./client.ts";
import { isOpen } from "./projects.ts";

export type SessionMemory = {
	query: string;
	result: MemorySearchResult | null;
	loading: boolean;
	error: string | null;
};

type MemoryState = {
	bySession: Record<string, SessionMemory>;
};

export type MemoryStore = MemoryState & {
	setQuery: (sessionId: string, query: string) => void;
	list: (sessionId: string) => Promise<void>;
	search: (sessionId: string) => Promise<void>;
	forgetConnection: () => void;
	removeSession: (sessionId: string) => void;
};

const requestTokens = new Map<string, number>();

export const EMPTY_SESSION_MEMORY: SessionMemory = {
	query: "",
	result: null,
	loading: false,
	error: null,
};

function currentConnection(): { client: MicaClient; revision: number } | null {
	const app = useStore.getState();
	return app.client ? { client: app.client, revision: app.connectionRevision } : null;
}

function requestIsCurrent(client: MicaClient, sessionId: string, revision: number): boolean {
	const app = useStore.getState();
	return app.client === client && isOpen(app, sessionId) && app.connectionRevision === revision;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const useMemoryStore = create<MemoryStore>((set, get) => ({
	bySession: {},

	setQuery: (sessionId, query) => {
		set((state) => ({
			bySession: {
				...state.bySession,
				[sessionId]: { ...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY), query },
			},
		}));
	},

	list: async (sessionId) => {
		const connection = currentConnection();
		if (!connection) return;
		const { client, revision } = connection;
		const token = (requestTokens.get(sessionId) ?? 0) + 1;
		requestTokens.set(sessionId, token);
		set((state) => ({
			bySession: {
				...state.bySession,
				[sessionId]: {
					...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY),
					loading: true,
					error: null,
				},
			},
		}));
		try {
			const result = await client.send<MemorySearchResult>({
				command: "listMemory",
				sessionId,
			});
			if (!requestIsCurrent(client, sessionId, revision) || requestTokens.get(sessionId) !== token)
				return;
			set((state) => ({
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY),
						result,
						loading: false,
						error: null,
					},
				},
			}));
		} catch (error) {
			if (!requestIsCurrent(client, sessionId, revision) || requestTokens.get(sessionId) !== token)
				return;
			set((state) => ({
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY),
						loading: false,
						error: message(error),
					},
				},
			}));
		}
	},
	search: async (sessionId) => {
		const query = (get().bySession[sessionId]?.query ?? "").trim();
		if (query === "") {
			await get().list(sessionId);
			return;
		}
		const connection = currentConnection();
		if (!connection) return;
		const { client, revision } = connection;
		const token = (requestTokens.get(sessionId) ?? 0) + 1;
		requestTokens.set(sessionId, token);
		set((state) => ({
			bySession: {
				...state.bySession,
				[sessionId]: {
					...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY),
					query,
					loading: true,
					error: null,
				},
			},
		}));
		try {
			const result = await client.send<MemorySearchResult>({
				command: "searchMemory",
				sessionId,
				...(/^[a-f0-9]{64}$/u.test(query) ? { id: query } : { query }),
			});
			if (!requestIsCurrent(client, sessionId, revision) || requestTokens.get(sessionId) !== token)
				return;
			set((state) => ({
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY),
						result,
						loading: false,
						error: null,
					},
				},
			}));
		} catch (error) {
			if (!requestIsCurrent(client, sessionId, revision) || requestTokens.get(sessionId) !== token)
				return;
			set((state) => ({
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(state.bySession[sessionId] ?? EMPTY_SESSION_MEMORY),
						loading: false,
						error: message(error),
					},
				},
			}));
		}
	},

	forgetConnection: () => {
		requestTokens.clear();
		set((state) => ({
			bySession: Object.fromEntries(
				Object.entries(state.bySession).map(([sessionId, session]) => [
					sessionId,
					{
						...session,
						result: null,
						loading: false,
						error: null,
					},
				]),
			),
		}));
	},

	removeSession: (sessionId) => {
		requestTokens.delete(sessionId);
		set((state) => {
			const { [sessionId]: _removed, ...bySession } = state.bySession;
			return { bySession };
		});
	},
}));
