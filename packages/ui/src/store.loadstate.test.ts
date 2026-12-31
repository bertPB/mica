import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SessionSummary } from "@mica/protocol";
import { CommandError } from "./lib/client.ts";
import { mayLeaveHistoryAlone, resetKeepsTranscript, useStore } from "./store.ts";

/*
 * Does one session that cannot be opened leave every later session showing
 * "Loading session history…"?
 *
 * The banner reads the selected session's entry in `sessionLoadStates`.
 * Five conversations on one real machine point at directories that have been
 * deleted, so failing to open one is reachable rather than hypothetical.
 */

const summary = (id: string): SessionSummary => ({
	id,
	path: `/sessions/${id}.jsonl`,
	cwd: "/work/a",
	createdAt: 1,
	modifiedAt: 1,
	messageCount: 1,
	sizeBytes: 10,
});

const emptyPage = {
	revision: "rev-1",
	sequence: 0,
	messages: [],
	hasOlder: false,
	totalMessages: 0,
};

function clientThatFails(failFor: Set<string>) {
	const sent: string[] = [];
	return {
		sent,
		client: {
			send: async <T>(request: Record<string, unknown>): Promise<T> => {
				const command = String(request.command);
				sent.push(command);
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				if (command === "subscribe") {
					if (failFor.has(sessionId)) {
						throw Object.assign(
							new Error("the directory this conversation ran in no longer exists"),
							{
								code: "invalid_state",
							},
						);
					}
					return { subscribed: true, revision: "rev-1", sequence: 0 } as T;
				}
				if (command === "getMessages") {
					if (failFor.has(sessionId)) {
						throw Object.assign(new Error("no agent host"), { code: "agent_unavailable" });
					}
					return emptyPage as T;
				}
				if (command === "getState") return { sessionId } as T;
				return {} as T;
			},
		},
	};
}

/*
 * The store is one module-level object shared by every test file that imports
 * it, so whatever these tests change has to be put back. Merging the whole
 * snapshot returns every field rather than the handful this file names, which
 * is what keeps `store.test.ts` passing when both run together.
 */
const pristine = useStore.getState();

describe("the load phase after a session fails to open", () => {
	beforeEach(() => {
		useStore.setState({
			sessions: [summary("broken"), summary("healthy")],
			selectedSessionId: null,
			sessionLoadStates: {},
			historyLoaded: {},
			timelines: {},
			errors: {},
			subscribedSessionId: null,
			connectionRevision: 1,
		});
	});

	afterEach(() => {
		useStore.setState(pristine);
	});

	test.each([false, true])("recovery list stays current (refresh: %s)", async (refresh) => {
		const originalSetTimeout = globalThis.setTimeout;
		const timers: Array<() => void> = [];
		globalThis.setTimeout = ((callback: () => void, delay?: number) => {
			if (delay === 15_000) {
				timers.push(callback);
				return 0 as unknown as ReturnType<typeof setTimeout>;
			}
			return originalSetTimeout(callback, delay);
		}) as typeof setTimeout;
		const list = {
			sessions: [summary("healthy")],
			skippedProjects: 0,
			streamingSessionIds: [],
			archivedSessionIds: [],
		};
		const oldList = Promise.withResolvers<typeof list>();
		const newList = Promise.withResolvers<typeof list>();
		const first = clientThatFails(new Set());
		const replacement = clientThatFails(new Set());
		const send = replacement.client.send;
		let replacementLists = 0;
		first.client.send = async <T>(): Promise<T> => oldList.promise as Promise<T>;
		replacement.client.send = async <T>(request: Record<string, unknown>): Promise<T> => {
			if (request.command === "listSessions") {
				replacementLists += 1;
				return (replacementLists === 1 ? newList.promise : list) as T;
			}
			return send<T>(request);
		};
		Object.assign(replacement.client, { receivedSince: () => true });
		try {
			useStore.setState({ client: first.client as never, selectedSessionId: "healthy" });
			const oldRecovery = useStore.getState().resync();
			useStore.setState({ client: replacement.client as never, connectionRevision: 2 });
			await useStore.getState().selectSession("healthy", { skipConnectionRecovery: true });
			const newRecovery = useStore.getState().resync();
			oldList.resolve(list);
			await oldRecovery;
			const command = refresh ? useStore.getState().refreshSessions() : undefined;
			await Promise.resolve();
			expect(replacementLists).toBe(1);
			expect(timers).toHaveLength(2);
			timers[1]?.();
			await command;
			expect(replacementLists).toBe(refresh ? 2 : 1);
			newList.resolve({ ...list, sessions: [summary("healthy"), summary("recovered")] });
			await newRecovery;
			const sessions = useStore.getState().sessions;
			expect(sessions.some((session) => session.id === "recovered")).toBe(!refresh);
		} finally {
			oldList.resolve(list);
			newList.resolve(list);
			globalThis.setTimeout = originalSetTimeout;
		}
	});

	test("queued fresh history cannot start a read on a replacement connection", async () => {
		const page = Promise.withResolvers<typeof emptyPage>();
		const first = clientThatFails(new Set());
		const send = first.client.send;
		first.client.send = async <T>(request: Record<string, unknown>): Promise<T> =>
			request.command === "getMessages" ? (page.promise as Promise<T>) : send<T>(request);
		useStore.setState({ client: first.client as never });
		const initial = useStore.getState().selectSession("healthy");
		const queued = useStore.getState().selectSession("healthy", { fresh: true });
		const replacement = clientThatFails(new Set());
		useStore.setState({ client: replacement.client as never, connectionRevision: 2 });
		await useStore.getState().selectSession("healthy", { fresh: true });
		const reads = replacement.sent.filter((command) => command === "getMessages").length;
		page.resolve(emptyPage);
		await Promise.all([initial, queued]);
		expect(replacement.sent.filter((command) => command === "getMessages")).toHaveLength(reads);
		expect(useStore.getState().sessionLoadStates.healthy).toBe("ready");
		expect(useStore.getState().errors.healthy).toBeUndefined();
	});

	test("a stale cursor from a replaced connection cannot restart history", async () => {
		const page = Promise.withResolvers<typeof emptyPage>();
		const first = clientThatFails(new Set());
		const send = first.client.send;
		first.client.send = async <T>(request: Record<string, unknown>): Promise<T> =>
			request.command === "getMessages" ? (page.promise as Promise<T>) : send<T>(request);
		useStore.setState({ client: first.client as never });
		const initial = useStore.getState().selectSession("healthy");
		const replacement = clientThatFails(new Set());
		useStore.setState({ client: replacement.client as never, connectionRevision: 2 });
		await useStore.getState().selectSession("healthy", { fresh: true });
		const reads = replacement.sent.filter((command) => command === "getMessages").length;
		page.reject(new CommandError({ code: "stale_cursor", message: "old cursor", retryable: true }));
		await initial;
		expect(replacement.sent.filter((command) => command === "getMessages")).toHaveLength(reads);
		expect(useStore.getState().sessionLoadStates.healthy).toBe("ready");
	});

	test("a session that cannot be opened settles, rather than staying at loading", async () => {
		const { client } = clientThatFails(new Set(["broken"]));
		useStore.setState({ client: client as never });

		await useStore.getState().selectSession("broken");

		expect(useStore.getState().sessionLoadStates.broken).not.toBe("loading");
		expect(useStore.getState().errors.broken).toBeDefined();
	});

	test("a healthy session opened afterwards reaches ready", async () => {
		const { client } = clientThatFails(new Set(["broken"]));
		useStore.setState({ client: client as never });

		await useStore.getState().selectSession("broken");
		await useStore.getState().selectSession("healthy");

		expect(useStore.getState().sessionLoadStates.healthy).toBe("ready");
		expect(useStore.getState().historyLoaded.healthy).toBe(true);
	});

	/*
	 * The case actually seen in the browser. A wedged host meant subscribe never
	 * answered at all, rather than failing, and while a request is outstanding
	 * `loading` is the truth. What matters is that moving to another session is
	 * not held hostage by the one still waiting.
	 */
	test("a session whose open never answers does not hold the next one at loading", async () => {
		const hanging = Promise.withResolvers<never>();
		const client = {
			send: async <T>(request: Record<string, unknown>): Promise<T> => {
				const command = String(request.command);
				const sessionId = typeof request.sessionId === "string" ? request.sessionId : "";
				if (sessionId === "broken" && (command === "subscribe" || command === "getMessages")) {
					return hanging.promise;
				}
				if (command === "subscribe")
					return { subscribed: true, revision: "rev-1", sequence: 0 } as T;
				if (command === "getMessages") return emptyPage as T;
				if (command === "getState") return { sessionId } as T;
				return {} as T;
			},
		};
		useStore.setState({ client: client as never });

		const stuck = useStore.getState().selectSession("broken");
		expect(useStore.getState().sessionLoadStates.broken).toBe("loading");

		await useStore.getState().selectSession("healthy");
		expect(useStore.getState().sessionLoadStates.healthy).toBe("ready");

		/*
		 * And when the abandoned request finally answers, it must not drag the
		 * reader back: it is no longer the selected session.
		 */
		hanging.resolve(emptyPage as never);
		await stuck.catch(() => undefined);
		expect(useStore.getState().sessionLoadStates.healthy).toBe("ready");
	});

	test("keeps a failed state with its session", async () => {
		const { client } = clientThatFails(new Set(["broken"]));
		useStore.setState({ client: client as never });

		await useStore.getState().selectSession("broken");
		expect(useStore.getState().sessionLoadStates.broken).toBe("error");

		await useStore.getState().selectSession("healthy");
		expect(useStore.getState().sessionLoadStates.healthy).toBe("ready");
		expect(useStore.getState().sessionLoadStates.broken).toBe("error");

		await useStore.getState().selectSession("broken");
		expect(useStore.getState().sessionLoadStates.broken).toBe("error");
	});
});

/*
 * A compaction resets the transcript *during* a run, by definition — that is when
 * the context fills. The reset empties the timeline and marks the history unloaded,
 * and the settle that follows used to see a working agent and leave without reading.
 *
 * What a person saw: the whole conversation gone, the running task still arriving on
 * the live stream, and "Loading session history…" over an empty column for as long as
 * the session lived. The banner reads `!historyLoaded`, so a load state of "ready"
 * did not clear it.
 */

/*
 * A compaction resets the transcript *during* a run, by definition — that is when the
 * context fills. The reset empties the timeline and marks the history unloaded, and
 * the settle that followed saw a working agent and left without reading.
 *
 * What a person saw: the conversation gone, the running task still arriving on the
 * live stream, and "Loading session history…" over an empty column for as long as the
 * session lived. Setting the load state to "ready" did not clear it, because the
 * banner reads `!historyLoaded`.
 */
describe("whether a settle may leave the history alone", () => {
	test("it may, while the agent works and the transcript is still there", () => {
		expect(mayLeaveHistoryAlone({ holdingTranscript: true, busy: true })).toBe(true);
	});

	test("it may not when the transcript has just been emptied", () => {
		// What `resetTimelineForRevision` leaves behind on a compaction.
		expect(mayLeaveHistoryAlone({ holdingTranscript: false, busy: true })).toBe(false);
	});

	test("an idle session is always read, transcript or not", () => {
		expect(mayLeaveHistoryAlone({ holdingTranscript: true, busy: false })).toBe(false);
		expect(mayLeaveHistoryAlone({ holdingTranscript: false, busy: false })).toBe(false);
	});
});

/*
 * What a compaction leaves on screen.
 *
 * A compaction shortens the conversation the reader is already in. Emptying the column
 * for it threw the whole session off the screen mid-run and rebuilt it a moment later,
 * which reads as the conversation being lost and then found. A branch is the opposite
 * case: a different conversation, so keeping the old one would show the wrong one.
 */
describe("what a transcript reset keeps on screen", () => {
	test("a compaction keeps it", () => {
		expect(resetKeepsTranscript("compact")).toBe(true);
	});

	test("a branch and a session switch do not", () => {
		expect(resetKeepsTranscript("branch")).toBe(false);
		expect(resetKeepsTranscript("session-switch")).toBe(false);
	});
});
