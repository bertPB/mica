import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	type ActionRun,
	type ChatMessage,
	type MessagePage,
	type ModelInfo,
	type ModelRole,
	type PlanDecision,
	type PlanState,
	PROTOCOL_VERSION,
	type ProviderAuthProvider,
	type SessionResult,
	type SessionState,
	type SessionStats,
	type WorkflowRun,
} from "@mica/protocol";
import { CommandError } from "./lib/client.ts";
import { attachmentBanner } from "./lib/store-events.ts";
import { applyHistory, emptyTimeline, timelineMessages } from "./lib/timeline.ts";
import { transcriptCache } from "./lib/transcript-cache.ts";
import { useStore } from "./store.ts";

type StoreSocketFrame = {
	id?: string;
	kind?: string;
	payload?: { command?: string; sessionId?: string; [key: string]: unknown };
};

class StoreFakeSocket extends EventTarget {
	static readonly OPEN = 1;
	static readonly CLOSED = 3;
	static instances: StoreFakeSocket[] = [];
	static onSend: ((socket: StoreFakeSocket, frame: StoreSocketFrame) => void) | undefined;
	readonly url: string;
	readyState = 0;

	constructor(url: string) {
		super();
		this.url = url;
		StoreFakeSocket.instances.push(this);
	}

	open(): void {
		this.readyState = StoreFakeSocket.OPEN;
		this.dispatchEvent(new Event("open"));
	}

	message(frame: unknown): void {
		this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
	}

	close(): void {
		this.readyState = StoreFakeSocket.CLOSED;
		this.dispatchEvent(new Event("close"));
	}

	send(data: string): void {
		StoreFakeSocket.onSend?.(this, JSON.parse(data) as StoreSocketFrame);
	}
}

const respondStoreRequest = (socket: StoreFakeSocket, id: string, data: unknown): void => {
	queueMicrotask(() => socket.message({ kind: "result", id, data }));
};

const rejectStoreRequest = (socket: StoreFakeSocket, id: string): void => {
	queueMicrotask(() =>
		socket.message({
			kind: "error",
			id,
			error: { code: "internal", message: "state unavailable", retryable: false },
		}),
	);
};

const flushStoreTasks = async (rounds = 16): Promise<void> => {
	for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

type StoreGlobalEventConnection = {
	socket: StoreFakeSocket;
	commands: string[];
	modelRequestIds: string[];
	sessionListRequestIds: string[];
};
const startStoreGlobalEventConnection = (
	options: {
		deferSessionList?: boolean;
		unseenSessionResults?: Record<string, SessionResult>;
		selectedSessionId?: string | null;
	} = {},
): StoreGlobalEventConnection => {
	const commands: string[] = [];
	const modelRequestIds: string[] = [];
	const sessionListRequestIds: string[] = [];
	StoreFakeSocket.instances = [];
	StoreFakeSocket.onSend = (socket, frame) => {
		const command = frame.payload?.command;
		const id = frame.id;
		if (!command || !id) return;
		commands.push(command);
		switch (command) {
			case "listSessions":
				useStore.setState({
					selectedSessionId:
						options.selectedSessionId !== undefined ? options.selectedSessionId : "selected",
					activity: { selected: false },
					historyLoaded: {},
					models: {},
					modelLoadStates: {},
				});
				if (options.deferSessionList) {
					sessionListRequestIds.push(id);
					return;
				}
				respondStoreRequest(socket, id, {
					sessions: [
						{
							id: "selected",
							path: "/work/selected.jsonl",
							cwd: "/work",
							createdAt: 0,
							modifiedAt: 0,
							messageCount: 0,
							sizeBytes: 0,
							status: "complete",
						},
					],
					skippedProjects: 0,
					streamingSessionIds: [],
					unseenSessionResults: options.unseenSessionResults ?? {},
					archivedSessionIds: [],
				});
				return;
			case "getMessages":
				respondStoreRequest(socket, id, {
					messages: [],
					hasOlder: false,
					totalMessages: 0,
				});
				return;
			case "getCompactedMessages":
				respondStoreRequest(socket, id, {
					messages: [],
					hasOlder: false,
					totalMessages: 0,
				});
				return;
			case "getPlan":
				respondStoreRequest(socket, id, {});
				return;
			case "getBranchPoints":
				respondStoreRequest(socket, id, []);
				return;
			case "listCommands":
				respondStoreRequest(socket, id, []);
				return;
			case "listProviderAuth":
				respondStoreRequest(socket, id, { providers: [] });
				return;
			case "listPcHosts":
				respondStoreRequest(socket, id, { hosts: [], access: { selected: "granted" } });
				return;
			case "listModels":
				modelRequestIds.push(id);
				return;
			default:
				respondStoreRequest(socket, id, undefined);
		}
	};
	useStore.getState().connect({
		id: "test-connection",
		name: "Test connection",
		serverUrl: "http://localhost",
		device: { id: "device-1", name: "Test", createdAt: 0 },
		credential: "credential",
		serverFilesAreLocal: false,
		lastConnectedAt: 0,
	});
	const socket = StoreFakeSocket.instances[0];
	if (!socket) throw new Error("fake socket was not created");
	socket.open();
	socket.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
	socket.message({
		kind: "authenticated",
		device: { id: "device-1", name: "Test", createdAt: 0 },
	});
	return { socket, commands, modelRequestIds, sessionListRequestIds };
};

const originalStoreState = useStore.getState();

afterEach(() => {
	useStore.setState({
		client: originalStoreState.client,
		selectedSessionId: originalStoreState.selectedSessionId,
		sessions: originalStoreState.sessions,
		archivedSessionIds: originalStoreState.archivedSessionIds,
		connectionRevision: originalStoreState.connectionRevision,
		activeConnection: originalStoreState.activeConnection,
		planApprovals: originalStoreState.planApprovals,
		plans: originalStoreState.plans,
		planFilePaths: originalStoreState.planFilePaths,
		planModelRoles: originalStoreState.planModelRoles,
		planExecutionTransition: originalStoreState.planExecutionTransition,
		states: originalStoreState.states,
		persistedModels: originalStoreState.persistedModels,
		attachments: originalStoreState.attachments,
		historyLoaded: originalStoreState.historyLoaded,
		timelineRevisions: originalStoreState.timelineRevisions,
		sessionEventLog: originalStoreState.sessionEventLog,
		sessionLoadStates: originalStoreState.sessionLoadStates,
		subscribedSessionId: originalStoreState.subscribedSessionId,
		hasOlder: originalStoreState.hasOlder,
		hiddenModels: originalStoreState.hiddenModels,
		providerAuth: originalStoreState.providerAuth,
		providerAuthLoading: originalStoreState.providerAuthLoading,
		providerAuthError: originalStoreState.providerAuthError,
		providerAuthLogin: originalStoreState.providerAuthLogin,
		models: originalStoreState.models,
		modelLoadStates: originalStoreState.modelLoadStates,
		newSessionCwd: originalStoreState.newSessionCwd,
		newSessionModels: originalStoreState.newSessionModels,
		newSessionDefaultModel: originalStoreState.newSessionDefaultModel,
		newSessionDefaultThinkingLevel: originalStoreState.newSessionDefaultThinkingLevel,
		newSessionModelLoadState: originalStoreState.newSessionModelLoadState,
		modelSwitching: originalStoreState.modelSwitching,
		branchPoints: originalStoreState.branchPoints,
		actionRuns: originalStoreState.actionRuns,
		settings: originalStoreState.settings,
		settingsCwd: originalStoreState.settingsCwd,
		settingsError: originalStoreState.settingsError,
		errors: originalStoreState.errors,
		activity: originalStoreState.activity,
		unseenSessionResults: originalStoreState.unseenSessionResults,
	});
});

describe("session activity refresh", () => {
	test("replaces stale timeline flags with the server list", async () => {
		const originalTimelines = useStore.getState().timelines;
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				expect(request.command).toBe("listSessions");
				return {
					sessions: [],
					skippedProjects: 0,
					streamingSessionIds: ["active"],
				} as T;
			},
		};
		useStore.setState({
			client: client as never,
			timelines: {
				idle: { ...emptyTimeline(), streaming: true },
				active: emptyTimeline(),
			},
		});

		try {
			await useStore.getState().refreshSessions();
			expect(useStore.getState().timelines.idle?.streaming).toBe(false);
			expect(useStore.getState().timelines.active?.streaming).toBe(true);
		} finally {
			useStore.setState({ timelines: originalTimelines });
		}
	});

	test("restores shared results and PC access, and marks a selected session viewed", async () => {
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const { commands } = startStoreGlobalEventConnection({
				unseenSessionResults: { selected: "finished" },
				selectedSessionId: "other",
			});
			await flushStoreTasks();
			expect(useStore.getState().pcAccess).toEqual({ selected: "granted" });
			expect(useStore.getState().unseenSessionResults).toEqual({ selected: "finished" });

			await useStore.getState().selectSession("selected");
			await flushStoreTasks();
			expect(useStore.getState().unseenSessionResults).toEqual({});
			expect(commands).toContain("markSessionViewed");
		} finally {
			useStore.getState().disconnect();
			globalThis.WebSocket = originalWebSocket;
		}
	});

	test("restores the marker when viewing fails", async () => {
		const client = {
			send: async () => {
				throw new Error("view request failed");
			},
		};
		useStore.setState({
			client: client as never,
			unseenSessionResults: { selected: "failed" },
		});

		await expect(useStore.getState().markSessionViewed("selected")).rejects.toThrow(
			"view request failed",
		);
		expect(useStore.getState().unseenSessionResults).toEqual({ selected: "failed" });
	});

	test("keeps a newer selection when reconnect recovery is still reading sessions", async () => {
		const { promise: listGate, resolve: releaseList } = Promise.withResolvers<void>();
		const { promise: listStarted, resolve: signalListStarted } = Promise.withResolvers<void>();
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				switch (request.command) {
					case "listSessions":
						signalListStarted();
						await listGate;
						useStore.setState({ selectedSessionId: "old" });
						return {
							sessions: [],
							skippedProjects: 0,
							streamingSessionIds: [],
							archivedSessionIds: [],
						} as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getPlan":
						return {} as T;
					case "getBranchPoints":
						return [] as T;
					case "listModels":
						return { models: [], status: "ready" } as T;
					default:
						return {} as T;
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			connectionRevision: 1,
			selectedSessionId: "old",
			sessions: [],
			historyLoaded: {},
			sessionLoadStates: { old: "ready" },
			subscribedSessionId: null,
			activity: {},
		});

		try {
			const recovery = useStore.getState().resync();
			await listStarted;
			const selecting = useStore.getState().selectSession("new", { fresh: true });
			releaseList();
			await Promise.all([recovery, selecting]);
			expect(useStore.getState().selectedSessionId).toBe("new");
		} finally {
			useStore.setState({
				client: originalStoreState.client,
				status: originalStoreState.status,
			});
		}
	});

	test("keeps live activity events that arrive after a list request", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const originalTimelines = useStore.getState().timelines;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const connection = startStoreGlobalEventConnection({ deferSessionList: true });
			await flushStoreTasks();
			const firstRequestId = connection.sessionListRequestIds[0];
			if (!firstRequestId) throw new Error("session list request did not start");
			useStore.setState({
				timelines: { selected: { ...emptyTimeline(), streaming: true } },
			});

			connection.socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "selected", streaming: false },
			});
			connection.socket.message({
				kind: "result",
				id: firstRequestId,
				data: {
					sessions: [],
					skippedProjects: 0,
					streamingSessionIds: ["selected"],
				},
			});
			await flushStoreTasks();
			expect(useStore.getState().timelines.selected?.streaming).toBe(false);

			const secondRefresh = useStore.getState().refreshSessions();
			const overlappingRefresh = useStore.getState().refreshSessions();
			const thirdTrigger = useStore.getState().refreshSessions();
			await flushStoreTasks();
			expect(connection.sessionListRequestIds).toHaveLength(2);
			const secondRequestId = connection.sessionListRequestIds[1];
			if (!secondRequestId) throw new Error("second session list request did not start");
			connection.socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "selected", streaming: true },
			});
			connection.socket.message({
				kind: "result",
				id: secondRequestId,
				data: { sessions: [], skippedProjects: 0, streamingSessionIds: [] },
			});
			await flushStoreTasks();
			expect(connection.sessionListRequestIds).toHaveLength(3);
			const trailingId = connection.sessionListRequestIds[2];
			if (!trailingId) throw new Error("trailing session list request did not start");
			connection.socket.message({
				kind: "result",
				id: trailingId,
				data: { sessions: [], skippedProjects: 0, streamingSessionIds: ["selected"] },
			});
			await Promise.all([secondRefresh, overlappingRefresh, thirdTrigger]);
			expect(useStore.getState().timelines.selected?.streaming).toBe(true);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
			useStore.setState({ timelines: originalTimelines });
		}
	});
});

describe("queued messages after completion", () => {
	const queuedMessage = (localId: string) => ({
		text: localId,
		images: [],
		files: [],
		mode: "followUp" as const,
		localId,
	});

	const withCompletionConnection = async (
		run: (socket: StoreFakeSocket, fallback: typeof StoreFakeSocket.onSend) => Promise<void>,
	): Promise<void> => {
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const connection = startStoreGlobalEventConnection();
			await flushStoreTasks();
			await run(connection.socket, StoreFakeSocket.onSend);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	};

	const selectQueuedSession = (entries: ReturnType<typeof queuedMessage>[]): void => {
		useStore.setState({
			selectedSessionId: "selected",
			subscribedSessionId: "selected",
			activity: { selected: true },
			queued: { selected: entries },
		});
	};

	test("refreshes a finished selected session that is no longer subscribed", async () => {
		const originalTimelines = useStore.getState().timelines;
		try {
			await withCompletionConnection(async (socket, fallback) => {
				const old: ChatMessage = {
					role: "user",
					id: "msg:0",
					index: 0,
					timestamp: 0,
					content: [],
				};
				const latest: ChatMessage = {
					role: "assistant",
					id: "msg:1",
					index: 1,
					timestamp: 1,
					content: [],
				};
				let historyReads = 0;
				StoreFakeSocket.onSend = (requestSocket, frame) => {
					if (frame.payload?.command === "getMessages" && frame.id) {
						historyReads += 1;
						respondStoreRequest(requestSocket, frame.id, {
							messages: [old, latest],
							hasOlder: false,
							totalMessages: 2,
						});
						return;
					}
					fallback?.(requestSocket, frame);
				};
				useStore.setState({
					selectedSessionId: "selected",
					subscribedSessionId: null,
					activity: { selected: false },
					historyLoaded: { selected: true },
					timelines: {
						selected: applyHistory(emptyTimeline(), [old], [], { replaceMessages: true }),
					},
				});

				socket.message({
					kind: "global-event",
					event: { type: "session.activity", sessionId: "selected", streaming: false },
				});
				await flushStoreTasks();
				expect(historyReads).toBe(1);
				expect(
					timelineMessages(useStore.getState().timelines.selected ?? emptyTimeline()).map(
						(m) => m.id,
					),
				).toEqual(["msg:0", "msg:1"]);
			});
		} finally {
			useStore.setState({ timelines: originalTimelines });
		}
	});

	test("refreshes subscribed history even when its retained copy is marked current", async () => {
		const originalTimelines = useStore.getState().timelines;
		try {
			await withCompletionConnection(async (socket, fallback) => {
				const retained: ChatMessage = {
					role: "user",
					id: "msg:0",
					index: 0,
					timestamp: 0,
					content: [],
				};
				let historyReads = 0;
				StoreFakeSocket.onSend = (requestSocket, frame) => {
					if (frame.payload?.command === "getMessages" && frame.id) {
						historyReads += 1;
						respondStoreRequest(requestSocket, frame.id, {
							messages: [retained],
							hasOlder: false,
							totalMessages: 1,
						});
						return;
					}
					fallback?.(requestSocket, frame);
				};
				useStore.setState({
					selectedSessionId: "selected",
					subscribedSessionId: "selected",
					activity: { selected: true },
					historyLoaded: { selected: true },
					timelines: {
						selected: applyHistory(emptyTimeline(), [retained], [], { replaceMessages: true }),
					},
				});

				socket.message({
					kind: "global-event",
					event: { type: "session.activity", sessionId: "selected", streaming: false },
				});
				await flushStoreTasks();
				expect(historyReads).toBe(1);
			});
		} finally {
			useStore.setState({ timelines: originalTimelines });
		}
	});

	test("a completion arriving during a history read requests a newer page", async () => {
		const originalTimelines = useStore.getState().timelines;
		try {
			await withCompletionConnection(async (socket, fallback) => {
				const old: ChatMessage = {
					role: "user",
					id: "msg:0",
					index: 0,
					timestamp: 0,
					content: [],
				};
				const latest: ChatMessage = {
					role: "assistant",
					id: "msg:1",
					index: 1,
					timestamp: 1,
					content: [],
				};
				const historyIds: string[] = [];
				StoreFakeSocket.onSend = (requestSocket, frame) => {
					if (frame.payload?.command === "getMessages" && frame.id) {
						historyIds.push(frame.id);
						return;
					}
					fallback?.(requestSocket, frame);
				};
				useStore.setState({
					selectedSessionId: "selected",
					subscribedSessionId: null,
					activity: { selected: false },
					historyLoaded: { selected: true },
					timelines: {
						selected: applyHistory(emptyTimeline(), [old], [], { replaceMessages: true }),
					},
				});
				const selecting = useStore.getState().selectSession("selected", { fresh: true });
				await flushStoreTasks();
				expect(historyIds).toHaveLength(1);
				socket.message({
					kind: "global-event",
					event: { type: "session.activity", sessionId: "selected", streaming: false },
				});
				respondStoreRequest(socket, historyIds[0] as string, {
					messages: [old],
					hasOlder: false,
					totalMessages: 1,
				});
				await flushStoreTasks();
				expect(historyIds).toHaveLength(2);
				respondStoreRequest(socket, historyIds[1] as string, {
					messages: [old, latest],
					hasOlder: false,
					totalMessages: 2,
				});
				await selecting;
				await flushStoreTasks();
				expect(
					timelineMessages(useStore.getState().timelines.selected ?? emptyTimeline()).map(
						(m) => m.id,
					),
				).toEqual(["msg:0", "msg:1"]);
			});
		} finally {
			useStore.setState({ timelines: originalTimelines });
		}
	});

	test("clears a missed user echo when the authoritative queue is empty", async () => {
		await withCompletionConnection(async (socket, fallback) => {
			const missed = queuedMessage("missed");
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (frame.payload?.command === "getState" && frame.id) {
					respondStoreRequest(requestSocket, frame.id, { queuedMessageCount: 0 });
					return;
				}
				fallback?.(requestSocket, frame);
			};
			selectQueuedSession([missed]);
			socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "selected", streaming: false },
			});
			await flushStoreTasks();
			expect(useStore.getState().queued.selected).toEqual([]);
		});
	});

	test("keeps messages queued while history and state are read", async () => {
		await withCompletionConnection(async (socket, fallback) => {
			let historyRequestId: string | undefined;
			let stateRequestId: string | undefined;
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (frame.payload?.command === "getMessages" && frame.id) {
					historyRequestId = frame.id;
					return;
				}
				if (frame.payload?.command === "getState" && frame.id) {
					stateRequestId = frame.id;
					return;
				}
				fallback?.(requestSocket, frame);
			};
			const missed = queuedMessage("missed");
			selectQueuedSession([missed]);
			socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "selected", streaming: false },
			});
			await flushStoreTasks();
			if (!historyRequestId) throw new Error("history request did not start");

			const duringHistory = queuedMessage("during-history");
			useStore.setState((state) => ({
				queued: {
					...state.queued,
					selected: [...(state.queued.selected ?? []), duringHistory],
				},
			}));
			respondStoreRequest(socket, historyRequestId, {
				messages: [],
				hasOlder: false,
				totalMessages: 0,
			});
			await flushStoreTasks();
			if (!stateRequestId) throw new Error("state request did not start");

			const duringState = queuedMessage("during-state");
			useStore.setState((state) => ({
				queued: {
					...state.queued,
					selected: [...(state.queued.selected ?? []), duringState],
				},
			}));
			respondStoreRequest(socket, stateRequestId, { queuedMessageCount: 0 });
			await flushStoreTasks();
			expect(useStore.getState().queued.selected).toEqual([duringHistory, duringState]);
		});
	});

	test("repeated socket gaps preserve one queued fresh read for the newest revision", async () => {
		await withCompletionConnection(async (socket, fallback) => {
			const reads: string[] = [];
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (
					frame.payload?.command === "getMessages" &&
					frame.payload.sessionId === "gap" &&
					frame.id
				) {
					reads.push(frame.id);
					return;
				}
				fallback?.(requestSocket, frame);
			};
			const message: ChatMessage = {
				id: "msg:0",
				index: 0,
				timestamp: 0,
				role: "assistant",
				content: [{ type: "text", text: "newest history" }],
			};
			const sync = (revision: string, resetRequired: boolean) =>
				socket.message({
					kind: "session-sync",
					sessionId: "gap",
					revision,
					sequence: 0,
					replayFromSequence: 1,
					resetRequired,
				});
			const gap = (revision: string, sequence: number) =>
				socket.message({
					kind: "session-event",
					sessionId: "gap",
					revision,
					sequence,
					event: { type: "message.end", message },
				});
			sync("r1", false);
			gap("r1", 2);
			await flushStoreTasks();
			expect(reads).toHaveLength(1);
			gap("r1", 3);
			sync("r2", true);
			gap("r2", 2);
			gap("r2", 3);
			await flushStoreTasks();
			expect(reads).toHaveLength(1);
			const original = reads[0];
			if (!original) throw new Error("original history read did not start");
			respondStoreRequest(socket, original, {
				revision: "r1",
				sequence: 0,
				messages: [],
				hasOlder: false,
				totalMessages: 0,
			});
			await flushStoreTasks();
			expect(reads).toHaveLength(2);
			const replacement = reads[1];
			if (!replacement) throw new Error("replacement history read did not start");
			respondStoreRequest(socket, replacement, {
				revision: "r2",
				sequence: 3,
				messages: [message],
				hasOlder: false,
				totalMessages: 1,
			});
			await flushStoreTasks();
			expect(reads).toHaveLength(2);
			expect(useStore.getState().timelineRevisions.gap).toBe("r2");
			expect(useStore.getState().historyLoaded.gap).toBe(true);
			expect(timelineMessages(useStore.getState().timelines.gap ?? emptyTimeline())).toEqual([
				message,
			]);
		});
	});

	test("keeps the retained transcript on screen while a reset sync re-reads it", async () => {
		await withCompletionConnection(async (socket, fallback) => {
			let historyRequestId: string | undefined;
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (frame.payload?.command === "getMessages" && frame.id) {
					historyRequestId = frame.id;
					return;
				}
				fallback?.(requestSocket, frame);
			};
			const held: ChatMessage = {
				id: "msg:0",
				index: 0,
				timestamp: 0,
				role: "user",
				content: [{ type: "text", text: "already shown" }],
			};
			useStore.setState({
				selectedSessionId: "selected",
				subscribedSessionId: "selected",
				timelines: { selected: applyHistory(emptyTimeline(), [held]) },
				timelineRevisions: { selected: "r1" },
				historyLoaded: { selected: true },
				sessionLoadStates: { selected: "ready" },
			});
			socket.message({
				kind: "session-sync",
				sessionId: "selected",
				revision: "r2",
				sequence: 0,
				replayFromSequence: 1,
				resetRequired: true,
			});
			await flushStoreTasks();
			if (!historyRequestId) throw new Error("history request did not start");

			// The journal moved on without us; what we hold is behind, not wrong.
			expect(timelineMessages(useStore.getState().timelines.selected ?? emptyTimeline())).toEqual([
				held,
			]);
			expect(useStore.getState().historyLoaded.selected).toBe(true);
			// The connection's own recovery may already be attaching; a reload would be wrong.
			expect(["ready", "connecting"]).toContain(
				useStore.getState().sessionLoadStates.selected ?? "missing",
			);

			const caughtUp: ChatMessage = { ...held, id: "msg:1", index: 1, timestamp: 1 };
			respondStoreRequest(socket, historyRequestId, {
				revision: "r2",
				sequence: 0,
				messages: [held, caughtUp],
				hasOlder: false,
				totalMessages: 2,
			});
			await flushStoreTasks();
			expect(timelineMessages(useStore.getState().timelines.selected ?? emptyTimeline())).toEqual([
				held,
				caughtUp,
			]);
			expect(useStore.getState().timelineRevisions.selected).toBe("r2");
		});
	});

	test("follows a session it leaves, and keeps it current without a re-read", async () => {
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const sent: Array<{ command?: string; sessionId?: string; passive?: unknown }> = [];
			const { socket } = startStoreGlobalEventConnection();
			const fallback = StoreFakeSocket.onSend;
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (frame.payload) sent.push(frame.payload);
				if (frame.payload?.command === "subscribe" && frame.id) {
					respondStoreRequest(requestSocket, frame.id, { subscribed: true });
					return;
				}
				fallback?.(requestSocket, frame);
			};
			await flushStoreTasks(64);
			const held: ChatMessage = {
				id: "msg:0",
				index: 0,
				timestamp: 0,
				role: "user",
				content: [{ type: "text", text: "go" }],
			};
			useStore.setState({
				selectedSessionId: "selected",
				subscribedSessionId: "selected",
				attachments: { selected: "attached" },
				timelines: { selected: applyHistory(emptyTimeline(), [held]) },
				timelineRevisions: { selected: "r1" },
				historyLoaded: { selected: true },
				sessionLoadStates: { selected: "ready" },
			});

			await useStore.getState().selectSession("other", { skipConnectionRecovery: true });
			await flushStoreTasks();
			expect(sent).toContainEqual({ command: "subscribe", sessionId: "selected", passive: true });
			expect(sent).not.toContainEqual({ command: "unsubscribe", sessionId: "selected" });

			const reply: ChatMessage = {
				id: "msg:1",
				index: 1,
				timestamp: 1,
				role: "assistant",
				content: [{ type: "text", text: "done" }],
			};
			// What the server sends when the follow is acquired.
			socket.message({
				kind: "session-sync",
				sessionId: "selected",
				revision: "r1",
				sequence: 0,
				replayFromSequence: 1,
				resetRequired: false,
			});
			socket.message({
				kind: "session-event",
				sessionId: "selected",
				revision: "r1",
				sequence: 1,
				event: { type: "message.end", message: reply },
			});
			await flushStoreTasks();
			expect(timelineMessages(useStore.getState().timelines.selected ?? emptyTimeline())).toEqual([
				held,
				reply,
			]);

			sent.length = 0;
			await useStore.getState().selectSession("selected", { skipConnectionRecovery: true });
			await flushStoreTasks();
			expect(sent.some((payload) => payload.command === "getMessages")).toBe(false);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});

	test("preserves queued messages when the authoritative queue is nonzero", async () => {
		await withCompletionConnection(async (socket, fallback) => {
			const queued = queuedMessage("still-waiting");
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (frame.payload?.command === "getState" && frame.id) {
					respondStoreRequest(requestSocket, frame.id, { queuedMessageCount: 1 });
					return;
				}
				fallback?.(requestSocket, frame);
			};
			selectQueuedSession([queued]);
			socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "selected", streaming: false },
			});
			await flushStoreTasks();
			expect(useStore.getState().queued.selected).toEqual([queued]);
		});
	});

	test("preserves queued messages when the state read fails", async () => {
		await withCompletionConnection(async (socket, fallback) => {
			const queued = queuedMessage("state-failed");
			StoreFakeSocket.onSend = (requestSocket, frame) => {
				if (frame.payload?.command === "getState" && frame.id) {
					rejectStoreRequest(requestSocket, frame.id);
					return;
				}
				fallback?.(requestSocket, frame);
			};
			selectQueuedSession([queued]);
			socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "selected", streaming: false },
			});
			await flushStoreTasks();
			expect(useStore.getState().queued.selected).toEqual([queued]);
		});
	});
});

describe("reconnect recovery", () => {
	test("drops a socket that stops answering during recovery", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const originalSetTimeout = globalThis.setTimeout;
		let fireRecoveryLimit: (() => void) | undefined;
		let fireReconnect: (() => void) | undefined;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback: () => void,
			delay?: number,
		) => {
			if (delay === 15_000) {
				fireRecoveryLimit = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			// The first reconnect: one second, spread a quarter either way.
			if (delay !== undefined && delay >= 750 && delay <= 1_250) {
				fireReconnect = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay);
		}) as typeof setTimeout;
		StoreFakeSocket.instances = [];
		StoreFakeSocket.onSend = () => undefined;
		try {
			useStore.getState().connect({
				id: "test-connection",
				name: "Test connection",
				serverUrl: "http://localhost",
				device: { id: "device-1", name: "Test", createdAt: 0 },
				credential: "credential",
				serverFilesAreLocal: false,
				lastConnectedAt: 0,
			});
			const socket = StoreFakeSocket.instances[0];
			if (!socket) throw new Error("fake socket was not created");
			socket.open();
			socket.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			socket.message({
				kind: "authenticated",
				device: { id: "device-1", name: "Test", createdAt: 0 },
			});
			await flushStoreTasks();
			useStore.setState({ selectedSessionId: "s1" });
			const refreshing = useStore.getState().refreshSessions();
			const prompting = useStore.getState().sendPrompt("hello");
			if (!fireRecoveryLimit) throw new Error("the recovery limit was not scheduled");

			fireRecoveryLimit();
			await refreshing;
			await expect(prompting).rejects.toThrow();

			expect(useStore.getState().status).toBe("closed");
			expect(useStore.getState().sessionsError).not.toBeNull();
			expect(useStore.getState().pending.s1).toBe(false);
			expect(useStore.getState().outgoing.s1).toEqual([]);
			if (!fireReconnect) throw new Error("no reconnect was scheduled");
			fireReconnect();
			expect(StoreFakeSocket.instances).toHaveLength(2);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.setTimeout = originalSetTimeout;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});
});

describe("reconnect recovery limits", () => {
	test("replaces a socket that goes quiet during recovery", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const originalSetTimeout = globalThis.setTimeout;
		let fireRecoveryLimit: (() => void) | undefined;
		let fireReconnect: (() => void) | undefined;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback: () => void,
			delay?: number,
		) => {
			if (delay === 15_000) {
				fireRecoveryLimit = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			// The first reconnect: one second, spread a quarter either way.
			if (delay !== undefined && delay >= 750 && delay <= 1_250) {
				fireReconnect = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay);
		}) as typeof setTimeout;
		StoreFakeSocket.instances = [];
		// A server that accepts the socket, authenticates, and then answers nothing.
		StoreFakeSocket.onSend = () => undefined;
		try {
			useStore.getState().connect({
				id: "test-connection",
				name: "Test connection",
				serverUrl: "http://localhost",
				device: { id: "device-1", name: "Test", createdAt: 0 },
				credential: "credential",
				serverFilesAreLocal: false,
				lastConnectedAt: 0,
			});
			const socket = StoreFakeSocket.instances[0];
			if (!socket) throw new Error("fake socket was not created");
			socket.open();
			socket.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			socket.message({
				kind: "authenticated",
				device: { id: "device-1", name: "Test", createdAt: 0 },
			});
			await flushStoreTasks();
			useStore.setState({ selectedSessionId: "s1" });
			// Recovery is stuck on its own request, so both of these wait behind it.
			const refreshing = useStore.getState().refreshSessions();
			const prompting = useStore.getState().sendPrompt("hello");
			if (!fireRecoveryLimit) throw new Error("the recovery limit was not scheduled");

			fireRecoveryLimit();
			await refreshing;
			await expect(prompting).rejects.toThrow();

			expect(useStore.getState().status).toBe("closed");
			expect(useStore.getState().sessionsError).not.toBeNull();
			// The prompt is no longer drawn as in flight, which is the point of dropping
			// a socket that will not answer.
			expect(useStore.getState().pending.s1).toBe(false);
			expect(useStore.getState().outgoing.s1).toEqual([]);
			if (!fireReconnect) throw new Error("no reconnect was scheduled");
			fireReconnect();
			expect(StoreFakeSocket.instances).toHaveLength(2);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.setTimeout = originalSetTimeout;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});

	test("disconnect during hydration retains history without stale readiness or errors", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const originalSetTimeout = globalThis.setTimeout;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const connection = startStoreGlobalEventConnection();
			const baseRespond = StoreFakeSocket.onSend;
			StoreFakeSocket.onSend = (socket, frame) => {
				if (frame.payload?.command === "subscribe" && frame.id) {
					respondStoreRequest(socket, frame.id, { subscribed: true });
					return;
				}
				baseRespond?.(socket, frame);
			};
			await flushStoreTasks(64);
			const retained = useStore.getState().timelines.selected;
			expect(retained).toBeDefined();
			const respond = StoreFakeSocket.onSend;
			let pendingHistory: string | undefined;
			StoreFakeSocket.onSend = (socket, frame) => {
				if (frame.payload?.command === "getMessages") {
					pendingHistory = frame.id;
					return;
				}
				respond?.(socket, frame);
			};
			const hydration = useStore.getState().selectSession("selected", { fresh: true });
			await flushStoreTasks();
			expect(pendingHistory).toBeDefined();
			let reconnect: (() => void) | undefined;
			globalThis.setTimeout = ((callback: () => void) => {
				reconnect = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}) as typeof setTimeout;
			connection.socket.close();
			globalThis.setTimeout = originalSetTimeout;
			await hydration;
			expect(useStore.getState().timelines.selected).toBe(retained);
			expect(useStore.getState().sessionLoadStates.selected).toBeUndefined();
			expect(useStore.getState().errors.selected).toBeUndefined();
			expect(useStore.getState().subscribedSessionId).toBeNull();
			StoreFakeSocket.onSend = respond;
			if (!reconnect) throw new Error("reconnect was not scheduled");
			reconnect();
			const replacement = StoreFakeSocket.instances[1];
			if (!replacement) throw new Error("replacement socket was not created");
			replacement.open();
			replacement.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			replacement.message({
				kind: "authenticated",
				device: { id: "device-1", name: "Test", createdAt: 0 },
			});
			await flushStoreTasks(64);
			expect(useStore.getState().sessionLoadStates.selected).toBe("ready");
			expect(useStore.getState().historyLoaded.selected).toBe(true);
			expect(useStore.getState().errors.selected).toBeUndefined();
		} finally {
			globalThis.setTimeout = originalSetTimeout;
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});

	test("keeps a socket that is slow but still delivering", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const originalSetTimeout = globalThis.setTimeout;
		const originalNow = Date.now;
		let clock = 2_000_000;
		let fireRecoveryLimit: (() => void) | undefined;
		let listRequests = 0;
		Date.now = () => clock;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback: () => void,
			delay?: number,
		) => {
			if (delay === 15_000) {
				fireRecoveryLimit = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay);
		}) as typeof setTimeout;
		StoreFakeSocket.instances = [];
		// The request recovery waits on is never answered. A later one is.
		StoreFakeSocket.onSend = (socket, frame) => {
			const id = frame.id;
			if (frame.payload?.command !== "listSessions" || !id) return;
			listRequests += 1;
			if (listRequests === 1) return;
			respondStoreRequest(socket, id, {
				sessions: [],
				skippedProjects: 0,
				streamingSessionIds: [],
				archivedSessionIds: [],
			});
		};
		try {
			useStore.getState().connect({
				id: "test-connection",
				name: "Test connection",
				serverUrl: "http://localhost",
				device: { id: "device-1", name: "Test", createdAt: 0 },
				credential: "credential",
				serverFilesAreLocal: false,
				lastConnectedAt: 0,
			});
			const socket = StoreFakeSocket.instances[0];
			if (!socket) throw new Error("fake socket was not created");
			socket.open();
			socket.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			socket.message({
				kind: "authenticated",
				device: { id: "device-1", name: "Test", createdAt: 0 },
			});
			await flushStoreTasks();

			// Five seconds later the socket is still delivering other traffic.
			clock += 5_000;
			socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "elsewhere", streaming: true },
			});
			await flushStoreTasks();
			if (!fireRecoveryLimit) throw new Error("the recovery limit was not scheduled");

			clock += 10_000;
			fireRecoveryLimit();
			await useStore.getState().refreshSessions();
			await useStore.getState().resync();
			await useStore.getState().resync();
			expect(listRequests).toBe(2);

			// The gate opened, so the second request went out and was answered. The
			// socket was slow, not dead, so it was left alone.
			expect(useStore.getState().sessionsLoaded).toBe(true);
			expect(useStore.getState().sessionsError).toBeNull();
			expect(useStore.getState().status).toBe("open");
			expect(StoreFakeSocket.instances).toHaveLength(1);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.setTimeout = originalSetTimeout;
			globalThis.WebSocket = originalWebSocket;
			Date.now = originalNow;
			useStore.getState().disconnect();
		}
	});
});
test("keeps GitHub attach and detach events newer than a session list snapshot", async () => {
	const originalWebSocket = globalThis.WebSocket;
	globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
	try {
		const { socket, sessionListRequestIds } = startStoreGlobalEventConnection({
			deferSessionList: true,
			selectedSessionId: null,
		});
		await flushStoreTasks();
		const requestId = sessionListRequestIds[0];
		if (!requestId) throw new Error("session list request was not sent");
		const ref = { owner: "acme", repo: "tools", kind: "pull", number: 14 } as const;
		for (const [sessionId, links] of [
			["attach", [ref]],
			["detach", []],
		] as const) {
			socket.message({
				kind: "global-event",
				event: { type: "github.session.changed", sessionId, links },
			});
		}
		await flushStoreTasks();
		respondStoreRequest(socket, requestId, {
			sessions: ["attach", "detach"].map((id) => ({
				id,
				path: `/work/${id}.jsonl`,
				cwd: "/work",
				createdAt: 0,
				modifiedAt: 0,
				messageCount: 0,
				sizeBytes: 0,
				status: "complete",
				githubLinks: id === "detach" ? [ref] : [],
			})),
			skippedProjects: 0,
		});
		await flushStoreTasks();
		expect(useStore.getState().sessions.map((session) => session.githubLinks)).toEqual([[ref], []]);
	} finally {
		StoreFakeSocket.onSend = undefined;
		globalThis.WebSocket = originalWebSocket;
		useStore.getState().disconnect();
	}
});

test("knows which sessions wait for a job or watch, from the list and from what changes after it", async () => {
	const originalWebSocket = globalThis.WebSocket;
	globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
	try {
		const { socket, sessionListRequestIds } = startStoreGlobalEventConnection({
			deferSessionList: true,
			selectedSessionId: null,
		});
		await flushStoreTasks();
		const change = (sessionId: string, watch: object) =>
			socket.message({
				kind: "global-event",
				event: {
					type: "github.session.changed",
					sessionId,
					watches: [{ id: sessionId, label: "tests", createdAt: 1, ...watch }],
				},
			});
		const awaiting = () =>
			Object.entries(useStore.getState().awaiting).flatMap(([id, waits]) => (waits ? id : []));
		change("started", { status: "pending" });
		change("ended", { status: "passed", delivery: "started" });
		respondStoreRequest(socket, sessionListRequestIds[0] ?? "", {
			sessions: [],
			skippedProjects: 0,
			awaitingSessionIds: ["before", "ended"],
		});
		await flushStoreTasks();
		expect(awaiting()).toEqual(["before", "started"]);

		change("before", { status: "passed", delivery: "queued" });
		expect(awaiting()).toEqual(["before", "started"]);
		change("before", { status: "passed", delivery: "started" });
		change("started", { status: "stopped" });
		expect(awaiting()).toEqual([]);
	} finally {
		StoreFakeSocket.onSend = undefined;
		globalThis.WebSocket = originalWebSocket;
		useStore.getState().disconnect();
	}
});

describe("global session archive events", () => {
	test("updates the archive list for every connected view", async () => {
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const connection = startStoreGlobalEventConnection();
			await flushStoreTasks();
			connection.socket.message({
				kind: "global-event",
				event: { type: "session.archive.changed", sessionId: "archived", archived: true },
			});
			await flushStoreTasks();
			expect(useStore.getState().archivedSessionIds).toEqual(["archived"]);

			connection.socket.message({
				kind: "global-event",
				event: { type: "session.archive.changed", sessionId: "archived", archived: false },
			});
			await flushStoreTasks();
			expect(useStore.getState().archivedSessionIds).toEqual([]);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});
	test("keeps a newer archive event after an unarchive command reply", async () => {
		let release!: (result: { sessionId: string; archived: boolean }) => void;
		const reply = new Promise<{ sessionId: string; archived: boolean }>((resolve) => {
			release = resolve;
		});
		const commands: unknown[] = [];
		const client = {
			send: async (command: unknown) => {
				commands.push(command);
				return reply;
			},
		};
		useStore.setState({
			client: client as never,
			archivedSessionIds: [],
		});

		const unarchiving = useStore.getState().setSessionArchived("archived", false);
		expect(commands).toEqual([
			{ command: "setSessionArchived", sessionId: "archived", archived: false },
		]);
		useStore.setState({ archivedSessionIds: ["archived"] });
		release({ sessionId: "archived", archived: false });
		await unarchiving;

		expect(useStore.getState().archivedSessionIds).toEqual(["archived"]);
	});
});

describe("action run state", () => {
	test("keeps the subscription when an action finished while detached", async () => {
		const running: ActionRun = {
			runId: "run-1",
			actionId: "action-1",
			status: "running",
			cwd: "/tmp/project",
			output: "",
			outputBytes: 0,
			truncated: false,
			startedAt: 1,
		};
		const finished: ActionRun = {
			...running,
			status: "completed",
			output: "done\n",
			outputBytes: 5,
			finishedAt: 2,
			exitCode: 0,
		};
		const commands: string[] = [];
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(request.command);
				switch (request.command) {
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "subscribe":
						return { subscribed: true, state: { sessionId: "s1", isStreaming: false } } as T;
					case "listCommands":
						useStore.setState({ actionRuns: { s1: finished } });
						return { commands: [] } as T;
					case "listModels":
						return { models: [], status: "ready" } as T;
					case "unsubscribe":
						return undefined as T;
					default:
						return {} as T;
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: null,
			status: "open",
			connectionRevision: 1,
			historyLoaded: {},
			actionRuns: {},
			activity: {},
		});

		await useStore.getState().selectSession("s1", { fresh: true });
		useStore.setState({ actionRuns: { s1: running } });
		await useStore.getState().selectSession("s1", { fresh: true, attach: "immediate" });

		expect(commands).toContain("subscribe");
		// The agent stays attached for the session being viewed. Tearing it down here
		// made the next message rebuild the whole conversation against a cold cache.
		expect(commands).not.toContain("unsubscribe");
		expect(useStore.getState().subscribedSessionId).toBe("s1");
		expect(useStore.getState().actionRuns.s1).toEqual(finished);
	});
});

describe("plan read actions", () => {
	test("stores fetched plan content under the session selected when the request started", async () => {
		let settle!: (plan: PlanState) => void;
		const response = new Promise<PlanState>((resolve) => {
			settle = resolve;
		});
		const client = {
			send: async <T>(command: unknown): Promise<T> => {
				expect(command).toEqual({ command: "getPlan", sessionId: "first" });
				return response as Promise<T>;
			},
		};
		useStore.setState({ client: client as never, selectedSessionId: "first", plans: {} });

		const loading = useStore.getState().loadPlan();
		useStore.setState({ selectedSessionId: "second" });
		settle({ mode: "plan", content: "# First" });

		await expect(loading).resolves.toMatchObject({ content: "# First" });
		expect(useStore.getState().plans).toEqual({
			first: { mode: "plan", content: "# First" },
		});
	});
	test("recovers saved plan content and pending approval when selecting a detached session", async () => {
		const requests: string[] = [];
		const client = {
			send: async <T>(command: { command: string; sessionId?: string }): Promise<T> => {
				requests.push(command.command);
				switch (command.command) {
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getPlan":
						return {
							mode: "plan",
							awaitingApproval: { approvalId: "approval-recovered", title: "Recovered plan" },
							content: "# Recovered",
						} as T;
					case "listModels":
						return [] as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			connectionRevision: 1,
			selectedSessionId: null,
			historyLoaded: {},
			activity: {},
			actionRuns: {},
			plans: {},
		});

		await useStore.getState().selectSession("detached", { fresh: true });

		expect(requests).toContain("getPlan");
		expect(useStore.getState().plans.detached).toEqual({
			mode: "plan",
			awaitingApproval: { approvalId: "approval-recovered", title: "Recovered plan" },
			content: "# Recovered",
		});
		expect(useStore.getState().planApprovals.detached).toEqual({
			approvalId: "approval-recovered",
			title: "Recovered plan",
			planContent: "# Recovered",
		});
	});
	test("clears a cached approval when the server no longer waits", async () => {
		const client = {
			send: async <T>(): Promise<T> => ({ mode: "plan", content: "# Saved" }) as T,
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "resolved",
			connectionRevision: 1,
			plans: { resolved: { mode: "plan" } },
			planApprovals: {
				resolved: { approvalId: "old", title: "Old plan", planContent: "# Old" },
			},
		});

		await useStore.getState().loadPlan();

		expect(useStore.getState().plans.resolved).toEqual({ mode: "plan", content: "# Saved" });
		expect(useStore.getState().planApprovals).toEqual({});
	});
	test("keeps the newest plan read when requests overlap", async () => {
		let settleFirst!: (plan: PlanState) => void;
		let settleSecond!: (plan: PlanState) => void;
		let requestCount = 0;
		const first = new Promise<PlanState>((resolve) => {
			settleFirst = resolve;
		});
		const second = new Promise<PlanState>((resolve) => {
			settleSecond = resolve;
		});
		const client = {
			send: async <T>(): Promise<T> => {
				requestCount += 1;
				return (requestCount === 1 ? first : second) as Promise<T>;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "racing",
			connectionRevision: 1,
			plans: {},
			planApprovals: {},
		});

		const older = useStore.getState().loadPlan();
		const newer = useStore.getState().loadPlan();
		settleSecond({
			mode: "plan",
			awaitingApproval: { approvalId: "new", title: "New plan" },
			content: "# New",
		});
		await newer;
		settleFirst({ mode: "none", content: "# Old" });
		await older;

		expect(useStore.getState().plans.racing).toEqual({
			mode: "plan",
			awaitingApproval: { approvalId: "new", title: "New plan" },
			content: "# New",
		});
		expect(useStore.getState().planApprovals.racing).toEqual({
			approvalId: "new",
			title: "New plan",
			planContent: "# New",
		});
	});
	test("requests and caches only configured model roles for the captured session", async () => {
		const roles: ModelRole[] = [{ role: "default", model: "openai/gpt-5.6", scope: "project" }];
		const client = {
			send: async <T>(command: unknown): Promise<T> => {
				expect(command).toEqual({ command: "listModelRoles", sessionId: "role-session" });
				return { roles } as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "role-session",
			planModelRoles: {},
		});

		await expect(useStore.getState().loadPlanModelRoles()).resolves.toEqual(roles);
		expect(useStore.getState().planModelRoles).toEqual({ "role-session": roles });
	});

	test("propagates plan read failures without clearing retained values", async () => {
		const retained: PlanState = { mode: "plan_paused", content: "# Retained" };
		const client = {
			send: async (): Promise<never> => {
				throw new Error("transport unavailable");
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "failed-session",
			plans: { "failed-session": retained },
			planModelRoles: {
				"failed-session": [{ role: "default", model: "openai/gpt-5.6", scope: "global" }],
			},
		});

		await expect(useStore.getState().loadPlan()).rejects.toThrow("transport unavailable");
		await expect(useStore.getState().loadPlanModelRoles()).rejects.toThrow("transport unavailable");
		expect(useStore.getState().plans["failed-session"]).toBe(retained);
		expect(useStore.getState().planModelRoles["failed-session"]).toEqual([
			{ role: "default", model: "openai/gpt-5.6", scope: "global" },
		]);
	});
});
describe("plan mode and session prewarm", () => {
	test("changes plan mode without attaching a detached session", async () => {
		const requests: unknown[] = [];
		const client = {
			send: async <T>(request: {
				command: string;
				sessionId?: string;
				mode?: string;
			}): Promise<T> => {
				requests.push(request);
				expect(request.command).toBe("setPlanMode");
				return { mode: request.mode } as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
			plans: {},
		});

		await useStore.getState().setPlanMode("plan");

		expect(requests).toEqual([{ command: "setPlanMode", sessionId: "s1", mode: "plan" }]);
		expect(useStore.getState().sessionLoadStates.s1).toBe("ready");
	});

	test("shares one in-flight session prewarm request", async () => {
		let releaseSubscribe!: () => void;
		const subscribeGate = new Promise<void>((resolve) => {
			releaseSubscribe = resolve;
		});
		let signalSubscribeStarted!: () => void;
		const subscribeStarted = new Promise<void>((resolve) => {
			signalSubscribeStarted = resolve;
		});
		let subscribeCalls = 0;
		const commands: string[] = [];
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(request.command);
				switch (request.command) {
					case "subscribe":
						subscribeCalls += 1;
						signalSubscribeStarted();
						await subscribeGate;
						return {
							subscribed: true,
							state: { sessionId: "s1", isStreaming: false },
						} as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return { commands: [] } as T;
					case "listModels":
						return { models: [], status: "ready" } as T;
					default:
						return {} as T;
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			historyLoaded: {},
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
		});

		const first = useStore.getState().warmSession("s1");
		const second = useStore.getState().warmSession("s1");
		await subscribeStarted;
		expect(first).toBe(second);
		expect(subscribeCalls).toBe(1);

		releaseSubscribe();
		await Promise.all([first, second]);

		expect(useStore.getState().subscribedSessionId).toBe("s1");
		expect(commands.filter((command) => command === "subscribe")).toHaveLength(1);
	});

	test("preserves optional workflow snapshots across resubscribe state snapshots", async () => {
		const workflowRuns = {
			"workflow-1": {
				id: "workflow-1",
				name: "Review batch",
				status: "running",
				recovery: "live",
				childAgentIds: ["agent-1"],
				startedAt: 1_000,
			} satisfies WorkflowRun,
		};
		const current = {
			sessionId: "s1",
			isStreaming: false,
			workflowRuns,
		} as unknown as SessionState;
		const clientFor = (snapshot: SessionState) => ({
			send: async <T>(request: { command: string }): Promise<T> => {
				switch (request.command) {
					case "subscribe":
						return { subscribed: true, state: snapshot } as T;
					case "getMessages":
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return { commands: [] } as T;
					case "listModels":
						return { models: [], status: "ready" } as T;
					default:
						return {} as T;
				}
			},
		});

		useStore.setState({
			client: clientFor({ sessionId: "s1", isStreaming: false } as SessionState) as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			states: { s1: current },
			historyLoaded: {},
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
		});
		await useStore.getState().warmSession("s1");
		expect(useStore.getState().states.s1?.workflowRuns).toBe(workflowRuns);

		useStore.setState({
			client: clientFor({
				sessionId: "s1",
				isStreaming: false,
				workflowRuns: {},
			} as SessionState) as never,
			subscribedSessionId: null,
		});
		await useStore.getState().warmSession("s1");
		expect(useStore.getState().states.s1?.workflowRuns).toEqual({});
	});

	test("does not wait for branch metadata before marking a live attach ready", async () => {
		let releaseBranchPoints!: () => void;
		const branchPointsPending = new Promise<void>((resolve) => {
			releaseBranchPoints = resolve;
		});
		let branchPointRequestStarted!: () => void;
		const branchPointStarted = new Promise<void>((resolve) => {
			branchPointRequestStarted = resolve;
		});
		let branchPointRequests = 0;
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				switch (request.command) {
					case "subscribe":
						return {
							subscribed: true,
							state: { sessionId: "s1", isStreaming: true },
						} as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getBranchPoints":
						branchPointRequests += 1;
						if (branchPointRequests === 2) branchPointRequestStarted();
						await branchPointsPending;
						return [] as T;
					case "listCommands":
						return { commands: [] } as T;
					case "listModels":
						return { models: [], status: "ready" } as T;
					default:
						return {} as T;
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: null,
			status: "open",
			connectionRevision: 1,
			historyLoaded: {},
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
			activity: { s1: true },
		});

		const selecting = useStore.getState().selectSession("s1", {
			fresh: true,
			attach: "immediate",
		});
		try {
			await branchPointStarted;
			expect(useStore.getState().sessionLoadStates.s1).toBe("ready");
			expect(branchPointRequests).toBeGreaterThan(0);
		} finally {
			releaseBranchPoints();
			await selecting.catch(() => undefined);
		}
	});

	test("does not leave a session connecting when speculative attach fails", async () => {
		const commands: string[] = [];
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(request.command);
				if (request.command === "subscribe") throw new Error("subscribe failed");
				return {} as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
		});

		await expect(useStore.getState().warmSession("s1")).rejects.toThrow("subscribe failed");

		expect(useStore.getState().sessionLoadStates.s1).toBe("ready");
		expect(useStore.getState().subscribedSessionId).toBeNull();
		expect(commands).toEqual(["subscribe", "unsubscribe"]);
	});

	test("unsubscribes a speculative attach when selection changes", async () => {
		let releaseSubscribe!: () => void;
		const subscribeGate = new Promise<void>((resolve) => {
			releaseSubscribe = resolve;
		});
		const commands: Array<{ command: string; sessionId?: string }> = [];
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(request);
				if (request.command === "subscribe") {
					await subscribeGate;
					return { subscribed: true } as T;
				}
				if (request.command === "getMessages" || request.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				return {} as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			historyLoaded: {},
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
		});

		const warming = useStore.getState().warmSession("s1");
		await Promise.resolve();
		await useStore.getState().selectSession("s2");
		releaseSubscribe();
		await warming;

		expect(useStore.getState().subscribedSessionId).toBeNull();
		expect(commands).toContainEqual({ command: "unsubscribe", sessionId: "s1" });
	});

	test("reuses history loaded by prewarm before sending", async () => {
		const commands: string[] = [];
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(request.command);
				if (request.command === "subscribe") return { subscribed: true } as T;
				if (request.command === "getMessages" || request.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				return {} as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			historyLoaded: {},
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: null,
		});

		await useStore.getState().warmSession("s1");
		await useStore.getState().sendPrompt("hello");

		expect(commands.filter((command) => command === "subscribe")).toHaveLength(1);
		expect(commands.filter((command) => command === "getMessages")).toHaveLength(1);
		expect(commands).toContain("prompt");
	});
});

describe("provider authentication", () => {
	const provider = (id: string): ProviderAuthProvider => ({
		id,
		name: id,
		available: true,
		configured: false,
		accounts: [],
		disabledAccounts: [],
	});

	test("keeps the newest concurrent provider list", async () => {
		let resolveFirst!: (result: { providers: ProviderAuthProvider[] }) => void;
		let resolveSecond!: (result: { providers: ProviderAuthProvider[] }) => void;
		const first = new Promise<{ providers: ProviderAuthProvider[] }>((resolve) => {
			resolveFirst = resolve;
		});
		const second = new Promise<{ providers: ProviderAuthProvider[] }>((resolve) => {
			resolveSecond = resolve;
		});
		const responses = [first, second];
		let calls = 0;
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				expect(request).toEqual({ command: "listProviderAuth" });
				return responses[calls++] as unknown as T;
			},
		};
		useStore.setState({
			client: client as never,
			connectionRevision: 1,
			providerAuth: [],
			providerAuthLoading: false,
			providerAuthError: null,
		});

		const firstLoad = useStore.getState().loadProviderAuth();
		await Promise.resolve();
		const secondLoad = useStore.getState().loadProviderAuth();
		resolveSecond({ providers: [provider("new")] });
		await secondLoad;
		resolveFirst({ providers: [provider("old")] });
		await firstLoad;

		expect(useStore.getState().providerAuth).toEqual([provider("new")]);
		expect(useStore.getState().providerAuthLoading).toBe(false);
	});

	test("starts and submits one direct login flow", async () => {
		const flowId = "00000000-0000-4000-8000-000000000001";
		const requests: Array<Record<string, unknown>> = [];
		const client = {
			send: async <T>(request: Record<string, unknown>): Promise<T> => {
				requests.push(request);
				if (request.command === "startProviderAuth") {
					return {
						flowId,
						provider: "anthropic",
						name: "Anthropic",
						complete: false,
						url: "https://example.test/sign-in",
						prompt: { message: "Paste the callback URL" },
					} as T;
				}
				if (request.command === "submitProviderAuth") {
					return {
						provider: "anthropic",
						complete: true,
						type: "oauth",
						account: { email: "you@example.com" },
					} as T;
				}
				if (request.command === "listProviderAuth") {
					return { providers: [provider("anthropic")] } as T;
				}
				throw new Error(`unexpected command: ${String(request.command)}`);
			},
		};
		useStore.setState({
			client: client as never,
			connectionRevision: 1,
			providerAuth: [],
			providerAuthError: null,
			providerAuthLogin: null,
		});

		await expect(useStore.getState().startProviderLogin("anthropic")).resolves.toMatchObject({
			flowId,
			url: "https://example.test/sign-in",
		});
		useStore.getState().setProviderAuthLoginInput("https://callback.test/");
		await expect(
			useStore.getState().submitProviderLogin(flowId, "https://callback.test/"),
		).resolves.toMatchObject({ complete: true, account: { email: "you@example.com" } });

		expect(requests).toEqual([
			{ command: "startProviderAuth", provider: "anthropic" },
			{ command: "submitProviderAuth", flowId, input: "https://callback.test/" },
			{ command: "listProviderAuth" },
		]);
		expect(useStore.getState().providerAuth).toEqual([provider("anthropic")]);
		expect(useStore.getState().providerAuthLogin).toBeNull();
	});

	/*
	 * Choosing a browser sign-in answers with the URL to visit and no question.
	 * The store used to keep only the prompt, so that URL never reached the panel
	 * and the dialog sat there empty with nothing to click.
	 */
	test("shows the authentication step a submit answers with", async () => {
		const flowId = "00000000-0000-4000-8000-000000000009";
		const client = {
			send: async <T>(request: Record<string, unknown>): Promise<T> => {
				if (request.command === "startProviderAuth") {
					return {
						flowId,
						provider: "anthropic",
						name: "Anthropic",
						complete: false,
						prompt: { message: "How do you want to sign in? Options: Browser (browser)" },
					} as T;
				}
				if (request.command === "submitProviderAuth") {
					return {
						provider: "anthropic",
						complete: false,
						url: "https://example.test/authorize",
						instructions: "Open the page, then paste the redirect URL.",
					} as T;
				}
				throw new Error(`unexpected command: ${String(request.command)}`);
			},
		};
		useStore.setState({
			client: client as never,
			connectionRevision: 1,
			providerAuth: [],
			providerAuthError: null,
			providerAuthLogin: null,
		});

		await useStore.getState().startProviderLogin("anthropic");
		await useStore.getState().submitProviderLogin(flowId, "browser");

		const login = useStore.getState().providerAuthLogin;
		expect(login?.url).toBe("https://example.test/authorize");
		expect(login?.instructions).toBe("Open the page, then paste the redirect URL.");
		// The question that was just answered must not stay on screen.
		expect(login?.prompt).toBeUndefined();
	});

	test("keeps login details while provider data refreshes", async () => {
		const flowId = "00000000-0000-4000-8000-000000000002";
		const client = {
			send: async <T>(request: { command: string; provider?: string }): Promise<T> => {
				if (request.command === "startProviderAuth") {
					return {
						flowId,
						provider: "anthropic",
						name: "Anthropic",
						complete: false,
						url: "https://example.test/sign-in",
						instructions: "Sign in, then paste the callback.",
						prompt: { message: "Paste the callback URL", placeholder: "https://..." },
					} as T;
				}
				if (request.command === "listProviderAuth") {
					return { providers: [provider("anthropic")] } as T;
				}
				throw new Error(`unexpected command: ${request.command}`);
			},
		};
		useStore.setState({
			client: client as never,
			connectionRevision: 1,
			providerAuth: [],
			providerAuthError: null,
			providerAuthLogin: null,
		});

		await useStore.getState().startProviderLogin("anthropic");
		useStore.getState().setProviderAuthLoginInput("https://callback.test/");
		await useStore.getState().loadProviderAuth();

		expect(useStore.getState().providerAuth).toEqual([provider("anthropic")]);
		expect(useStore.getState().providerAuthLogin).toEqual({
			provider: "anthropic",
			flowId,
			url: "https://example.test/sign-in",
			instructions: "Sign in, then paste the callback.",
			prompt: { message: "Paste the callback URL", placeholder: "https://..." },
			input: "https://callback.test/",
			busy: false,
		});
	});
});

describe("session stats reads", () => {
	test("rejects failed reads and preserves retained stats", async () => {
		const retained: SessionStats = {
			sessionId: "stats-session",
			userMessages: 1,
			assistantMessages: 1,
			toolCalls: 0,
			toolResults: 0,
			totalMessages: 2,
			tokens: {
				cacheRead: 0,
				cacheWrite: 0,
				input: 2,
				output: 3,
				reasoning: 0,
				total: 5,
			},
			cost: 0,
			premiumRequests: 0,
			contextUsage: { tokens: 2, contextWindow: 100, percent: 2 },
		};
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				if (command.command === "subscribe") return { subscribed: true } as T;
				if (command.command === "getMessages" || command.command === "getCompactedMessages") {
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				}
				if (command.command === "getStats") throw new Error("stats unavailable");
				return {} as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "stats-session",
			stats: { "stats-session": retained },
			errors: {},
		});

		await expect(useStore.getState().loadStats()).rejects.toThrow("stats unavailable");
		expect(useStore.getState().stats["stats-session"]).toBe(retained);
		expect(useStore.getState().errors["stats-session"]).toMatchObject({
			message: "stats unavailable",
		});
	});
});

describe("session creation", () => {
	test("uses the server-owned subscription without duplicating subscribe", async () => {
		const commands: string[] = [];
		const client = {
			send: async <T>(command: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(command.command);
				switch (command.command) {
					case "newSession":
						return { sessionId: "created", path: "/sessions/p/created.jsonl" } as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listSessions":
						return { sessions: [], skippedProjects: 0, streamingSessionIds: [] } as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: null,
			states: {},
			plans: {},
			status: "open",
		});

		const created = await useStore.getState().createSession("/work/a");

		expect(useStore.getState().selectedSessionId).toBe("created");
		expect(created).toBe("created");
		expect(useStore.getState().historyLoaded.created).toBe(true);
		expect(useStore.getState().subscribedSessionId).toBe("created");
		expect(commands.filter((command) => command === "subscribe")).toEqual([]);
		expect(commands.indexOf("getMessages")).toBeGreaterThan(commands.indexOf("newSession"));
	});

	test("sends the PC it runs on, and no server folder, when a target is given", async () => {
		const created: unknown[] = [];
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				switch (command.command) {
					case "newSession":
						created.push(command);
						return { sessionId: "on-pc", path: "/sessions/p/on-pc.jsonl" } as T;
					case "getMessages":
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listSessions":
						return { sessions: [], skippedProjects: 0, streamingSessionIds: [] } as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: null,
			states: {},
			plans: {},
			status: "open",
		});
		const target = {
			kind: "pc" as const,
			deviceId: "pc-1",
			deviceName: "My-PC",
			cwd: "C:\\Users\\you\\code",
		};

		await useStore.getState().createSession(target.cwd, "code", target);

		expect(created).toEqual([{ command: "newSession", target, experience: "code" }]);
	});

	test("continues a conversation on another PC by forking it there", async () => {
		const created: unknown[] = [];
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				switch (command.command) {
					case "newSession":
						created.push(command);
						return { sessionId: "on-work-pc", path: "/sessions/w/on-work-pc.jsonl" } as T;
					case "getMessages":
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listSessions":
						return { sessions: [], skippedProjects: 0, streamingSessionIds: [] } as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "on-desktop",
			sessions: [{ id: "on-desktop", path: "/sessions/d/on-desktop.jsonl" }] as never,
			states: {},
			plans: {},
			status: "open",
		});

		await useStore.getState().continueOnPc("on-desktop", {
			deviceId: "work",
			name: "Work PC",
			account: "CORP\\you",
			allowed: true,
			home: "C:\\Users\\you",
			roots: [],
		});

		expect(created).toEqual([
			{
				command: "newSession",
				target: { kind: "pc", deviceId: "work", deviceName: "Work PC", cwd: "C:\\Users\\you" },
				parentSessionPath: "/sessions/d/on-desktop.jsonl",
			},
		]);
		expect(useStore.getState().selectedSessionId).toBe("on-work-pc");
	});
});

describe("plan approval handoff", () => {
	test("keeps the planning session until the started event selects execution", async () => {
		let settleResolution!: (resolution: { plan: PlanState }) => void;
		const resolution = new Promise<{ plan: PlanState }>((resolve) => {
			settleResolution = resolve;
		});
		const client = {
			send: async <T>(command: { command: string; sessionId?: string }): Promise<T> => {
				switch (command.command) {
					case "subscribe":
						return {
							subscribed: true,
							state: { sessionId: command.sessionId },
						} as T;
					case "listModels":
						return [] as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "resolvePlanApproval":
						expect(command.sessionId).toBe("planning");
						return resolution as Promise<T>;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "planning",
			sessions: [],
			plans: { planning: { mode: "plan" } },
			planApprovals: {
				planning: {
					approvalId: "approval-1",
					title: "Plan",
					planContent: "# Reviewed plan",
				},
			},
		});

		const resolving = useStore.getState().resolvePlanApproval("approval-1", {
			decision: "approve",
			preserveContext: false,
		});

		expect(useStore.getState()).toMatchObject({
			selectedSessionId: "planning",
			planExecutionTransition: {
				planningSessionId: "planning",
				approvalId: "approval-1",
				planTitle: "Plan",
			},
		});

		settleResolution({ plan: { mode: "none" } });
		await resolving;

		const state = useStore.getState();
		expect(state.selectedSessionId).toBe("planning");
		expect(state.plans.planning).toEqual({ mode: "none" });
		expect(state.plans.execution).toBeUndefined();
		expect(state.planApprovals.planning).toBeUndefined();
		expect(state.planExecutionTransition).toBeNull();
	});
	test("subscribes an execution session before its first activity event", async () => {
		const requests: Array<{ command: string; sessionId?: string }> = [];
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				requests.push(request);
				switch (request.command) {
					case "subscribe":
						return {
							subscribed: true,
							state: {
								sessionId: request.sessionId,
								isStreaming: false,
								plan: { mode: "none", content: "# Approved" },
							},
						} as T;
					case "unsubscribe":
						return undefined as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return { commands: [] } as T;
					case "listModels":
						return [] as T;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: "planning",
			connectionRevision: 1,
			activity: {},
			historyLoaded: {},
			states: {},
			plans: {},
			subscribedSessionId: null,
		});

		await useStore.getState().selectSession("execution", { fresh: true, attach: "immediate" });

		expect(requests.filter((request) => request.command === "subscribe")).toEqual([
			{ command: "subscribe", sessionId: "execution" },
		]);
		expect(useStore.getState().states.execution?.plan).toEqual({
			mode: "none",
			content: "# Approved",
		});
	});

	test("restores the planning approval when the fresh-session command rejects", async () => {
		let rejectResolution!: (error: Error) => void;
		const resolution = new Promise<never>((_resolve, reject) => {
			rejectResolution = reject;
		});
		const approval = {
			approvalId: "approval-1",
			title: "Plan",
			planContent: "# Reviewed plan",
		};
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				switch (command.command) {
					case "subscribe":
						return { subscribed: true } as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listModels":
						return [] as T;
					case "resolvePlanApproval":
						return resolution as Promise<T>;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "planning",
			planApprovals: { planning: approval },
			planExecutionTransition: null,
		});

		const resolving = useStore.getState().resolvePlanApproval("approval-1", {
			decision: "approve",
			preserveContext: false,
		});

		expect(useStore.getState().planExecutionTransition).toMatchObject({
			planningSessionId: "planning",
			approvalId: "approval-1",
		});

		rejectResolution(new Error("execution startup failed"));
		await expect(resolving).rejects.toThrow("execution startup failed");
		expect(useStore.getState()).toMatchObject({
			selectedSessionId: "planning",
			planApprovals: { planning: approval },
			planExecutionTransition: null,
		});
	});

	test.each([
		{ decision: "refine", feedback: "Clarify validation." },
		{ decision: "reject" },
		{ decision: "approve", preserveContext: true },
		{ decision: "approve" },
	] satisfies PlanDecision[])("does not transition for %#", async (decision) => {
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				switch (command.command) {
					case "subscribe":
						return { subscribed: true } as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listModels":
						return [] as T;
					case "resolvePlanApproval":
						expect(useStore.getState().planExecutionTransition).toBeNull();
						return { plan: { mode: "plan" } } as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "planning",
			planApprovals: {
				planning: {
					approvalId: "approval-1",
					title: "Plan",
					planContent: "# Reviewed plan",
				},
			},
			planExecutionTransition: null,
		});

		await useStore.getState().resolvePlanApproval("approval-1", decision);

		expect(useStore.getState().planExecutionTransition).toBeNull();
	});

	test("discarding a draft sends only the decision, without starting the agent", async () => {
		const commands: string[] = [];
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				commands.push(command.command);
				return { plan: { mode: "plan" } } as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "planning",
			subscribedSessionId: null,
			planApprovals: {
				planning: { approvalId: "approval-1", title: "Plan", planContent: "# Draft" },
			},
		});
		await useStore.getState().resolvePlanApproval("approval-1", { decision: "reject" });
		expect(commands).toEqual(["resolvePlanApproval"]);
		expect(useStore.getState().planApprovals.planning).toBeUndefined();
	});

	test("a late Start response cannot replace a newer draft", async () => {
		let finish!: (value: { plan: PlanState }) => void;
		const result = new Promise<{ plan: PlanState }>((resolve) => {
			finish = resolve;
		});
		const client = {
			send: async (command: { command: string }) => {
				if (command.command === "resolvePlanApproval") return result;
				if (command.command === "getMessages" || command.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 };
				if (command.command === "listModels") return [];
				return {};
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "planning",
			attachments: { planning: "attached" },
			planApprovals: { planning: { approvalId: "old", title: "Old", planContent: "Old content" } },
		});
		const starting = useStore.getState().resolvePlanApproval("old", { decision: "approve" });
		const plan: PlanState = {
			mode: "plan",
			awaitingApproval: { approvalId: "new", title: "New" },
			content: "New content",
		};
		useStore.setState({
			plans: { planning: plan },
			planApprovals: { planning: { approvalId: "new", title: "New", planContent: "New content" } },
		});
		finish({ plan: { mode: "none", content: "Old content" } });
		await starting;
		expect(useStore.getState().plans.planning).toEqual(plan);
		expect(useStore.getState().planApprovals.planning?.approvalId).toBe("new");
	});
});
describe("model catalog coordination", () => {
	const model: ModelInfo = {
		provider: "openai",
		id: "gpt-5.6",
		name: "GPT-5.6",
		thinkingLevels: ["high"],
	};

	test("publishes the live model before a deferred catalog resolves and coalesces loads", async () => {
		let settleCatalog!: (models: ModelInfo[]) => void;
		const catalog = new Promise<ModelInfo[]>((resolve) => {
			settleCatalog = resolve;
		});
		let catalogRequests = 0;
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				switch (request.command) {
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "subscribe":
						return {
							subscribed: true,
							state: {
								sessionId: "live",
								model: { provider: model.provider, id: model.id },
								isStreaming: true,
							},
						} as T;
					case "listCommands":
						return [] as T;
					case "listModels":
						catalogRequests += 1;
						return catalog as Promise<T>;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: null,
			activity: { live: true },
			historyLoaded: {},
			timelines: {},
			sessionLoadStates: {},
			subscribedSessionId: null,
			states: {},
			models: {},
			modelLoadStates: {},
		});

		await useStore.getState().selectSession("live", { attach: "immediate" });

		expect(useStore.getState().states.live?.model).toEqual({
			provider: model.provider,
			id: model.id,
		});
		expect(useStore.getState().modelLoadStates.live).toBe("loading");
		expect(catalogRequests).toBe(1);

		const first = useStore.getState().loadModels();
		const second = useStore.getState().loadModels();
		expect(catalogRequests).toBe(1);

		settleCatalog([model]);
		await catalog;
		await Promise.all([first, second]);

		expect(useStore.getState().models.live).toEqual([model]);
		expect(useStore.getState().modelLoadStates.live).toBe("ready");
		expect(catalogRequests).toBe(1);
	});

	test("opens a cached catalog without another list request", async () => {
		let catalogRequests = 0;
		const cached = [model];
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				switch (request.command) {
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return [] as T;
					case "listModels":
						catalogRequests += 1;
						return [] as T;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: "cached",
			activity: { cached: false },
			historyLoaded: { cached: true },
			subscribedSessionId: "cached",
			models: { cached },
			modelLoadStates: { cached: "ready" },
		});

		await useStore.getState().loadModels();

		expect(catalogRequests).toBe(0);
		expect(useStore.getState().models.cached).toEqual(cached);
	});

	test("loads an idle session catalog without attaching the session", async () => {
		const commands: string[] = [];
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				commands.push(request.command);
				if (request.command === "listModels") {
					return { models: [model], status: "ready" } as T;
				}
				throw new Error(`unexpected command ${request.command}`);
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: "idle",
			activity: { idle: false },
			historyLoaded: { idle: true },
			subscribedSessionId: null,
			models: {},
			modelLoadStates: {},
		});

		await useStore.getState().loadModels();

		expect(commands).toEqual(["listModels"]);
		expect(useStore.getState().models.idle).toEqual([model]);
		expect(useStore.getState().modelLoadStates.idle).toBe("ready");
	});

	test("keeps the old model visible while an authoritative switch resolves", async () => {
		let settleSwitch!: () => void;
		const switching = new Promise<void>((resolve) => {
			settleSwitch = resolve;
		});
		const oldModel = { provider: "openai", id: "gpt-5.5" };
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				switch (request.command) {
					case "subscribe":
						return {
							subscribed: true,
							state: { sessionId: "switch", model: oldModel, isStreaming: false },
						} as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return [] as T;
					case "listModels":
						return [] as T;
					case "setModel":
						return switching as Promise<T>;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: "switch",
			activity: { switch: false },
			historyLoaded: { switch: true },
			subscribedSessionId: "switch",
			states: {
				switch: {
					sessionId: "switch",
					model: oldModel,
					isStreaming: false,
				} as never,
			},
			models: {},
			modelLoadStates: {},
			modelSwitching: {},
		});

		const request = useStore.getState().setModel("openai", "gpt-5.6");
		expect(useStore.getState().modelSwitching.switch).toBe(true);
		expect(useStore.getState().states.switch?.model).toEqual(oldModel);

		settleSwitch();
		await request;

		expect(useStore.getState().modelSwitching.switch).toBe(false);
		expect(useStore.getState().states.switch?.model).toEqual(oldModel);
	});

	test("clears switching and preserves the old model when a switch is rejected", async () => {
		let rejectSwitch!: (error: Error) => void;
		const switching = new Promise<never>((_resolve, reject) => {
			rejectSwitch = reject;
		});
		const oldModel = { provider: "openai", id: "gpt-5.5" };
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				switch (request.command) {
					case "subscribe":
						return {
							subscribed: true,
							state: { sessionId: "switch", model: oldModel, isStreaming: false },
						} as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return [] as T;
					case "listModels":
						return [] as T;
					case "setModel":
						return switching as Promise<T>;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: "switch",
			activity: { switch: false },
			historyLoaded: { switch: true },
			subscribedSessionId: "switch",
			states: {
				switch: {
					sessionId: "switch",
					model: oldModel,
					isStreaming: false,
				} as never,
			},
			models: {},
			modelLoadStates: {},
			modelSwitching: {},
		});

		const request = useStore.getState().setModel("openai", "missing");
		expect(useStore.getState().modelSwitching.switch).toBe(true);

		rejectSwitch(new Error("model unavailable"));
		await request;

		expect(useStore.getState().modelSwitching.switch).toBe(false);
		expect(useStore.getState().states.switch?.model).toEqual(oldModel);
		expect(useStore.getState().errors.switch?.message).toBe("model unavailable");
	});
	test("forwards session effort to the server command", async () => {
		const commands: unknown[] = [];
		const oldModel = { provider: "anthropic", id: "claude-sonnet-5" };
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				commands.push(request);
				switch (request.command) {
					case "subscribe":
						return {
							subscribed: true,
							state: { sessionId: "scope", model: oldModel, isStreaming: false },
						} as T;
					case "unsubscribe":
						return undefined as T;
					case "getMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listCommands":
						return [] as T;
					case "listModels":
						return [] as T;
					case "setModel":
						return undefined as T;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: "scope",
			activity: { scope: false },
			historyLoaded: { scope: true },
			subscribedSessionId: "scope",
			states: { scope: { sessionId: "scope", model: oldModel, isStreaming: false } as never },
			models: {},
			modelLoadStates: {},
			modelSwitching: {},
		});

		await useStore.getState().setModel("openai", "gpt-5.6", { thinkingLevel: "high" });

		expect(commands).toContainEqual({
			command: "setModel",
			sessionId: "scope",
			provider: "openai",
			modelId: "gpt-5.6",
			thinkingLevel: "high",
		});
	});
	test("retains directory default model and effort from a successful catalog", async () => {
		const model: ModelInfo = {
			provider: "openai",
			id: "gpt-5.6",
			thinkingLevels: ["high"],
		};
		const client = {
			send: async <T>(request: { command: string; cwd?: string }): Promise<T> => {
				expect(request).toEqual({ command: "listModelsForDirectory", cwd: "/work/default" });
				return {
					models: [model],
					status: "ready",
					defaultModel: { provider: model.provider, id: model.id },
					defaultThinkingLevel: "high",
				} as T;
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			newSessionModels: [{ provider: "old", id: "stale", thinkingLevels: [] }],
			newSessionDefaultModel: { provider: "old", id: "stale" },
			newSessionDefaultThinkingLevel: "low",
			newSessionModelLoadState: "ready",
		});

		await useStore.getState().loadModelsForDirectory("/work/default");

		expect(useStore.getState().newSessionModels).toEqual([model]);
		expect(useStore.getState().newSessionDefaultModel).toEqual({
			provider: "openai",
			id: "gpt-5.6",
		});
		expect(useStore.getState().newSessionDefaultThinkingLevel).toBe("high");
		expect(useStore.getState().newSessionModelLoadState).toBe("ready");
	});

	test("ignores an older directory catalog response after a newer request starts", async () => {
		let settleFirst!: (result: unknown) => void;
		let settleSecond!: (result: unknown) => void;
		const first = new Promise<unknown>((resolve) => {
			settleFirst = resolve;
		});
		const second = new Promise<unknown>((resolve) => {
			settleSecond = resolve;
		});
		const client = {
			send: async <T>(request: { command: string; cwd?: string }): Promise<T> => {
				expect(request.command).toBe("listModelsForDirectory");
				return (request.cwd === "/work/first" ? first : second) as Promise<T>;
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			newSessionModels: [{ provider: "old", id: "stale", thinkingLevels: [] }],
			newSessionDefaultModel: { provider: "old", id: "stale" },
			newSessionDefaultThinkingLevel: "low",
			newSessionModelLoadState: "ready",
		});

		const firstLoad = useStore.getState().loadModelsForDirectory("/work/first");
		expect(useStore.getState().newSessionDefaultModel).toBeUndefined();
		const secondLoad = useStore.getState().loadModelsForDirectory("/work/second");
		settleFirst({
			models: [{ provider: "old", id: "stale", thinkingLevels: [] }],
			status: "ready",
			defaultModel: { provider: "old", id: "stale" },
			defaultThinkingLevel: "low",
		});
		settleSecond({
			models: [{ provider: "new", id: "fresh", thinkingLevels: ["medium"] }],
			status: "ready",
			defaultModel: { provider: "new", id: "fresh" },
			defaultThinkingLevel: "medium",
		});
		await Promise.all([firstLoad, secondLoad]);

		expect(useStore.getState().newSessionModels).toEqual([
			{ provider: "new", id: "fresh", thinkingLevels: ["medium"] },
		]);
		expect(useStore.getState().newSessionDefaultModel).toEqual({ provider: "new", id: "fresh" });
		expect(useStore.getState().newSessionDefaultThinkingLevel).toBe("medium");
	});
});

describe("global model invalidation", () => {
	test("refreshes the Chat catalog after switching from a Code directory", async () => {
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const { socket } = startStoreGlobalEventConnection({ selectedSessionId: null });
			await flushStoreTasks(32);
			const send = StoreFakeSocket.onSend;
			const requests: StoreSocketFrame["payload"][] = [];
			StoreFakeSocket.onSend = (target, frame) => {
				if (frame.payload?.command !== "listModelsForDirectory" || !frame.id) {
					send?.(target, frame);
					return;
				}
				requests.push(frame.payload);
				const chat = frame.payload.experience === "chat";
				respondStoreRequest(target, frame.id, {
					models: [],
					hidden: [],
					status: requests.length === 3 ? "ready" : "refreshing",
					defaultModel: { provider: "openai", id: chat ? "chat-model" : "code-model" },
					defaultThinkingLevel: chat ? "medium" : "high",
				});
			};
			useStore.setState({ newSessionCwd: "/work/code" });
			await useStore.getState().loadModelsForDirectory("/work/code");
			const chatLoad = useStore.getState().loadModelsForDirectory(undefined, "chat");
			socket.message({ kind: "global-event", event: { type: "models.updated", sessionIds: [] } });
			await chatLoad;
			await flushStoreTasks();
			expect(requests).toEqual([
				{ command: "listModelsForDirectory", cwd: "/work/code" },
				{ command: "listModelsForDirectory", experience: "chat" },
				{ command: "listModelsForDirectory", experience: "chat" },
			]);
			expect(useStore.getState().newSessionDefaultModel?.id).toBe("chat-model");
			expect(useStore.getState().newSessionDefaultThinkingLevel).toBe("medium");
			expect(useStore.getState().newSessionModelLoadState).toBe("ready");
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});

	test("invalidates only the sessions named by models.updated", async () => {
		const staleSelected: ModelInfo = {
			provider: "openai",
			id: "stale-selected",
			thinkingLevels: [],
		};
		const retainedOther: ModelInfo = {
			provider: "anthropic",
			id: "retained-other",
			thinkingLevels: [],
		};
		const refreshedSelected: ModelInfo = {
			provider: "openai",
			id: "refreshed-selected",
			thinkingLevels: ["medium"],
		};
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const connection = startStoreGlobalEventConnection();
			await flushStoreTasks(32);
			expect(connection.modelRequestIds).toHaveLength(1);
			useStore.setState({
				models: { selected: [staleSelected], other: [retainedOther] },
				modelLoadStates: { selected: "ready", other: "ready" },
			});

			connection.socket.message({
				kind: "global-event",
				event: { type: "models.updated", sessionIds: ["selected"] },
			});
			expect(useStore.getState().models).toEqual({
				selected: [staleSelected],
				other: [retainedOther],
			});
			expect(useStore.getState().modelLoadStates.selected).toBe("refreshing");
			expect(useStore.getState().modelLoadStates.other).toBe("ready");
			expect(connection.modelRequestIds).toHaveLength(2);

			connection.socket.message({
				kind: "result",
				id: connection.modelRequestIds[0],
				data: { models: [staleSelected], status: "ready" },
			});
			connection.socket.message({
				kind: "result",
				id: connection.modelRequestIds[1],
				data: { models: [refreshedSelected], status: "ready" },
			});
			await flushStoreTasks();
			expect(useStore.getState().models).toEqual({
				selected: [refreshedSelected],
				other: [retainedOther],
			});
			expect(useStore.getState().modelLoadStates).toEqual({
				selected: "ready",
				other: "ready",
			});
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});
});
describe("new-session bootstrap", () => {
	for (const fails of [false, true]) {
		test(`remembered folder ${fails ? "falls back to home on failure" : "is used"}`, async () => {
			const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
			Object.defineProperty(globalThis, "localStorage", {
				configurable: true,
				value: {
					getItem: (key: string) =>
						key === "mica.last-session-folder.test" ? "/remembered" : null,
				},
			});
			const requests: Array<Record<string, unknown>> = [];
			try {
				useStore.setState({
					activeConnection: { id: "test" } as never,
					newSessionCwd: undefined,
					client: {
						send: async (request: Record<string, unknown>) => {
							requests.push(request);
							if (request.command === "listDirectories") {
								if (fails && request.path) throw new Error("missing directory");
								return { path: request.path ?? "/home", parent: null, entries: [] };
							}
							if (request.command === "listModelsForDirectory")
								return { models: [], status: "ready" };
							return { tabs: [], descriptors: [], values: [] };
						},
					} as never,
				});
				await useStore.getState().bootstrapNewSession();
				expect(requests[0]).toEqual({ command: "listDirectories", path: "/remembered" });
				if (fails) expect(requests[1]).toEqual({ command: "listDirectories" });
				expect(useStore.getState().newSessionCwd).toBe(fails ? "/home" : "/remembered");
			} finally {
				if (original) Object.defineProperty(globalThis, "localStorage", original);
				else Reflect.deleteProperty(globalThis, "localStorage");
			}
		});
	}
	test("loads the default directory data without selecting a session", async () => {
		const model: ModelInfo = {
			provider: "openai",
			id: "gpt-5.6",
			thinkingLevels: ["high"],
		};
		const requests: Array<Record<string, unknown>> = [];
		const snapshot = {
			tabs: [],
			descriptors: [],
			values: [],
			files: {
				global: "/home/.omp/config.yml",
				project: "/work/default/.omp/config.yml",
				globalExists: true,
				projectExists: false,
			},
		};
		const client = {
			send: async <T>(request: Record<string, unknown>): Promise<T> => {
				requests.push(request);
				switch (request.command) {
					case "listDirectories":
						return { path: "/work/default", parent: null, entries: [] } as T;
					case "listModelsForDirectory":
						return {
							models: [model],
							status: "ready",
							defaultModel: { provider: model.provider, id: model.id },
							defaultThinkingLevel: "high",
						} as T;
					case "getSettingsForDirectory":
						return snapshot as T;
					default:
						throw new Error(`unexpected command ${String(request.command)}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			selectedSessionId: null,
			newSessionCwd: undefined,
			newSessionModels: [],
			newSessionModelLoadState: "idle",
			settings: null,
			settingsCwd: null,
		});

		await useStore.getState().bootstrapNewSession();

		expect(requests[0]).toEqual({ command: "listDirectories" });
		expect(requests).toContainEqual({
			command: "listModelsForDirectory",
			cwd: "/work/default",
		});
		expect(requests).toContainEqual({
			command: "getSettingsForDirectory",
			cwd: "/work/default",
		});
		expect(requests.every((request) => !("sessionId" in request))).toBe(true);
		expect(useStore.getState().newSessionCwd).toBe("/work/default");
		expect(useStore.getState().newSessionModels).toEqual([model]);
		expect(useStore.getState().newSessionModelLoadState).toBe("ready");
		expect(useStore.getState().settings).toEqual(snapshot);
		expect(useStore.getState().settingsCwd).toBe("/work/default");
	});
});

describe("a session that moved while it was not being watched", () => {
	/*
	 * Session events only reach subscribers, so a client browsing elsewhere sees nothing
	 * of a turn running in another chat. What it does receive is the global activity
	 * event, which is the only signal that the transcript it still holds has gone stale.
	 */
	async function withConnection(
		run: (connection: ReturnType<typeof startStoreGlobalEventConnection>) => Promise<void>,
	): Promise<void> {
		const originalWebSocket = globalThis.WebSocket;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const connection = startStoreGlobalEventConnection();
			await flushStoreTasks();
			useStore.setState({ activity: { a: false, b: false } });
			await run(connection);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	}

	const reads = (commands: readonly string[]): number =>
		commands.filter((command) => command === "getMessages").length;

	async function select(sessionId: string): Promise<void> {
		await useStore.getState().selectSession(sessionId);
		await flushStoreTasks();
	}

	test("is re-read on return, rather than shown from a frozen copy", async () => {
		await withConnection(async ({ socket, commands }) => {
			await select("a");
			await select("b");
			const before = reads(commands);

			// The turn we walked away from finishes. Nothing session-scoped reaches us,
			// because we are not subscribed to it any more.
			socket.message({
				kind: "global-event",
				event: { type: "session.activity", sessionId: "a", streaming: false },
			});
			await flushStoreTasks();

			await select("a");
			expect(reads(commands)).toBeGreaterThan(before);
		});
	});

	test("a session nothing happened to is not re-read", async () => {
		// The other half of the bargain: a live read walks the whole transcript, so
		// refetching on every switch would make browsing a large chat expensive.
		await withConnection(async ({ commands }) => {
			await select("a");
			await select("b");
			const before = reads(commands);

			await select("a");
			expect(reads(commands)).toBe(before);
		});
	});
});

describe("history-first session selection", () => {
	const message = (index: number, text: string): ChatMessage => ({
		id: `msg:${index}`,
		index,
		timestamp: index,
		role: "user",
		content: [{ type: "text", text }],
	});

	const page = (...messages: ChatMessage[]): MessagePage => ({
		revision: "r1",
		sequence: messages.length,
		messages,
		hasOlder: false,
		totalMessages: messages.length,
	});

	test("loads an idle session from disk without subscribing", async () => {
		const commands: string[] = [];
		const idleModel: ModelInfo = {
			provider: "anthropic",
			id: "claude-sonnet-5",
			name: "Claude Sonnet 5",
			thinkingLevels: ["high"],
		};
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				commands.push(command.command);
				switch (command.command) {
					case "getMessages":
						return {
							...page(message(0, "persisted")),
							persistedModel: { provider: "anthropic", id: "claude-sonnet-5" },
						} as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getBranchPoints":
						return [] as T;
					case "listModels":
						return { models: [idleModel], status: "ready" } as T;
					case "getStats":
						return { sessionId: "idle", userMessages: 1 } as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { idle: false },
			sessions: [],
			selectedSessionId: null,
			timelines: {},
			historyLoaded: {},
			sessionLoadStates: {},
			persistedModels: {},
			models: {},
			modelLoadStates: {},
		});

		await useStore.getState().selectSession("idle");
		expect(commands).toContain("listModels");
		await useStore.getState().loadModels();

		expect(useStore.getState().selectedSessionId).toBe("idle");
		expect(useStore.getState().historyLoaded.idle).toBe(true);
		expect(useStore.getState().sessionLoadStates.idle).toBe("ready");
		const idleTimeline = useStore.getState().timelines.idle;
		expect(idleTimeline).toBeDefined();
		if (!idleTimeline) throw new Error("idle timeline was not loaded");
		expect(timelineMessages(idleTimeline)).toEqual([message(0, "persisted")]);
		expect(useStore.getState().persistedModels.idle).toEqual({
			provider: "anthropic",
			id: "claude-sonnet-5",
		});
		/*
		 * `getStats` is here and `subscribe` is not, which is the point of this test.
		 * The header reads context and tokens from the stats, and the server answers for
		 * an idle session out of its own transcript rather than attaching an agent.
		 */
		expect(commands).toEqual([
			"getPlan",
			"getMessages",
			"getCompactedMessages",
			"getBranchPoints",
			"getStats",
			"listServiceDefinitions",
			"listModels",
		]);
		expect(commands).not.toContain("subscribe");
		expect(useStore.getState().modelLoadStates.idle).toBe("ready");
	});

	test("keeps a valid active transcript when the archive read fails", async () => {
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				switch (command.command) {
					case "getMessages":
						return page(message(0, "active history")) as T;
					case "getCompactedMessages":
						throw new Error("archive unavailable");
					case "getBranchPoints":
					case "listModels":
						return [] as T;
					case "getStats":
						return { sessionId: "active", userMessages: 1 } as T;
					default:
						throw new Error(`unexpected command ${command.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { active: false },
			selectedSessionId: null,
			timelines: {},
			historyLoaded: {},
			sessionLoadStates: {},
			models: {},
			modelLoadStates: {},
			errors: {},
		});

		await useStore.getState().selectSession("active");

		expect(useStore.getState().sessionLoadStates.active).toBe("ready");
		expect(timelineMessages(useStore.getState().timelines.active ?? emptyTimeline())).toEqual([
			message(0, "active history"),
		]);
		expect(useStore.getState().errors.active).toBeUndefined();
	});

	test("hydrates a streaming session before guarded live attachment", async () => {
		const commands: Array<{ command: string; onlyIfRunning?: boolean }> = [];
		const client = {
			send: async <T>(request: { command: string; onlyIfRunning?: boolean }): Promise<T> => {
				commands.push(request);
				switch (request.command) {
					case "getMessages":
						return page(message(0, "history")) as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "getBranchPoints":
						return [] as T;
					case "subscribe":
						return {
							subscribed: true,
							state: { sessionId: "busy", isStreaming: true },
						} as T;
					case "listCommands":
						return [] as T;
					case "listModels":
						return [] as T;
					case "prompt":
						return undefined as T;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { busy: true },
			selectedSessionId: null,
			timelines: {},
			historyLoaded: {},
			sessionLoadStates: {},
		});

		await useStore.getState().selectSession("busy");

		const commandNames = commands.map(({ command }) => command);
		expect(commandNames).toContain("subscribe");
		expect(commandNames).toContain("getMessages");
		expect(commandNames).toContain("getBranchPoints");
		// The page first: a stopped agent takes seconds to attach, and the file does not.
		expect(commandNames.indexOf("getMessages")).toBeLessThan(commandNames.indexOf("subscribe"));
		expect(useStore.getState().sessionLoadStates.busy).toBe("ready");
		await useStore.getState().sendPrompt("continue");
		expect(commands.filter(({ command }) => command === "getMessages")).toHaveLength(1);
	});

	test("keeps retained history when repeated live reads are stale", async () => {
		let historyReads = 0;
		let stale = false;
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				switch (request.command) {
					case "getMessages":
						historyReads += 1;
						if (stale) {
							throw new CommandError({
								code: "stale_cursor",
								message: "history changed while it was being read",
								retryable: true,
							});
						}
						return page(message(0, "kept")) as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "subscribe":
						return { subscribed: true, state: { sessionId: "busy", isStreaming: true } } as T;
					case "getBranchPoints":
					case "listCommands":
					case "listModels":
						return [] as T;
					default:
						return {} as T;
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { busy: true },
			selectedSessionId: null,
			timelines: {},
			historyLoaded: {},
			sessionLoadStates: {},
			errors: {},
		});

		await useStore.getState().selectSession("busy", { attach: "immediate" });
		useStore.setState({
			errors: {
				busy: {
					code: "stale_cursor",
					message: "old stale error",
					retryable: true,
				},
			},
		});
		stale = true;

		await useStore.getState().selectSession("busy", { fresh: true, attach: "immediate" });

		expect(historyReads).toBe(3);
		expect(useStore.getState().errors.busy).toBeUndefined();
		expect(useStore.getState().sessionLoadStates.busy).toBe("ready");
		const timeline = useStore.getState().timelines.busy;
		expect(timeline).toBeDefined();
		if (!timeline) throw new Error("retained timeline was removed");
		expect(timelineMessages(timeline)).toEqual([message(0, "kept")]);
	});
	test("loads compacted pages after active history is complete", async () => {
		const requests: Array<{ command: string; sessionId?: string; before?: number }> = [];
		const older = [
			{ ...message(2, "older question"), id: "compacted:2" },
			{ ...message(3, "older answer"), id: "compacted:3" },
		] as ChatMessage[];
		const held = [
			{ ...message(4, "newer question"), id: "compacted:4" },
			{ ...message(5, "newer answer"), id: "compacted:5" },
		] as ChatMessage[];
		const client = {
			send: async <T>(request: { command: string; before?: number }): Promise<T> => {
				requests.push(request);
				return { messages: older, hasOlder: true, totalMessages: 6 } as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "busy",
			activeHasOlder: { busy: false },
			compactedHistory: {
				busy: { messages: held, hasOlder: true, loaded: true },
			},
			hasOlder: { busy: true },
			loadingOlder: false,
		});

		await useStore.getState().loadOlder();

		expect(requests).toEqual([{ command: "getCompactedMessages", sessionId: "busy", before: 4 }]);
		expect(useStore.getState().compactedHistory.busy?.messages.map((entry) => entry.id)).toEqual([
			"compacted:2",
			"compacted:3",
			"compacted:4",
			"compacted:5",
		]);
	});

	test("a history response keeps a newer idle state", async () => {
		let settleHistory!: (result: MessagePage) => void;
		const history = new Promise<MessagePage>((resolve) => {
			settleHistory = resolve;
		});
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				if (request.command === "getMessages") return history as Promise<T>;
				if (request.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				throw new Error(`unexpected command ${request.command}`);
			},
		};
		const originalTimelines = useStore.getState().timelines;
		useStore.setState({
			client: client as never,
			selectedSessionId: "busy",
			timelines: {
				busy: applyHistory({ ...emptyTimeline(), streaming: true }, [message(5, "current")]),
			},
			timelineRevisions: { busy: "r1" },
			loadingOlder: false,
			activeHasOlder: { busy: true },
		});

		try {
			const load = useStore.getState().loadOlder();
			useStore.setState((state) => {
				const busy = state.timelines.busy;
				if (busy === undefined) throw new Error("the busy timeline went missing");
				return { timelines: { ...state.timelines, busy: { ...busy, streaming: false } } };
			});
			settleHistory(page(message(0, "older")));
			await load;

			const timeline = useStore.getState().timelines.busy;
			expect(timeline?.streaming).toBe(false);
			expect(timeline && timelineMessages(timeline)).toEqual([
				message(0, "older"),
				message(5, "current"),
			]);
		} finally {
			useStore.setState({ timelines: originalTimelines, loadingOlder: false });
		}
	});

	test("keeps a tool card that started while history was being read", async () => {
		/*
		 * A page carries messages and nothing else, so a `tool.*` event exists nowhere
		 * but the event log. Anchoring the replay of events that name no message to the
		 * page's own position would drop every card that started during the read.
		 */
		let settleHistory!: (result: MessagePage) => void;
		const history = new Promise<MessagePage>((resolve) => {
			settleHistory = resolve;
		});
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				if (request.command === "getMessages") return history as Promise<T>;
				if (request.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				throw new Error(`unexpected command ${request.command}`);
			},
		};
		const originalTimelines = useStore.getState().timelines;
		useStore.setState({
			client: client as never,
			selectedSessionId: "working",
			timelines: { working: applyHistory(emptyTimeline(), [message(5, "current")]) },
			timelineRevisions: { working: "r1" },
			sessionEventLog: { working: [] },
			activeHasOlder: { working: true },
			loadingOlder: false,
		});

		try {
			const load = useStore.getState().loadOlder();
			// Arrives after the read was asked for, so the page cannot account for it.
			useStore.setState((state) => ({
				sessionEventLog: {
					...state.sessionEventLog,
					working: [
						{
							revision: "r1",
							sequence: 5,
							snapshot: false,
							ordinal: 1,
							event: {
								type: "tool.start" as const,
								toolCallId: "c1",
								toolName: "bash",
								arguments: { command: "ls" },
							},
						},
					],
				},
			}));
			settleHistory({ ...page(message(0, "older")), sequence: 6 });
			await load;

			expect(useStore.getState().timelines.working?.tools.c1).toMatchObject({
				toolName: "bash",
			});
		} finally {
			useStore.setState({ timelines: originalTimelines, sessionEventLog: {}, loadingOlder: false });
		}
	});

	test("keeps a history failure distinct from an empty session", async () => {
		const commands: string[] = [];
		const client = {
			send: async <T>(command: { command: string }): Promise<T> => {
				commands.push(command.command);
				if (command.command === "getMessages") throw new Error("history unavailable");
				throw new Error(`unexpected command ${command.command}`);
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { broken: false },
			selectedSessionId: null,
			timelines: {},
			historyLoaded: {},
			sessionLoadStates: {},
		});

		await useStore.getState().selectSession("broken");

		expect(useStore.getState().historyLoaded.broken).toBeUndefined();
		expect(useStore.getState().sessionLoadStates.broken).toBe("error");
		expect(useStore.getState().errors.broken?.message).toBe("history unavailable");
		expect(commands).toEqual(["getPlan", "getMessages"]);
	});

	test("A-B-A keeps the replacement subscription after the first A attach settles", async () => {
		const firstAttach = Promise.withResolvers<{ subscribed: boolean }>();
		const commands: Array<{ command: string; sessionId?: string }> = [];
		let attaches = 0;
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				commands.push(request);
				if (request.command === "subscribe") {
					attaches += 1;
					return (attaches === 1 ? firstAttach.promise : { subscribed: true }) as T;
				}
				if (request.command === "getMessages") return page(message(0, "A")) as T;
				if (request.command === "getCompactedMessages") return page() as T;
				return {} as T;
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			connectionRevision: 1,
			selectedSessionId: null,
			subscribedSessionId: null,
			activity: {},
			historyLoaded: {},
			timelines: {},
			sessionLoadStates: {},
			errors: {},
		});
		const first = useStore.getState().selectSession("a", { attach: "immediate" });
		await flushStoreTasks();
		expect(attaches).toBe(1);
		const second = useStore.getState().selectSession("b");
		const replacement = useStore.getState().selectSession("a", { attach: "immediate" });
		firstAttach.resolve({ subscribed: true });
		await Promise.all([first, second, replacement]);
		expect(attaches).toBe(2);
		expect(useStore.getState().subscribedSessionId).toBe("a");
		expect(useStore.getState().sessionLoadStates.a).toBe("ready");
		const subscriptions = commands.filter(
			({ command }) => command === "subscribe" || command === "unsubscribe",
		);
		expect(subscriptions.map(({ command }) => command)).toEqual([
			"subscribe",
			"unsubscribe",
			"subscribe",
		]);
	});

	test("coalesces rapid browsing so stale history cannot replace the selection", async () => {
		const pending = new Map<string, (result: MessagePage) => void>();
		const client = {
			send: async <T>(request: { command: string; sessionId?: string }): Promise<T> => {
				if (request.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				if (request.command !== "getMessages" || !request.sessionId) {
					throw new Error(`unexpected command ${request.command}`);
				}
				const sessionId = request.sessionId;
				return new Promise<MessagePage>((resolve) => pending.set(sessionId, resolve)) as Promise<T>;
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { a: false, b: false, c: false },
			selectedSessionId: null,
			timelines: {},
			historyLoaded: {},
			sessionLoadStates: {},
		});

		const first = useStore.getState().selectSession("a");
		const second = useStore.getState().selectSession("b");
		const third = useStore.getState().selectSession("c");
		pending.get("c")?.(page(message(2, "C")));
		await third;
		pending.get("a")?.(page(message(0, "A")));
		pending.get("b")?.(page(message(1, "B")));
		await Promise.all([first, second]);

		expect(useStore.getState().selectedSessionId).toBe("c");
		const selectedTimeline = useStore.getState().timelines.c;
		expect(selectedTimeline).toBeDefined();
		if (!selectedTimeline) throw new Error("selected timeline was not loaded");
		expect(timelineMessages(selectedTimeline)).toEqual([message(2, "C")]);
		expect(useStore.getState().subscribedSessionId).toBeNull();
	});

	test("an explicit prompt targets its session after selection changes and carries images", async () => {
		const commands: string[] = [];
		let promptRequest: Record<string, unknown> | undefined;
		const client = {
			send: async <T>(request: Record<string, unknown>): Promise<T> => {
				commands.push(String(request.command));
				switch (request.command) {
					case "subscribe":
						return { subscribed: true, state: { sessionId: "idle", isStreaming: false } } as T;
					case "getMessages":
						return page() as T;
					case "getCompactedMessages":
						return { messages: [], hasOlder: false, totalMessages: 0 } as T;
					case "listModels":
						return [] as T;
					case "listCommands":
						return [] as T;
					case "prompt":
						promptRequest = request;
						return {} as T;
					default:
						throw new Error(`unexpected command ${request.command}`);
				}
			},
		};
		useStore.setState({
			client: client as never,
			status: "open",
			activity: { idle: false, other: false },
			selectedSessionId: "other",
			historyLoaded: { idle: true, other: true },
			sessionLoadStates: { idle: "ready", other: "ready" },
			subscribedSessionId: null,
		});

		const image = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
		await useStore.getState().sendPrompt("hello", [image], "idle");

		// No `getMessages`: the transcript for `idle` is loaded and nothing marked it
		// stale, so attaching keeps what is on screen instead of replacing it.
		expect(commands).toEqual(["subscribe", "listCommands", "listModels", "prompt"]);
		expect(promptRequest).toEqual({
			command: "prompt",
			sessionId: "idle",
			text: "hello",
			images: [image],
		});
		expect(useStore.getState().subscribedSessionId).toBe("idle");
	});
});

describe("which attachment changes deserve a banner", () => {
	test("a failure is always reported", () => {
		// A dead child is a real problem wherever it happened.
		expect(attachmentBanner("failed", "child exited", false)?.code).toBe("agent_unavailable");
		expect(attachmentBanner("failed", "child exited", true)?.code).toBe("agent_unavailable");
	});

	test("evicting a background session is silent", () => {
		/*
		 * The supervisor evicts the least-recently-used idle session to free a slot and
		 * never one mid-turn, so this is housekeeping. Reporting it put
		 * `capacity_exhausted` banners on sessions the user had simply moved on from
		 * while reading through a project.
		 */
		expect(attachmentBanner("evicted", "capacity", false)).toBeNull();
	});

	test("evicting the session being looked at is reported", () => {
		// Here the child going away is something the user needs to know about.
		expect(attachmentBanner("evicted", "capacity", true)?.code).toBe("capacity_exhausted");
	});

	test("routine states are never banners", () => {
		for (const state of ["attached", "detached"] as const) {
			expect(attachmentBanner(state, undefined, true)).toBeNull();
			expect(attachmentBanner(state, undefined, false)).toBeNull();
		}
	});

	test("a missing reason still produces a readable message", () => {
		expect(attachmentBanner("failed", undefined, true)?.message).toMatch(/\w/);
		expect(attachmentBanner("evicted", undefined, true)?.message).toMatch(/\w/);
	});
});

describe("connection revisions", () => {
	test("a plan response from an old client cannot populate the new connection", async () => {
		let resolvePlan!: (plan: PlanState) => void;
		const oldClient = {
			send: async <T>(): Promise<T> =>
				new Promise<T>((resolve) => {
					resolvePlan = resolve as (plan: PlanState) => void;
				}),
		};
		useStore.setState({
			client: oldClient as never,
			connectionRevision: 1,
			selectedSessionId: "old",
			plans: {},
		});
		const pending = useStore.getState().loadPlan();
		const newClient = { send: async <T>(): Promise<T> => ({}) as T };
		useStore.setState({
			client: newClient as never,
			connectionRevision: 2,
			selectedSessionId: "new",
			plans: {},
		});
		resolvePlan({ mode: "plan", content: "old" });
		await pending;
		expect(useStore.getState().plans).toEqual({});
	});

	test("a hidden-model response from an old client cannot replace the new connection", async () => {
		let resolveHidden!: (result: { hidden: string[] }) => void;
		const oldClient = {
			send: async <T>(): Promise<T> =>
				new Promise<T>((resolve) => {
					resolveHidden = resolve as (result: { hidden: string[] }) => void;
				}),
		};
		useStore.setState({
			client: oldClient as never,
			connectionRevision: 1,
			hiddenModels: ["new/kept"],
		});
		const pending = useStore.getState().setHiddenModels(["old/hidden"]);
		const newClient = { send: async <T>(): Promise<T> => ({ hidden: ["new/kept"] }) as T };
		useStore.setState({
			client: newClient as never,
			connectionRevision: 2,
			hiddenModels: ["new/kept"],
		});
		resolveHidden({ hidden: ["old/hidden"] });
		await pending;
		expect(useStore.getState().hiddenModels).toEqual(["new/kept"]);
	});
});

/*
 * The settings panel is cleared before its request goes out, so an answer that is
 * dropped on arrival leaves nothing behind. Whether that is fine or a dead end
 * depends on why it was dropped.
 */
describe("a settings read that does not make it back", () => {
	test("a reconnect leaves something to read instead of a spinner", async () => {
		let answer!: (snapshot: unknown) => void;
		const oldClient = {
			send: async <T>(): Promise<T> =>
				new Promise<T>((resolve) => {
					answer = resolve as (snapshot: unknown) => void;
				}),
		};
		useStore.setState({
			client: oldClient as never,
			connectionRevision: 1,
			settings: null,
			settingsCwd: null,
			settingsError: null,
		});

		const pending = useStore.getState().loadSettingsForDirectory("/work/a");
		// The socket goes away underneath the request.
		useStore.setState({
			client: { send: async <T>(): Promise<T> => ({}) as T } as never,
			connectionRevision: 2,
		});
		answer({ tabs: [], descriptors: [], values: {}, files: {} });
		await pending;

		expect(useStore.getState().settings).toBeNull();
		// Nothing else is coming, so the panel has to say so rather than sit there.
		expect(useStore.getState().settingsError).toMatch(/connection dropped/i);
	});

	test("a newer read for another folder leaves the panel to it, quietly", async () => {
		const answers: ((snapshot: unknown) => void)[] = [];
		const client = {
			send: async <T>(): Promise<T> =>
				new Promise<T>((resolve) => {
					answers.push(resolve as (snapshot: unknown) => void);
				}),
		};
		useStore.setState({
			client: client as never,
			connectionRevision: 1,
			settings: null,
			settingsCwd: null,
			settingsError: null,
		});

		const first = useStore.getState().loadSettingsForDirectory("/work/a");
		const second = useStore.getState().loadSettingsForDirectory("/work/b");
		answers[0]?.({
			tabs: [],
			descriptors: [],
			values: [{ key: "test", project: "a", effective: "a", source: "project" }],
			files: {},
		});
		answers[1]?.({
			tabs: [],
			descriptors: [],
			values: [{ key: "test", project: "b", effective: "b", source: "project" }],
			files: {},
		});
		await Promise.all([first, second]);

		// The newer folder's answer wins, and the older one raised no alarm on its way out.
		expect(useStore.getState().settings?.values).toEqual([
			{ key: "test", project: "b", effective: "b", source: "project" },
		]);
		expect(useStore.getState().settingsError).toBeNull();
	});
});

/*
 * The browser's copy of a message it has sent is removed when the conversation
 * echoes it back, or when the run it started ends. A slash command the agent
 * answers by itself does neither: `/mcp` writes no user message and starts no
 * run. The copy stayed, and the composer sat on "Starting the agent..." until the
 * page was reloaded — while the session itself was idle and perfectly well.
 */
describe("a command that never becomes a turn", () => {
	function connectedStore(onPrompt?: () => void) {
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				if (request.command === "prompt") onPrompt?.();
				if (request.command === "subscribe") return { subscribed: true } as T;
				if (request.command === "getMessages" || request.command === "getCompactedMessages")
					return { messages: [], hasOlder: false, totalMessages: 0 } as T;
				return {} as T;
			},
		};
		useStore.setState({
			client: client as never,
			selectedSessionId: "s1",
			status: "open",
			connectionRevision: 1,
			historyLoaded: { s1: true },
			sessionLoadStates: { s1: "ready" },
			subscribedSessionId: "s1",
			timelines: {},
			outgoing: {},
		});
	}

	test("stops waiting for a reply that is not coming", async () => {
		connectedStore();

		await useStore.getState().sendPrompt("/mcp");

		// Nothing will echo this back, so nothing should still be drawn as in flight.
		expect(useStore.getState().outgoing.s1 ?? []).toEqual([]);
	});

	test("keeps waiting when a turn did start", async () => {
		// The event saying the turn began travels ahead of the answer on the same
		// socket, so by the time the send resolves the session is already streaming.
		connectedStore(() => {
			useStore.setState((state) => ({
				timelines: { ...state.timelines, s1: { ...emptyTimeline(), streaming: true } },
			}));
		});

		await useStore.getState().sendPrompt("hello");

		// This one the transcript will echo, and that is what removes it.
		expect(useStore.getState().outgoing.s1).toHaveLength(1);
	});
});

describe("the new-conversation surface across a reconnect", () => {
	test("keeps its model list and settings through the drop, and reads them again once back", async () => {
		const originalWebSocket = globalThis.WebSocket;
		const originalSetTimeout = globalThis.setTimeout;
		let fireReconnect: (() => void) | undefined;
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		(globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
			callback: () => void,
			delay?: number,
		) => {
			if (delay === 15_000) return 0 as unknown as ReturnType<typeof setTimeout>;
			if (delay !== undefined && delay >= 750 && delay <= 1_250) {
				fireReconnect = callback;
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay);
		}) as typeof setTimeout;
		StoreFakeSocket.instances = [];
		const commands: Array<{ command?: string; cwd?: unknown }> = [];
		StoreFakeSocket.onSend = (socket, frame) => {
			const command = frame.payload?.command;
			if (!command || !frame.id) return;
			commands.push({ command, cwd: frame.payload?.cwd });
			if (command === "listSessions") {
				respondStoreRequest(socket, frame.id, {
					sessions: [],
					skippedProjects: 0,
					streamingSessionIds: [],
					archivedSessionIds: [],
				});
			}
		};
		const authenticate = (socket: StoreFakeSocket): void => {
			socket.open();
			socket.message({ kind: "hello", protocolVersion: PROTOCOL_VERSION });
			socket.message({
				kind: "authenticated",
				device: { id: "device-1", name: "Test", createdAt: 0 },
			});
		};
		try {
			useStore.getState().connect({
				id: "test-connection",
				name: "Test connection",
				serverUrl: "http://localhost",
				device: { id: "device-1", name: "Test", createdAt: 0 },
				credential: "credential",
				serverFilesAreLocal: false,
				lastConnectedAt: 0,
			});
			const first = StoreFakeSocket.instances[0];
			if (!first) throw new Error("fake socket was not created");
			authenticate(first);
			await flushStoreTasks();

			const model: ModelInfo = { provider: "p", id: "m", name: "M" } as ModelInfo;
			useStore.setState({
				newSessionCwd: "/work",
				newSessionModels: [model],
				newSessionModelLoadState: "ready",
				settings: {} as never,
				settingsCwd: "/work",
			});

			first.close();
			await flushStoreTasks();
			// The drop clears nothing the page can still show.
			expect(useStore.getState().newSessionModels).toEqual([model]);
			expect(useStore.getState().newSessionModelLoadState).toBe("ready");
			expect(useStore.getState().settings).not.toBeNull();

			// Asking again while the socket is down is declined, not recorded as failure.
			await useStore.getState().loadModelsForDirectory("/work");
			expect(useStore.getState().newSessionModelLoadState).toBe("ready");
			expect(useStore.getState().newSessionModels).toEqual([model]);

			commands.length = 0;
			if (!fireReconnect) throw new Error("no reconnect was scheduled");
			fireReconnect();
			const second = StoreFakeSocket.instances[1];
			if (!second) throw new Error("no second socket was opened");
			authenticate(second);
			await flushStoreTasks(64);

			expect(commands).toContainEqual({ command: "listModelsForDirectory", cwd: "/work" });
			expect(commands).toContainEqual({ command: "getSettingsForDirectory", cwd: "/work" });
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.setTimeout = originalSetTimeout;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
		}
	});
});

describe("browser transcript cache", () => {
	const profile = {
		id: "cache-profile",
		name: "Cache",
		serverUrl: "http://localhost:1234",
		token: "test",
		serverFilesAreLocal: true,
	};
	const held: ChatMessage = { id: "msg:0", index: 0, timestamp: 0, role: "user", content: [] };
	test("shows cached rows before open without advancing a cursor, then replaces them", async () => {
		const original = useStore.getState();
		const read = spyOn(transcriptCache, "readTranscript").mockResolvedValue({
			profileId: profile.id,
			sessionId: "cached",
			savedAt: 1,
			messages: [{ ...held, id: "msg:5", index: 5 }],
			hasOlder: true,
			totalMessages: 6,
		});
		const save = spyOn(transcriptCache, "saveTranscript").mockResolvedValue();
		const cursor = { calls: 0 };
		const requested: Array<{ command: string; before?: number }> = [];
		const client = {
			send: async <T>(request: { command: string; before?: number }): Promise<T> => {
				requested.push(request);
				return (
					request.command === "getMessages"
						? { messages: [], revision: "server", sequence: 0, hasOlder: false, totalMessages: 0 }
						: {}
				) as T;
			},
			advanceSessionCursor: () => {
				cursor.calls++;
			},
		};
		try {
			useStore.setState({
				client: client as never,
				activeConnection: profile as never,
				status: "connecting",
				timelines: {},
				historyLoaded: {},
				timelineRevisions: {},
				sessionEventLog: {},
			});
			await useStore.getState().selectSession("cached");
			expect(useStore.getState().timelines.cached?.order).toEqual(["msg:5"]);
			expect(useStore.getState().sessionLoadStates.cached).toBe("ready");
			expect(useStore.getState().timelineRevisions).toEqual({});
			expect(useStore.getState().sessionEventLog).toEqual({});
			expect(cursor.calls).toBe(0);
			// Older pages are anchored on server indexes, so none is asked for over a copy.
			await useStore.getState().loadOlder();
			expect(requested.filter((request) => request.before !== undefined)).toEqual([]);
			useStore.setState({ status: "open" });
			await useStore.getState().selectSession("cached");
			expect(useStore.getState().timelines.cached?.order).toEqual([]);
			expect(cursor.calls).toBe(1);
		} finally {
			read.mockRestore();
			save.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("a cache read rejection leaves the normal empty connecting view", async () => {
		const original = useStore.getState();
		const read = spyOn(transcriptCache, "readTranscript").mockRejectedValue(
			new Error("unavailable"),
		);
		try {
			useStore.setState({
				activeConnection: profile as never,
				status: "connecting",
				timelines: {},
				historyLoaded: {},
			});
			await useStore.getState().selectSession("missing");
			expect(useStore.getState().historyLoaded.missing).toBeUndefined();
		} finally {
			read.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("a selection cleared while the copy is read stays cleared", async () => {
		const original = useStore.getState();
		let finish!: () => void;
		const read = spyOn(transcriptCache, "readTranscript").mockImplementation(
			() =>
				new Promise((done) => {
					finish = () => done(undefined);
				}),
		);
		try {
			useStore.setState({
				activeConnection: profile as never,
				status: "connecting",
				timelines: {},
				historyLoaded: {},
			});
			const selecting = useStore.getState().selectSession("left");
			useStore.setState({ selectedSessionId: null });
			finish();
			await selecting;
			expect(useStore.getState().selectedSessionId).toBeNull();
		} finally {
			read.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("a selection cleared during connection recovery stays cleared", async () => {
		const original = useStore.getState();
		const read = spyOn(transcriptCache, "readTranscript").mockResolvedValue(undefined);
		const { promise: listGate, resolve: releaseList } = Promise.withResolvers<void>();
		const { promise: listStarted, resolve: signalListStarted } = Promise.withResolvers<void>();
		const client = {
			send: async <T>(request: { command: string }): Promise<T> => {
				if (request.command !== "listSessions") return {} as T;
				signalListStarted();
				await listGate;
				return { sessions: [], skippedProjects: 0, streamingSessionIds: [] } as T;
			},
		};
		try {
			useStore.setState({
				client: client as never,
				activeConnection: profile as never,
				status: "open",
				selectedSessionId: null,
				sessions: [],
				timelines: {},
				historyLoaded: {},
			});
			const recovery = useStore.getState().resync();
			await listStarted;
			const selecting = useStore.getState().selectSession("left");
			await flushStoreTasks();
			useStore.setState({ selectedSessionId: null });
			releaseList();
			await Promise.all([recovery, selecting]);
			expect(useStore.getState().selectedSessionId).toBeNull();
		} finally {
			read.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("refresh and a removal from any device prune the profile cache", async () => {
		const original = useStore.getState();
		const originalWebSocket = globalThis.WebSocket;
		const prune = spyOn(transcriptCache, "prune").mockResolvedValue();
		const save = spyOn(transcriptCache, "saveSessionList").mockResolvedValue();
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const { socket } = startStoreGlobalEventConnection();
			await flushStoreTasks();
			expect(prune.mock.calls.at(-1)?.[1]).toEqual(["selected"]);
			socket.message({
				kind: "global-event",
				event: { type: "session.removed", sessionId: "selected" },
			});
			await flushStoreTasks();
			expect(prune.mock.calls.at(-1)?.[1]).toEqual([]);
			expect(save.mock.calls.at(-1)?.[1]).toEqual([]);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
			prune.mockRestore();
			save.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("a page read before the attach saves only messages before the running prompt", async () => {
		const original = useStore.getState();
		const prompt: ChatMessage = { ...held, id: "msg:1", index: 1 };
		const reply: ChatMessage = { ...held, id: "msg:2", index: 2, role: "assistant" };
		const save = spyOn(transcriptCache, "saveTranscript").mockResolvedValue();
		const client = {
			send: async <T>(request: { command: string }): Promise<T> =>
				(request.command === "getMessages"
					? { messages: [held, prompt, reply], hasOlder: false, totalMessages: 3 }
					: {}) as T,
		};
		try {
			useStore.setState({
				client: client as never,
				activeConnection: profile as never,
				status: "open",
				activity: { running: true },
				historyLoaded: {},
				timelines: {},
			});
			await useStore.getState().selectSession("running", { fresh: true });
			expect(save.mock.calls.at(-1)?.[0].messages).toEqual([held]);
		} finally {
			save.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("a finished turn saves a copy with its reply, whichever event ends it first", () => {
		const original = useStore.getState();
		const reply: ChatMessage = { ...held, id: "msg:1", index: 1, role: "assistant" };
		const save = spyOn(transcriptCache, "saveTranscript").mockResolvedValue();
		const running = { ...applyHistory(emptyTimeline(), [held, reply]), streaming: true };
		const settled = { ...running, streaming: false };
		try {
			for (const steps of [
				[{ timelines: { done: settled } }, { activity: { done: false } }],
				[{ activity: { done: false } }, { timelines: { done: settled } }],
			]) {
				useStore.setState({
					activeConnection: profile as never,
					activity: { done: true },
					historyLoaded: { done: true },
					timelines: { done: running },
				});
				save.mockClear();
				for (const step of steps) useStore.setState(step);
				expect(save.mock.calls.map(([entry]) => entry.messages)).toEqual([[held, reply]]);
			}
		} finally {
			save.mockRestore();
			useStore.setState(original, true);
		}
	});
	test("a transcript known to be behind is not saved when its turn ends unseen", async () => {
		const original = useStore.getState();
		const originalWebSocket = globalThis.WebSocket;
		const save = spyOn(transcriptCache, "saveTranscript").mockResolvedValue();
		globalThis.WebSocket = StoreFakeSocket as unknown as typeof WebSocket;
		try {
			const { socket } = startStoreGlobalEventConnection();
			await flushStoreTasks();
			useStore.setState({
				historyLoaded: { elsewhere: true },
				timelines: { elsewhere: applyHistory(emptyTimeline(), [held]) },
			});
			for (const streaming of [true, false])
				socket.message({
					kind: "global-event",
					event: { type: "session.activity", sessionId: "elsewhere", streaming },
				});
			expect(save.mock.calls.filter(([entry]) => entry.sessionId === "elsewhere")).toEqual([]);
		} finally {
			StoreFakeSocket.onSend = undefined;
			globalThis.WebSocket = originalWebSocket;
			useStore.getState().disconnect();
			save.mockRestore();
			useStore.setState(original, true);
		}
	});
	describe("a copy that misses the last turn", () => {
		const latest: ChatMessage = { ...held, id: "msg:1", index: 1 };
		const open = async (
			status: "open" | "closed",
			run: (
				page: PromiseWithResolvers<unknown>,
				order: () => string[] | undefined,
			) => Promise<void>,
		) => {
			const original = useStore.getState();
			const read = spyOn(transcriptCache, "readTranscript").mockResolvedValue({
				profileId: profile.id,
				sessionId: "behind",
				savedAt: 1,
				modifiedAt: 10_000,
				messages: [held],
				hasOlder: false,
				totalMessages: 1,
			});
			const save = spyOn(transcriptCache, "saveTranscript").mockResolvedValue();
			const page = Promise.withResolvers<unknown>();
			const client = {
				send: (request: { command: string }) =>
					request.command === "getMessages" ? page.promise : Promise.resolve({}),
			};
			try {
				useStore.setState({
					client: client as never,
					activeConnection: profile as never,
					status,
					activity: {},
					sessions: [{ id: "behind", modifiedAt: 60_000 }] as never,
					timelines: {},
					historyLoaded: {},
				});
				const selecting = useStore.getState().selectSession("behind");
				await flushStoreTasks();
				await run(page, () => useStore.getState().timelines.behind?.order);
				page.resolve({ messages: [held, latest], hasOlder: false, totalMessages: 2 });
				await selecting;
			} finally {
				read.mockRestore();
				save.mockRestore();
				useStore.setState(original, true);
			}
		};
		test("is not drawn before a page that arrives soon", () =>
			open("open", async (page, order) => {
				const drawn: Array<string[] | undefined> = [order()];
				const stop = useStore.subscribe(() => drawn.push(order()));
				await Bun.sleep(50);
				page.resolve({ messages: [held, latest], hasOlder: false, totalMessages: 2 });
				await flushStoreTasks();
				stop();
				expect(order()).toEqual(["msg:0", "msg:1"]);
				expect(drawn).not.toContainEqual(["msg:0"]);
			}));
		test("is drawn when the page is slow, and the page still replaces it", () =>
			open("open", async (page, order) => {
				expect(order()).toBeUndefined();
				await Bun.sleep(1_100);
				expect(order()).toEqual(["msg:0"]);
				expect(useStore.getState().sessionLoadStates.behind).toBe("ready");
				page.resolve({ messages: [latest], hasOlder: false, totalMessages: 2 });
				await flushStoreTasks();
				expect(order()).toEqual(["msg:1"]);
			}));
		test("does not replace live events that arrived during the wait", () =>
			open("open", async (_page, order) => {
				useStore.setState({
					timelines: { behind: { ...applyHistory(emptyTimeline(), [latest]), streaming: true } },
				});
				await Bun.sleep(1_100);
				expect(order()).toEqual(["msg:1"]);
				expect(useStore.getState().timelines.behind?.streaming).toBe(true);
			}));
		test("is drawn at once while the server is away", () =>
			open("closed", async (_page, order) => {
				expect(order()).toEqual(["msg:0"]);
			}));
	});
	test("a live list that lands before the cache wins", async () => {
		const original = useStore.getState();
		const socketClass = globalThis.WebSocket;
		let resolve!: (value: {
			profileId: string;
			sessions: [];
			archivedSessionIds: string[];
			sessionFolders: [];
			projects: [];
		}) => void;
		const read = spyOn(transcriptCache, "readSessionList").mockImplementation(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		);
		try {
			globalThis.WebSocket = StoreFakeSocket as never;
			useStore.getState().connect({
				...profile,
				credential: "test",
				device: { id: "device", name: "Test", createdAt: 0 },
				lastConnectedAt: 0,
			});
			useStore.setState({ sessionsLoaded: true, archivedSessionIds: ["live"] });
			resolve({
				profileId: profile.id,
				sessions: [],
				archivedSessionIds: ["cached"],
				sessionFolders: [],
				projects: [],
			});
			await flushStoreTasks();
			expect(useStore.getState().archivedSessionIds).toEqual(["live"]);
		} finally {
			useStore.getState().disconnect();
			globalThis.WebSocket = socketClass;
			read.mockRestore();
			useStore.setState(original, true);
		}
	});
});
