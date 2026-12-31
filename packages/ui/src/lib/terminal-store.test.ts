import { describe, expect, test } from "bun:test";
import type { TerminalInfo } from "@mica/protocol";
import { useStore } from "../store.ts";
import { CommandError } from "./client.ts";
import { useTerminalStore } from "./terminal-store.ts";

const SESSION = "s1";

function terminal(overrides: Partial<TerminalInfo> = {}): TerminalInfo {
	return {
		id: overrides.id ?? "11111111-1111-4111-8111-111111111111",
		sessionId: SESSION,
		index: 1,
		cwd: "/work/project",
		shell: "/bin/bash",
		cols: 80,
		rows: 24,
		createdAt: 1,
		attached: true,
		exited: false,
		...overrides,
	};
}

type Sent = { command: string; terminalId?: string; sessionId?: string };

function deferred<T>(): {
	promise: Promise<T>;
	resolve: (value?: T | PromiseLike<T>) => void;
} {
	let resolve!: (value?: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((next) => {
		resolve = (value) => next(value as T | PromiseLike<T>);
	});
	return { promise, resolve };
}

/**
 * Stub the app store's connection and record what the terminal store asks for.
 *
 * `calls` holds both the live-session guarantee and the commands, in order, because the
 * order is the contract: a terminal command sent before the socket watches the session
 * is refused by the server.
 */
function connect(options: { reply?: (payload: Sent) => unknown } = {}) {
	const calls: string[] = [];
	const targetCalls: string[] = [];
	const client = {
		send: async (payload: Sent) => {
			calls.push(payload.command);
			if (payload.terminalId) targetCalls.push(`${payload.command}:${payload.terminalId}`);
			return options.reply?.(payload) ?? {};
		},
	};
	useStore.setState({
		client: client as never,
		selectedSessionId: SESSION,
		connectionRevision: 1,
		ensureSessionLive: async (sessionId: string) => {
			calls.push(`live:${sessionId}`);
		},
	});
	return { calls, targetCalls };
}

function reset(): void {
	useTerminalStore.getState().forgetConnection();
	useTerminalStore.setState({ bySession: {} });
}

describe("holding a subscription", () => {
	test("opening a terminal waits for the session to be watched first", async () => {
		reset();
		const opened = terminal();
		const { calls } = connect({ reply: () => ({ terminal: opened, backlog: "" }) });

		await useTerminalStore.getState().open(SESSION, 80, 24);

		expect(calls).toEqual([`live:${SESSION}`, "openTerminal"]);
		expect(useTerminalStore.getState().bySession[SESSION]?.activeId).toBe(opened.id);
	});

	test("listing terminals waits for it too", async () => {
		reset();
		const { calls } = connect({ reply: () => ({ terminals: [] }) });

		await useTerminalStore.getState().load(SESSION);

		expect(calls).toEqual([`live:${SESSION}`, "listTerminals"]);
	});

	test("does not let a resync undo a newer terminal selection", async () => {
		reset();
		const first = terminal();
		const second = terminal({
			id: "22222222-2222-4222-8222-222222222222",
			index: 2,
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [first, second],
					activeId: first.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const listResponse = deferred<{ terminals: TerminalInfo[] }>();
		const listSent = deferred<void>();
		const { targetCalls } = connect({
			reply: (payload) => {
				if (payload.command === "listTerminals") {
					listSent.resolve();
					return listResponse.promise;
				}
				if (payload.command === "attachTerminal") return { terminal: second, backlog: "new" };
				return {};
			},
		});

		const loading = useTerminalStore.getState().load(SESSION);
		await listSent.promise;
		await useTerminalStore.getState().select(SESSION, second.id, 80, 24);
		const written: string[] = [];
		useTerminalStore.getState().setOutputSink(second.id, (data) => written.push(data));
		listResponse.resolve({ terminals: [first, second] });
		await loading;
		useTerminalStore.getState().receive(second.id, { type: "terminal.output", data: "new output" });

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(state?.activeId).toBe(second.id);
		expect(state?.backlog).toBe("new");
		expect(written).toEqual(["new output"]);
		expect(targetCalls).toEqual([`attachTerminal:${second.id}`, `detachTerminal:${first.id}`]);
	});
	test("clears loading when a resync loses to closing the last terminal", async () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const listResponse = deferred<{ terminals: TerminalInfo[] }>();
		const listSent = deferred<void>();
		connect({
			reply: (payload) => {
				if (payload.command === "listTerminals") {
					listSent.resolve();
					return listResponse.promise;
				}
				return {};
			},
		});

		const loading = useTerminalStore.getState().load(SESSION);
		await listSent.promise;
		await useTerminalStore.getState().close(SESSION, live.id);
		listResponse.resolve({ terminals: [live] });
		await loading;

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(state?.terminals).toEqual([]);
		expect(state?.activeId).toBeNull();
		expect(state?.loading).toBe(false);
	});
	test("a session that cannot be watched reports why instead of staying blank", async () => {
		reset();
		connect();
		useStore.setState({
			ensureSessionLive: async () => {
				throw new Error("the session did not attach");
			},
		});

		await expect(useTerminalStore.getState().open(SESSION, 80, 24)).rejects.toThrow(
			"the session did not attach",
		);
		expect(useTerminalStore.getState().bySession[SESSION]?.error).toBe(
			"the session did not attach",
		);
	});
	test("does not open after the selected session changes while warming", async () => {
		reset();
		const live = deferred<void>();
		const started = deferred<void>();
		const opened = terminal();
		const { calls } = connect({ reply: () => ({ terminal: opened, backlog: "" }) });
		useStore.setState({
			ensureSessionLive: async (sessionId: string) => {
				calls.push(`live:${sessionId}`);
				started.resolve();
				await live.promise;
			},
		});

		const opening = useTerminalStore.getState().open(SESSION, 80, 24);
		await started.promise;
		useStore.setState({ selectedSessionId: "s2" });
		live.resolve();
		await opening;

		expect(calls).toEqual([`live:${SESSION}`]);
		expect(useTerminalStore.getState().bySession[SESSION]).toBeUndefined();
	});

	test("does not attach after the selected session changes while warming", async () => {
		reset();
		const first = terminal();
		const second = terminal({
			id: "22222222-2222-4222-8222-222222222222",
			index: 2,
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [first, second],
					activeId: first.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const live = deferred<void>();
		const started = deferred<void>();
		const { calls } = connect({
			reply: (payload) =>
				payload.command === "attachTerminal" ? { terminal: second, backlog: "" } : {},
		});
		useStore.setState({
			ensureSessionLive: async (sessionId: string) => {
				calls.push(`live:${sessionId}`);
				started.resolve();
				await live.promise;
			},
		});

		const selecting = useTerminalStore.getState().select(SESSION, second.id, 80, 24);
		await started.promise;
		useStore.setState({ selectedSessionId: "s2" });
		live.resolve();
		await selecting;

		expect(calls).toEqual([`live:${SESSION}`]);
		expect(useTerminalStore.getState().bySession[SESSION]?.activeId).toBe(first.id);
	});
	test("closes an opened terminal when its result becomes stale", async () => {
		reset();
		const response = deferred<{ terminal: TerminalInfo; backlog: string }>();
		const commandSent = deferred<void>();
		const opened = terminal();
		const { calls } = connect({
			reply: (payload) => {
				if (payload.command === "openTerminal") {
					commandSent.resolve();
					return response.promise;
				}
				return {};
			},
		});

		const opening = useTerminalStore.getState().open(SESSION, 80, 24);
		await commandSent.promise;
		useStore.setState({ selectedSessionId: "s2" });
		response.resolve({ terminal: opened, backlog: "" });
		await opening;

		expect(calls).toEqual([`live:${SESSION}`, "openTerminal", "closeTerminal"]);
		expect(useTerminalStore.getState().bySession[SESSION]).toBeUndefined();
	});

	test("detaches an attached terminal when its selection result becomes stale", async () => {
		reset();
		const first = terminal();
		const second = terminal({
			id: "22222222-2222-4222-8222-222222222222",
			index: 2,
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [first, second],
					activeId: first.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const response = deferred<{ terminal: TerminalInfo; backlog: string }>();
		const commandSent = deferred<void>();
		const { calls } = connect({
			reply: (payload) => {
				if (payload.command === "attachTerminal") {
					commandSent.resolve();
					return response.promise;
				}
				return {};
			},
		});

		const selecting = useTerminalStore.getState().select(SESSION, second.id, 80, 24);
		await commandSent.promise;
		useStore.setState({ selectedSessionId: "s2" });
		response.resolve({ terminal: second, backlog: "" });
		await selecting;

		expect(calls).toEqual([`live:${SESSION}`, "attachTerminal", "detachTerminal"]);
		expect(useTerminalStore.getState().bySession[SESSION]?.activeId).toBe(first.id);
	});
	test("attaches a service terminal even though it is absent from ordinary tabs", async () => {
		reset();
		const ordinary = terminal();
		const service = terminal({
			id: "33333333-3333-4333-8333-333333333333",
			serviceOwned: true,
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [ordinary],
					activeId: ordinary.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const { targetCalls } = connect({
			reply: (payload) =>
				payload.command === "attachTerminal"
					? { terminal: service, backlog: "service output" }
					: {},
		});

		await useTerminalStore.getState().select(SESSION, service.id, 80, 24);

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(targetCalls).toEqual([`attachTerminal:${service.id}`, `detachTerminal:${ordinary.id}`]);
		expect(state?.activeId).toBe(service.id);
		expect(
			state?.terminals.filter((entry) => !entry.serviceOwned).map((entry) => entry.id),
		).toEqual([ordinary.id]);
		expect(state?.terminals.find((entry) => entry.id === service.id)?.serviceOwned).toBe(true);
	});

	test("does not compensate a stale attach when a newer same-terminal attach succeeds", async () => {
		reset();
		const firstTerminal = terminal();
		const target = terminal({
			id: "22222222-2222-4222-8222-222222222222",
			index: 2,
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [firstTerminal, target],
					activeId: firstTerminal.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const firstResponse = deferred<{ terminal: TerminalInfo; backlog: string }>();
		const secondResponse = deferred<{ terminal: TerminalInfo; backlog: string }>();
		const firstSent = deferred<void>();
		const secondSent = deferred<void>();
		let attachCount = 0;
		const { calls, targetCalls } = connect({
			reply: (payload) => {
				if (payload.command !== "attachTerminal") return {};
				attachCount += 1;
				if (attachCount === 1) {
					firstSent.resolve();
					return firstResponse.promise;
				}
				secondSent.resolve();
				return secondResponse.promise;
			},
		});

		const firstSelect = useTerminalStore.getState().select(SESSION, target.id, 80, 24);
		await firstSent.promise;
		const secondSelect = useTerminalStore.getState().select(SESSION, target.id, 80, 24);
		await secondSent.promise;
		firstResponse.resolve({ terminal: target, backlog: "first" });
		secondResponse.resolve({ terminal: target, backlog: "second" });
		await Promise.all([firstSelect, secondSelect]);

		expect(calls).toEqual([
			`live:${SESSION}`,
			"attachTerminal",
			`live:${SESSION}`,
			"attachTerminal",
			"detachTerminal",
		]);
		expect(targetCalls).toEqual([
			`attachTerminal:${target.id}`,
			`attachTerminal:${target.id}`,
			`detachTerminal:${firstTerminal.id}`,
		]);
	});
});

describe("receiving terminal events", () => {
	test("output goes straight to the sink, leaving the panel state alone", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const written: string[] = [];
		useTerminalStore.getState().setOutputSink(live.id, (data) => written.push(data));
		const before = useTerminalStore.getState().bySession[SESSION];

		useTerminalStore.getState().receive(live.id, { type: "terminal.output", data: "hello" });

		expect(written).toEqual(["hello"]);
		// Same object: a chunk must not cost a re-render.
		expect(useTerminalStore.getState().bySession[SESSION]).toBe(before);
	});

	test("buffers output until the panel installs its sink", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const written: string[] = [];

		useTerminalStore.getState().receive(live.id, { type: "terminal.output", data: "hello " });
		useTerminalStore.getState().receive(live.id, { type: "terminal.output", data: "world" });
		expect(written).toEqual([]);

		useTerminalStore.getState().setOutputSink(live.id, (data) => written.push(data));
		expect(written).toEqual(["hello world"]);
	});

	test("drops output for a terminal that is no longer active", () => {
		reset();
		const first = terminal();
		const second = terminal({
			id: "22222222-2222-4222-8222-222222222222",
			index: 2,
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [first, second],
					activeId: first.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const written: string[] = [];

		useTerminalStore
			.getState()
			.receive(second.id, { type: "terminal.output", data: "stale output" });
		useTerminalStore.getState().setOutputSink(second.id, (data) => written.push(data));

		expect(written).toEqual([]);
	});

	test("caps queued output and reports bytes dropped before the sink is ready", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const chunk = "x".repeat(200 * 1024);
		const written: string[] = [];

		useTerminalStore.getState().receive(live.id, { type: "terminal.output", data: chunk });
		useTerminalStore.getState().receive(live.id, { type: "terminal.output", data: chunk });
		useTerminalStore.getState().setOutputSink(live.id, (data) => written.push(data));

		expect(written).toEqual([chunk]);
		expect(useTerminalStore.getState().bySession[SESSION]?.droppedBytes).toBe(chunk.length);
	});

	test("dropped bytes accumulate so the strip can say output was lost", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});

		useTerminalStore.getState().receive(live.id, { type: "terminal.dropped", bytes: 40 });
		useTerminalStore.getState().receive(live.id, { type: "terminal.dropped", bytes: 2 });

		expect(useTerminalStore.getState().bySession[SESSION]?.droppedBytes).toBe(42);
	});

	test("being taken over by another device clears the view and says so", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "old output",
					droppedBytes: 0,
				},
			},
		});

		useTerminalStore.getState().receive(live.id, { type: "terminal.detached", reason: "replaced" });

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(state?.activeId).toBeNull();
		expect(state?.backlog).toBe("");
		expect(state?.error).toBe("This terminal is now open on another device.");
		// The tab stays: the shell is still running for whoever took it.
		expect(state?.terminals).toHaveLength(1);
	});

	test("removes a terminal when its session is deleted", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});

		useTerminalStore
			.getState()
			.receive(live.id, { type: "terminal.detached", reason: "session_deleted" });

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(state?.terminals).toEqual([]);
		expect(state?.activeId).toBeNull();
		expect(state?.error).toBe("The session was deleted.");
	});
	test("an exit keeps the tab and records its code", () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});

		useTerminalStore
			.getState()
			.receive(live.id, { type: "terminal.exit", exitCode: 3, cancelled: false });

		expect(useTerminalStore.getState().bySession[SESSION]?.terminals[0]).toMatchObject({
			exited: true,
			exitCode: 3,
		});
	});
});

describe("closing a terminal", () => {
	test("the neighbour to its left becomes the shown one", async () => {
		reset();
		const first = terminal({ id: "11111111-1111-4111-8111-111111111111", index: 1 });
		const second = terminal({ id: "22222222-2222-4222-8222-222222222222", index: 2 });
		const { calls, targetCalls } = connect({
			reply: (payload) =>
				payload.command === "attachTerminal" ? { terminal: first, backlog: "" } : {},
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [first, second],
					activeId: second.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});

		await useTerminalStore.getState().close(SESSION, second.id);

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(state?.terminals.map((entry) => entry.id)).toEqual([first.id]);
		expect(state?.activeId).toBe(first.id);
		expect(calls).toEqual(["closeTerminal", `live:${SESSION}`, "attachTerminal"]);
		expect(targetCalls).toEqual([`closeTerminal:${second.id}`, `attachTerminal:${first.id}`]);
	});
	test("removes a closed terminal even when the result becomes stale", async () => {
		reset();
		const live = terminal();
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});
		const response = deferred<void>();
		const commandSent = deferred<void>();
		const { calls } = connect({
			reply: (payload) => {
				if (payload.command !== "closeTerminal") return {};
				commandSent.resolve();
				return response.promise;
			},
		});

		const closing = useTerminalStore.getState().close(SESSION, live.id);
		await commandSent.promise;
		useStore.setState({ selectedSessionId: "s2" });
		response.resolve();
		await closing;

		expect(calls).toEqual(["closeTerminal"]);
		expect(useTerminalStore.getState().bySession[SESSION]?.terminals).toEqual([]);
		expect(useTerminalStore.getState().bySession[SESSION]?.activeId).toBeNull();
	});
	test("shows a close failure and keeps the terminal", async () => {
		reset();
		const live = terminal();
		connect({
			reply: (payload) => {
				if (payload.command === "closeTerminal")
					throw new CommandError({
						code: "internal",
						message: "close failed",
						retryable: false,
					});
				return {};
			},
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});

		await useTerminalStore.getState().close(SESSION, live.id);

		expect(useTerminalStore.getState().bySession[SESSION]?.terminals).toEqual([live]);
		expect(useTerminalStore.getState().bySession[SESSION]?.error).toBe("close failed");
	});
	test("removes a terminal that the server already closed", async () => {
		reset();
		const live = terminal();
		connect({
			reply: (payload) => {
				if (payload.command === "closeTerminal")
					throw new CommandError({
						code: "terminal_not_found",
						message: "terminal is gone",
						retryable: false,
					});
				return {};
			},
		});
		useTerminalStore.setState({
			bySession: {
				[SESSION]: {
					terminals: [live],
					activeId: live.id,
					loading: false,
					error: null,
					generation: 1,
					backlog: "",
					droppedBytes: 0,
				},
			},
		});

		await useTerminalStore.getState().close(SESSION, live.id);

		const state = useTerminalStore.getState().bySession[SESSION];
		expect(state?.terminals).toEqual([]);
		expect(state?.activeId).toBeNull();
		expect(state?.error).toBeNull();
	});
});
