import type { TerminalEvent, TerminalInfo } from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import { CommandError, type MicaClient } from "./client.ts";

export type SessionTerminals = {
	terminals: TerminalInfo[];
	/** The tab being shown, or null when this session has none yet. */
	activeId: string | null;
	loading: boolean;
	error: string | null;
	/** Bumped on every successful attach. The panel resets xterm and replays. */
	generation: number;
	/** Replay payload for the current attach. */
	backlog: string;
	droppedBytes: number;
};

type TerminalState = { bySession: Record<string, SessionTerminals> };

type TerminalAttachResult = {
	terminal: TerminalInfo;
	backlog: string;
};

type TerminalListResult = {
	terminals: TerminalInfo[];
};

export type TerminalStore = TerminalState & {
	load: (sessionId: string) => Promise<void>;
	open: (sessionId: string, cols: number, rows: number) => Promise<void>;
	select: (sessionId: string, terminalId: string, cols: number, rows: number) => Promise<void>;
	clearActive: (sessionId: string) => void;
	detach: (terminalId: string) => Promise<void>;
	input: (terminalId: string, data: string) => Promise<void>;
	resize: (terminalId: string, cols: number, rows: number) => Promise<void>;
	close: (sessionId: string, terminalId: string) => Promise<void>;
	receive: (terminalId: string, event: TerminalEvent) => void;
	setOutputSink: (terminalId: string, sink: ((data: string) => void) | null) => void;
	forgetConnection: () => void;
	removeSession: (sessionId: string) => void;
};

const TERMINAL_OUTPUT_QUEUE_BYTES = 256 * 1024;
type PendingOutput = { chunks: string[]; bytes: number };
const sinks = new Map<string, (data: string) => void>();
const pendingOutput = new Map<string, PendingOutput>();
const textEncoder = new TextEncoder();
let terminalActionToken = 0;
type AttachIntent = {
	token: number;
	client: MicaClient;
	revision: number;
	completion: Promise<boolean>;
	resolve: (succeeded: boolean) => void;
};

const attachIntents = new Map<string, AttachIntent>();
const listLoadTokens = new Map<string, number>();

const blank = (): SessionTerminals => ({
	terminals: [],
	activeId: null,
	loading: false,
	error: null,
	generation: 0,
	backlog: "",
	droppedBytes: 0,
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
function nextTerminalAction(): number {
	terminalActionToken += 1;
	return terminalActionToken;
}
function beginAttachIntent(client: MicaClient, revision: number, terminalId: string): AttachIntent {
	const token = nextTerminalAction();
	let resolve!: (succeeded: boolean) => void;
	const completion = new Promise<boolean>((done) => {
		resolve = done;
	});
	const intent = { token, client, revision, completion, resolve };
	attachIntents.set(terminalId, intent);
	return intent;
}
function actionIsCurrent(
	client: MicaClient,
	sessionId: string,
	revision: number,
	token: number,
): boolean {
	return token === terminalActionToken && requestIsCurrent(client, sessionId, revision);
}
function flushPendingOutput(terminalId: string, sink: (data: string) => void): void {
	const pending = pendingOutput.get(terminalId);
	if (!pending) return;
	pendingOutput.delete(terminalId);
	if (pending.chunks.length > 0) sink(pending.chunks.join(""));
}

function queueOutput(terminalId: string, data: string): number {
	const bytes = textEncoder.encode(data).byteLength;
	const pending = pendingOutput.get(terminalId) ?? { chunks: [], bytes: 0 };
	pending.chunks.push(data);
	pending.bytes += bytes;
	let droppedBytes = 0;
	while (pending.bytes > TERMINAL_OUTPUT_QUEUE_BYTES) {
		const dropped = pending.chunks.shift();
		if (dropped === undefined) break;
		const droppedSize = textEncoder.encode(dropped).byteLength;
		pending.bytes -= droppedSize;
		droppedBytes += droppedSize;
	}
	if (pending.chunks.length === 0) pendingOutput.delete(terminalId);
	else pendingOutput.set(terminalId, pending);
	return droppedBytes;
}

function clearInactiveOutput(terminals: TerminalInfo[], activeId: string | null): void {
	for (const terminal of terminals) {
		if (terminal.id === activeId) continue;
		sinks.delete(terminal.id);
		pendingOutput.delete(terminal.id);
	}
}
type TerminalCleanupCommand = "closeTerminal" | "detachTerminal";

async function cleanupTerminal(
	client: MicaClient,
	command: TerminalCleanupCommand,
	terminalId: string,
): Promise<void> {
	await client.send({ command, terminalId }).catch(() => undefined);
}
async function cleanupStaleAttachment(
	client: MicaClient,
	revision: number,
	token: number,
	terminalId: string,
): Promise<void> {
	let intent = attachIntents.get(terminalId);
	while (
		intent &&
		intent.token > token &&
		intent.client === client &&
		intent.revision === revision
	) {
		const succeeded = await intent.completion;
		const latest = attachIntents.get(terminalId);
		if (latest === intent) {
			if (succeeded) return;
			break;
		}
		intent = latest;
	}
	await cleanupTerminal(client, "detachTerminal", terminalId);
}

/**
 * Make sure this socket is watching the session before touching its terminals.
 *
 * The server authorizes terminal commands by subscription, and its grace clock kills a
 * session's terminals once nothing is watching that session. Selecting a session in the
 * sidebar does not subscribe on its own, so without this the panel opened against a
 * session the socket was not watching and every command was refused.
 */
async function ensureLive(sessionId: string): Promise<void> {
	await useStore.getState().ensureSessionLive(sessionId);
}

function sessionForTerminal(
	bySession: Record<string, SessionTerminals>,
	terminalId: string,
): { sessionId: string; state: SessionTerminals; terminal: TerminalInfo } | null {
	for (const [sessionId, state] of Object.entries(bySession)) {
		const terminal = state.terminals.find((candidate) => candidate.id === terminalId);
		if (terminal) return { sessionId, state, terminal };
	}
	return null;
}

export const useTerminalStore = create<TerminalStore>((set, get) => ({
	bySession: {},

	load: async (sessionId) => {
		const connection = currentConnection();
		if (!connection) return;
		const { client, revision } = connection;
		const listToken = (listLoadTokens.get(sessionId) ?? 0) + 1;
		listLoadTokens.set(sessionId, listToken);
		const actionToken = terminalActionToken;
		const listRequestIsCurrent = (): boolean =>
			requestIsCurrent(client, sessionId, revision) && listLoadTokens.get(sessionId) === listToken;
		const clearLoading = (): void => {
			if (!listRequestIsCurrent()) return;
			set((state) => {
				const current = state.bySession[sessionId];
				if (!current?.loading) return state;
				return {
					bySession: {
						...state.bySession,
						[sessionId]: { ...current, loading: false },
					},
				};
			});
		};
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
			const result = await client.send<TerminalListResult>({ command: "listTerminals", sessionId });
			if (!listRequestIsCurrent()) return;
			if (actionToken !== terminalActionToken) {
				clearLoading();
				return;
			}
			set((state) => {
				const latest = state.bySession[sessionId] ?? blank();
				const activeTerminal = latest.terminals.find((terminal) => terminal.id === latest.activeId);
				const activeId =
					latest.activeId &&
					(result.terminals.some((terminal) => terminal.id === latest.activeId) ||
						activeTerminal?.serviceOwned === true)
						? latest.activeId
						: null;
				const terminals =
					activeTerminal?.serviceOwned && activeId
						? [...result.terminals, activeTerminal]
						: result.terminals;
				clearInactiveOutput(latest.terminals, activeId);
				clearInactiveOutput(terminals, activeId);
				return {
					bySession: {
						...state.bySession,
						[sessionId]: {
							...latest,
							terminals,
							activeId,
							loading: false,
							error: null,
							...(activeId ? {} : { backlog: "", droppedBytes: 0 }),
						},
					},
				};
			});
		} catch (error) {
			if (!listRequestIsCurrent()) return;
			if (actionToken !== terminalActionToken) {
				clearLoading();
				return;
			}
			set((state) => {
				const latest = state.bySession[sessionId] ?? blank();
				return {
					bySession: {
						...state.bySession,
						[sessionId]: { ...latest, loading: false, error: protocolMessage(error) },
					},
				};
			});
		}
	},

	open: async (sessionId, cols, rows) => {
		const token = nextTerminalAction();
		const connection = currentConnection();
		if (!connection) throw new Error("not connected");
		const { client, revision } = connection;
		const previous = get().bySession[sessionId] ?? blank();
		let result: TerminalAttachResult;
		try {
			await ensureLive(sessionId);
			if (!actionIsCurrent(client, sessionId, revision, token)) return;
			result = await client.send<TerminalAttachResult>({
				command: "openTerminal",
				sessionId,
				cols,
				rows,
			});
		} catch (error) {
			if (actionIsCurrent(client, sessionId, revision, token)) {
				set((state) => ({
					bySession: {
						...state.bySession,
						[sessionId]: {
							...(state.bySession[sessionId] ?? previous),
							loading: false,
							error: protocolMessage(error),
						},
					},
				}));
			}
			if (!actionIsCurrent(client, sessionId, revision, token)) return;
			throw error;
		}
		if (!actionIsCurrent(client, sessionId, revision, token)) {
			await cleanupTerminal(client, "closeTerminal", result.terminal.id);
			return;
		}
		const current = get().bySession[sessionId] ?? blank();
		clearInactiveOutput(current.terminals, result.terminal.id);
		set((state) => {
			const latest = state.bySession[sessionId] ?? current;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...latest,
						terminals: [...latest.terminals, result.terminal],
						activeId: result.terminal.id,
						loading: false,
						error: null,
						generation: latest.generation + 1,
						backlog: result.backlog,
						droppedBytes: 0,
					},
				},
			};
		});
		if (current.activeId && current.activeId !== result.terminal.id)
			await cleanupTerminal(client, "detachTerminal", current.activeId);
	},

	select: async (sessionId, terminalId, cols, rows) => {
		const connection = currentConnection();
		if (!connection) throw new Error("not connected");
		const { client, revision } = connection;
		const intent = beginAttachIntent(client, revision, terminalId);
		const token = intent.token;
		const previous = get().bySession[sessionId] ?? blank();
		try {
			await ensureLive(sessionId);
			if (!actionIsCurrent(client, sessionId, revision, token)) {
				intent.resolve(false);
				return;
			}
			const result = await client.send<TerminalAttachResult>({
				command: "attachTerminal",
				terminalId,
				cols,
				rows,
			});
			intent.resolve(true);
			if (!actionIsCurrent(client, sessionId, revision, token)) {
				await cleanupStaleAttachment(client, revision, token, result.terminal.id);
				return;
			}
			const current = get().bySession[sessionId] ?? blank();
			clearInactiveOutput(current.terminals, result.terminal.id);
			set((state) => {
				const latest = state.bySession[sessionId] ?? current;
				const ordinary = latest.terminals
					.filter((terminal) => !terminal.serviceOwned)
					.map((terminal) => (terminal.id === result.terminal.id ? result.terminal : terminal));
				const terminals = ordinary.some((terminal) => terminal.id === result.terminal.id)
					? ordinary
					: [...ordinary, result.terminal];
				return {
					bySession: {
						...state.bySession,
						[sessionId]: {
							...latest,
							terminals,
							activeId: result.terminal.id,
							loading: false,
							error: null,
							generation: latest.generation + 1,
							backlog: result.backlog,
							droppedBytes: 0,
						},
					},
				};
			});
			if (current.activeId && current.activeId !== result.terminal.id)
				await cleanupTerminal(client, "detachTerminal", current.activeId);
		} catch (error) {
			intent.resolve(false);
			if (!actionIsCurrent(client, sessionId, revision, token)) return;
			set((state) => ({
				bySession: {
					...state.bySession,
					[sessionId]: {
						...(state.bySession[sessionId] ?? previous),
						error: protocolMessage(error),
					},
				},
			}));
		}
	},
	clearActive: (sessionId) => {
		set((state) => {
			const current = state.bySession[sessionId];
			if (!current || current.activeId === null) return state;
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...current,
						activeId: null,
						backlog: "",
						droppedBytes: 0,
						generation: current.generation + 1,
					},
				},
			};
		});
	},
	detach: async (terminalId) => {
		const token = nextTerminalAction();
		const connection = currentConnection();
		if (!connection) {
			pendingOutput.delete(terminalId);
			const intent = attachIntents.get(terminalId);
			if (!intent || intent.token <= token) attachIntents.delete(terminalId);
			return;
		}
		await connection.client.send({ command: "detachTerminal", terminalId }).catch(() => undefined);
		pendingOutput.delete(terminalId);
		const intent = attachIntents.get(terminalId);
		if (!intent || intent.token <= token) attachIntents.delete(terminalId);
	},

	input: async (terminalId, data) => {
		const connection = currentConnection();
		if (!connection) throw new Error("not connected");
		await connection.client.send({ command: "terminalInput", terminalId, data });
	},

	resize: async (terminalId, cols, rows) => {
		const connection = currentConnection();
		if (!connection) return;
		await connection.client.send({ command: "terminalResize", terminalId, cols, rows });
	},

	close: async (sessionId, terminalId) => {
		const token = nextTerminalAction();
		const connection = currentConnection();
		if (!connection) throw new Error("not connected");
		const { client, revision } = connection;
		try {
			await client.send({ command: "closeTerminal", terminalId });
		} catch (error) {
			if (protocolCode(error) !== "terminal_not_found") {
				if (actionIsCurrent(client, sessionId, revision, token)) {
					set((state) => {
						const current = state.bySession[sessionId];
						if (!current) return state;
						return {
							bySession: {
								...state.bySession,
								[sessionId]: { ...current, error: protocolMessage(error) },
							},
						};
					});
				}
				return;
			}
		}
		sinks.delete(terminalId);
		pendingOutput.delete(terminalId);
		const intent = attachIntents.get(terminalId);
		if (!intent || intent.token <= token) attachIntents.delete(terminalId);
		let nextToSelect: TerminalInfo | undefined;
		set((state) => {
			const latest = state.bySession[sessionId];
			if (!latest) return state;
			const index = latest.terminals.findIndex((terminal) => terminal.id === terminalId);
			if (index < 0) return state;
			const remaining = latest.terminals.filter((terminal) => terminal.id !== terminalId);
			const latestWasActive = latest.activeId === terminalId;
			if (latestWasActive) nextToSelect = index > 0 ? remaining[index - 1] : remaining[0];
			return {
				bySession: {
					...state.bySession,
					[sessionId]: {
						...latest,
						terminals: remaining,
						activeId: latestWasActive ? null : latest.activeId,
						backlog: latestWasActive ? "" : latest.backlog,
						generation: latestWasActive ? latest.generation + 1 : latest.generation,
						error: null,
					},
				},
			};
		});
		if (nextToSelect && actionIsCurrent(client, sessionId, revision, token))
			await get().select(sessionId, nextToSelect.id, nextToSelect.cols, nextToSelect.rows);
	},

	receive: (terminalId, event) => {
		const match = sessionForTerminal(get().bySession, terminalId);
		if (!match) return;
		if (event.type === "terminal.output") {
			if (match.state.activeId !== terminalId) return;
			const sink = sinks.get(terminalId);
			if (sink) sink(event.data);
			else {
				const droppedBytes = queueOutput(terminalId, event.data);
				if (droppedBytes > 0) {
					set((state) => {
						const current = state.bySession[match.sessionId];
						if (!current) return state;
						return {
							bySession: {
								...state.bySession,
								[match.sessionId]: {
									...current,
									droppedBytes: current.droppedBytes + droppedBytes,
								},
							},
						};
					});
				}
			}
			return;
		}
		if (event.type === "terminal.dropped") {
			set((state) => {
				const current = state.bySession[match.sessionId];
				if (!current) return state;
				return {
					bySession: {
						...state.bySession,
						[match.sessionId]: {
							...current,
							droppedBytes: current.droppedBytes + event.bytes,
						},
					},
				};
			});
			return;
		}
		if (event.type === "terminal.exit") {
			set((state) => {
				const current = state.bySession[match.sessionId];
				if (!current) return state;
				return {
					bySession: {
						...state.bySession,
						[match.sessionId]: {
							...current,
							terminals: current.terminals.map((terminal) =>
								terminal.id === terminalId
									? {
											...terminal,
											exited: true,
											...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
										}
									: terminal,
							),
						},
					},
				};
			});
			return;
		}

		sinks.delete(terminalId);
		pendingOutput.delete(terminalId);
		set((state) => {
			const current = state.bySession[match.sessionId];
			if (!current) return state;
			const isActive = current.activeId === terminalId;
			if (event.reason === "session_deleted") {
				attachIntents.delete(terminalId);
				return {
					bySession: {
						...state.bySession,
						[match.sessionId]: {
							...current,
							terminals: current.terminals.filter((terminal) => terminal.id !== terminalId),
							activeId: isActive ? null : current.activeId,
							backlog: isActive ? "" : current.backlog,
							error: "The session was deleted.",
						},
					},
				};
			}
			return {
				bySession: {
					...state.bySession,
					[match.sessionId]: {
						...current,
						activeId: isActive ? null : current.activeId,
						backlog: isActive ? "" : current.backlog,
						error:
							event.reason === "replaced"
								? "This terminal is now open on another device."
								: "The server stopped the terminal.",
					},
				},
			};
		});
	},

	setOutputSink: (terminalId, sink) => {
		if (sink) {
			sinks.set(terminalId, sink);
			flushPendingOutput(terminalId, sink);
		} else {
			sinks.delete(terminalId);
			pendingOutput.delete(terminalId);
		}
	},

	forgetConnection: () => {
		sinks.clear();
		pendingOutput.clear();
		attachIntents.clear();
		listLoadTokens.clear();
		set((state) => ({
			bySession: Object.fromEntries(
				Object.entries(state.bySession).map(([sessionId, session]) => [
					sessionId,
					{ ...session, loading: false },
				]),
			),
		}));
	},
	removeSession: (sessionId) => {
		const session = get().bySession[sessionId];
		for (const terminal of session?.terminals ?? []) {
			sinks.delete(terminal.id);
			pendingOutput.delete(terminal.id);
			attachIntents.delete(terminal.id);
		}
		listLoadTokens.delete(sessionId);
		set((state) => {
			const bySession = { ...state.bySession };
			delete bySession[sessionId];
			return { bySession };
		});
	},
}));
