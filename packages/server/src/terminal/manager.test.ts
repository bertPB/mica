import { describe, expect, test } from "bun:test";
import type { ServerFrame, TerminalEvent } from "@mica/protocol";
import type { ClientSocket } from "../hub.ts";
import {
	MAX_SERVICE_TERMINALS_PER_SESSION,
	MAX_SERVICE_TERMINALS_TOTAL,
	MAX_TERMINALS_PER_SESSION,
	MAX_TERMINALS_TOTAL,
	TERMINAL_BACKLOG_BYTES,
	TERMINAL_PENDING_BYTES,
	TERMINAL_SESSION_GRACE_MS,
	TERMINAL_SOCKET_HIGH_WATER,
	TerminalManager,
	type TerminalManagerOptions,
} from "./manager.ts";
import type { TerminalProcess, TerminalSpawnOptions } from "./pty.ts";

type FakeTerminalProcess = TerminalProcess & {
	readonly writes: string[];
	readonly resizes: Array<{ cols: number; rows: number }>;
	readonly stopCount: number;
	readonly killCount: number;
	push: (chunk: string) => void;
	exit: (result: { exitCode?: number; cancelled: boolean }) => void;
};

type SentFrame = { socket: ClientSocket; frame: ServerFrame };

type Harness = {
	manager: TerminalManager;
	processes: FakeTerminalProcess[];
	sent: SentFrame[];
	subscribers: Map<string, number>;
	socket: (bufferedAmount?: () => number) => ClientSocket;
	clock: { value: number };
};

type HarnessOptions = {
	sweepIntervalMs?: number;
	clock?: { value: number };
	spawn?: TerminalManagerOptions["spawn"];
};

let nextPid = 2_000;

function fakeProcess(options: TerminalSpawnOptions): FakeTerminalProcess {
	let resolveExit!: (result: { exitCode?: number; cancelled: boolean }) => void;
	let settled = false;
	let stopCount = 0;
	let killCount = 0;
	const exited = new Promise<{ exitCode?: number; cancelled: boolean }>((resolve) => {
		resolveExit = resolve;
	});
	const settle = (result: { exitCode?: number; cancelled: boolean }) => {
		if (settled) return;
		settled = true;
		resolveExit(result);
	};
	const writes: string[] = [];
	const resizes: Array<{ cols: number; rows: number }> = [];
	return {
		pid: nextPid++,
		shell: "/bin/fake-shell",
		writes,
		resizes,
		get stopCount() {
			return stopCount;
		},
		get killCount() {
			return killCount;
		},
		write: (data) => writes.push(data),
		resize: (cols, rows) => resizes.push({ cols, rows }),
		kill: () => {
			killCount += 1;
			settle({ cancelled: true });
		},
		stop: async () => {
			stopCount += 1;
			settle({ exitCode: 0, cancelled: false });
		},
		exited,
		push: (chunk) => options.onChunk(chunk),
		exit: settle,
	};
}

function harness(options: HarnessOptions = {}): Harness {
	const processes: FakeTerminalProcess[] = [];
	const sent: SentFrame[] = [];
	const subscribers = new Map<string, number>();
	const clock = options.clock ?? { value: 1_000 };
	const sockets = new Map<ClientSocket, string[]>();
	const socket = (bufferedAmount?: () => number): ClientSocket => {
		const messages: string[] = [];
		const value: ClientSocket = {
			send: (data) => messages.push(data),
			...(bufferedAmount === undefined ? {} : { bufferedAmount }),
		};
		sockets.set(value, messages);
		return value;
	};
	const hub: TerminalManagerOptions["hub"] = {
		sendTo: (target, frame) => {
			sent.push({ socket: target, frame });
			target.send(JSON.stringify(frame));
		},
		subscriberCount: (sessionId) => subscribers.get(sessionId) ?? 0,
	};
	const manager = new TerminalManager({
		hub,
		clock: () => clock.value,
		sweepIntervalMs: options.sweepIntervalMs ?? 60_000,
		spawn:
			options.spawn ??
			(async (spawnOptions) => {
				const process = fakeProcess(spawnOptions);
				processes.push(process);
				return process;
			}),
	});
	return { manager, processes, sent, subscribers, socket, clock };
}

function terminalEvents(sent: SentFrame[], socket: ClientSocket): TerminalEvent[] {
	return sent
		.filter(
			(
				entry,
			): entry is {
				socket: ClientSocket;
				frame: Extract<ServerFrame, { kind: "terminal-event" }>;
			} => entry.socket === socket && entry.frame.kind === "terminal-event",
		)
		.map((entry) => entry.frame.event);
}

function wait(ms = 30): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function open(harness: Harness, sessionId = "session-a") {
	return harness.manager.open({ sessionId, cwd: "/work/project", cols: 80, rows: 24 });
}

describe("TerminalManager", () => {
	test("removes exited shells after the unwatched session grace", async () => {
		const h = harness({ sweepIntervalMs: 5 });
		try {
			const terminal = await open(h);
			h.processes[0]?.exit({ exitCode: 0, cancelled: false });
			await wait();
			expect(h.manager.list("session-a")[0]?.exited).toBe(true);
			h.clock.value += TERMINAL_SESSION_GRACE_MS;
			await wait();
			expect(h.manager.list("session-a")).toEqual([]);
			expect(h.manager.sessionOf(terminal.id)).toBeUndefined();
			expect(h.processes[0]?.killCount).toBe(0);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("keeps exited shells and scrollback while the session is watched", async () => {
		const h = harness({ sweepIntervalMs: 5 });
		try {
			h.subscribers.set("session-a", 1);
			const terminal = await open(h);
			h.processes[0]?.push("final output\n");
			h.processes[0]?.exit({ exitCode: 7, cancelled: false });
			await wait();
			h.clock.value += TERMINAL_SESSION_GRACE_MS;
			await wait();
			expect(h.manager.list("session-a")).toMatchObject([{ exited: true, exitCode: 7 }]);
			expect(
				h.manager.attach({ socket: h.socket(), terminalId: terminal.id, cols: 80, rows: 24 })
					.backlog,
			).toBe("final output\n");
		} finally {
			await h.manager.stopAll();
		}
	});

	test("indexes terminals, flushes output, and lists by session", async () => {
		const h = harness();
		try {
			const first = await open(h);
			const second = await open(h);
			const third = await open(h);
			const socket = h.socket();
			h.manager.attach({ socket, terminalId: first.id, cols: 100, rows: 40 });
			h.processes[0]?.push("hello from the shell\n");
			await wait();

			expect(terminalEvents(h.sent, socket)).toContainEqual({
				type: "terminal.output",
				data: "hello from the shell\n",
			});
			expect(h.processes[0]?.resizes.at(-1)).toEqual({ cols: 100, rows: 40 });
			expect(h.manager.list("session-b")).toEqual([]);
			expect(h.manager.sessionOf(first.id)).toBe("session-a");
			expect(h.manager.sessionOf("missing-terminal")).toBeUndefined();

			await h.manager.close(second.id);
			const fourth = await open(h);
			expect(h.manager.list("session-a").map((terminal) => terminal.index)).toEqual([1, 3, 4]);
			expect(fourth.index).toBe(4);
			expect(third.index).toBe(3);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("keeps detached output in the backlog and replaces an attachment", async () => {
		const h = harness();
		try {
			const terminal = await open(h);
			h.processes[0]?.push("before attach\n");
			const first = h.socket();
			expect(
				h.manager.attach({ socket: first, terminalId: terminal.id, cols: 80, rows: 24 }).backlog,
			).toBe("before attach\n");
			h.manager.detach({ socket: first, terminalId: terminal.id });
			h.processes[0]?.push("while detached\n");
			const second = h.socket();
			const replay = h.manager.attach({
				socket: second,
				terminalId: terminal.id,
				cols: 120,
				rows: 30,
			});
			expect(replay.backlog).toBe("before attach\nwhile detached\n");
			expect(terminalEvents(h.sent, first)).toEqual([]);
			expect(h.processes[0]?.resizes.at(-1)).toEqual({ cols: 120, rows: 30 });

			h.sent.length = 0;
			h.processes[0]?.push("only the new socket\n");
			await wait();
			expect(terminalEvents(h.sent, first)).toEqual([]);
			expect(terminalEvents(h.sent, second)).toContainEqual({
				type: "terminal.output",
				data: "only the new socket\n",
			});
		} finally {
			await h.manager.stopAll();
		}
	});
	test("an old socket cannot detach a replacement attachment", async () => {
		const h = harness();
		try {
			const terminal = await open(h);
			const first = h.socket();
			const second = h.socket();
			h.manager.attach({ socket: first, terminalId: terminal.id, cols: 80, rows: 24 });
			h.manager.attach({ socket: second, terminalId: terminal.id, cols: 80, rows: 24 });
			h.sent.length = 0;

			h.manager.detach({ socket: first, terminalId: terminal.id });
			h.processes[0]?.push("still attached\n");
			await wait();

			expect(terminalEvents(h.sent, second)).toContainEqual({
				type: "terminal.output",
				data: "still attached\n",
			});
		} finally {
			await h.manager.stopAll();
		}
	});

	test("service terminals survive detach and idle sweeping without becoming user tabs", async () => {
		const clock = { value: 1_000 };
		const h = harness({ clock, sweepIntervalMs: 5 });
		try {
			const service = await h.manager.open({
				sessionId: "session-a",
				cwd: "/work/project",
				cols: 80,
				rows: 24,
				serviceOwned: true,
			});
			const first = h.socket();
			h.manager.attach({ socket: first, terminalId: service.id, cols: 80, rows: 24 });
			await h.manager.close(service.id);
			h.processes[0]?.push("still running\n");
			clock.value += TERMINAL_SESSION_GRACE_MS + 1;
			await wait(15);

			expect(h.processes[0]?.killCount).toBe(0);
			expect(h.manager.list("session-a")).toEqual([]);
			expect(
				h.manager.attach({
					socket: h.socket(),
					terminalId: service.id,
					cols: 80,
					rows: 24,
				}).backlog,
			).toBe("still running\n");

			const userTerminal = await open(h);
			expect(userTerminal.index).toBe(1);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("uses a separate 8 per-session and 32 total quota for service terminals", async () => {
		const h = harness();
		try {
			for (let index = 0; index < MAX_SERVICE_TERMINALS_PER_SESSION; index += 1) {
				await h.manager.open({
					sessionId: "session-a",
					cwd: "/work/project",
					cols: 80,
					rows: 24,
					serviceOwned: true,
				});
			}
			expect(h.manager.list("session-a")).toEqual([]);
			await expect(
				h.manager.open({
					sessionId: "session-a",
					cwd: "/work/project",
					cols: 80,
					rows: 24,
					serviceOwned: true,
				}),
			).rejects.toMatchObject({ code: "capacity_exhausted" });
			for (
				let index = MAX_SERVICE_TERMINALS_PER_SESSION;
				index < MAX_SERVICE_TERMINALS_TOTAL;
				index += 1
			) {
				await h.manager.open({
					sessionId: `session-${index}`,
					cwd: "/work/project",
					cols: 80,
					rows: 24,
					serviceOwned: true,
				});
			}
			await expect(
				h.manager.open({
					sessionId: "session-overflow",
					cwd: "/work/project",
					cols: 80,
					rows: 24,
					serviceOwned: true,
				}),
			).rejects.toMatchObject({ code: "capacity_exhausted" });
		} finally {
			await h.manager.stopAll();
		}
	});

	test("reports dropped output under backpressure and trims replay at a newline", async () => {
		const h = harness();
		try {
			let buffered = TERMINAL_SOCKET_HIGH_WATER + 1;
			const terminal = await open(h);
			const socket = h.socket(() => buffered);
			h.manager.attach({ socket, terminalId: terminal.id, cols: 80, rows: 24 });
			const chunk = "x".repeat(180 * 1024);
			h.processes[0]?.push(chunk);
			h.processes[0]?.push(chunk);
			await wait();
			expect(terminalEvents(h.sent, socket)).toEqual([]);
			buffered = 0;
			await wait();

			const events = terminalEvents(h.sent, socket);
			const dropped = events.find(
				(event): event is Extract<TerminalEvent, { type: "terminal.dropped" }> =>
					event.type === "terminal.dropped",
			);
			expect(dropped?.type).toBe("terminal.dropped");
			expect(typeof dropped?.bytes).toBe("number");
			expect((dropped?.bytes ?? 0) > 0).toBe(true);
			const output = events.find(
				(event): event is Extract<TerminalEvent, { type: "terminal.output" }> =>
					event.type === "terminal.output",
			);
			expect(output?.data.length).toBeLessThanOrEqual(TERMINAL_PENDING_BYTES);

			const replayTerminal = await open(h);
			const line = (index: number) => `line-${index}\n${"x".repeat(1_000)}`;
			for (let index = 0; index < 400; index += 1) h.processes.at(-1)?.push(line(index));
			const replay = h.manager.attach({
				socket: h.socket(),
				terminalId: replayTerminal.id,
				cols: 80,
				rows: 24,
			}).backlog;
			expect(Buffer.byteLength(replay)).toBeLessThanOrEqual(TERMINAL_BACKLOG_BYTES);
			expect(replay.startsWith("line-0")).toBe(false);
			expect(replay).toContain("\n");
		} finally {
			await h.manager.stopAll();
		}
	});

	test("keeps exited terminals readable and refuses input after exit", async () => {
		const h = harness();
		try {
			const terminal = await open(h);
			const socket = h.socket();
			h.manager.attach({ socket, terminalId: terminal.id, cols: 80, rows: 24 });
			h.processes[0]?.exit({ exitCode: 7, cancelled: false });
			await wait(0);

			expect(terminalEvents(h.sent, socket)).toContainEqual({
				type: "terminal.exit",
				exitCode: 7,
				cancelled: false,
			});
			expect(h.manager.list("session-a")[0]).toMatchObject({ exited: true, exitCode: 7 });
			expect(() => h.manager.write({ terminalId: terminal.id, data: "nope" })).toThrow(
				"the terminal has exited",
			);
			expect(() => h.manager.resize({ terminalId: terminal.id, cols: 100, rows: 40 })).toThrow(
				"the terminal has exited",
			);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("moves and deletes session terminals", async () => {
		const h = harness();
		try {
			const first = await open(h, "planning");
			const second = await open(h, "planning");
			const socket = h.socket();
			h.manager.attach({ socket, terminalId: first.id, cols: 80, rows: 24 });
			h.manager.rekeySession("planning", "execution");
			expect(h.manager.list("planning")).toEqual([]);
			expect(h.manager.list("execution").map((terminal) => terminal.id)).toEqual([
				first.id,
				second.id,
			]);

			await h.manager.killSession("execution");
			expect(h.processes.map((process) => process.killCount)).toEqual([1, 1]);
			expect(terminalEvents(h.sent, socket)).toContainEqual({
				type: "terminal.detached",
				reason: "session_deleted",
			});
			expect(h.manager.list("execution")).toEqual([]);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("enforces capacity while allowing exited terminals to stop counting", async () => {
		const h = harness();
		try {
			const terminals: unknown[] = [];
			for (let index = 0; index < MAX_TERMINALS_PER_SESSION; index += 1)
				terminals.push(await open(h));
			await expect(open(h)).rejects.toMatchObject({ code: "capacity_exhausted" });
			h.processes[0]?.exit({ exitCode: 0, cancelled: false });
			await wait(0);
			const replacement = await open(h);
			expect(replacement.index).toBe(MAX_TERMINALS_PER_SESSION + 1);
			expect(terminals).toHaveLength(MAX_TERMINALS_PER_SESSION);
		} finally {
			await h.manager.stopAll();
		}

		const total = harness();
		try {
			for (let index = 0; index < MAX_TERMINALS_TOTAL; index += 1)
				await open(total, `session-${index}`);
			await expect(open(total, "one-too-many")).rejects.toMatchObject({
				code: "capacity_exhausted",
			});
		} finally {
			await total.manager.stopAll();
		}
	});

	test("keeps released sockets alive, then kills them on shutdown", async () => {
		const h = harness();
		try {
			const terminal = await open(h);
			const socket = h.socket();
			h.manager.attach({ socket, terminalId: terminal.id, cols: 80, rows: 24 });
			h.manager.releaseSocket(socket);
			await h.manager.stopAll();
			expect(h.processes[0]?.killCount).toBe(1);
			expect(terminalEvents(h.sent, socket)).toEqual([]);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("kills a process that finishes spawning after shutdown", async () => {
		let release!: (process: TerminalProcess) => void;
		const h = harness({
			spawn: () =>
				new Promise<TerminalProcess>((resolve) => {
					release = resolve;
				}),
		});
		try {
			const opening = open(h);
			const stopping = h.manager.stopAll();
			const process = fakeProcess({
				cwd: "/work/project",
				cols: 80,
				rows: 24,
				onChunk: () => undefined,
			});
			release(process);

			await stopping;
			await expect(opening).rejects.toMatchObject({ code: "invalid_state" });
			expect(process.killCount).toBe(1);
			expect(h.manager.list("session-a")).toEqual([]);
		} finally {
			await h.manager.stopAll();
		}
	});

	test("kills an unsubscribed session after the grace period", async () => {
		const clock = { value: 1_000 };
		const h = harness({ clock, sweepIntervalMs: 5 });
		try {
			await open(h);
			await wait(15);
			expect(h.processes[0]?.killCount).toBe(0);
			clock.value += TERMINAL_SESSION_GRACE_MS + 1;
			await wait(15);
			expect(h.processes[0]?.killCount).toBe(1);
			expect(h.manager.list("session-a")).toEqual([]);
		} finally {
			await h.manager.stopAll();
		}
	});
});
