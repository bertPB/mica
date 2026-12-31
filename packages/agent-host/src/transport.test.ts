import { describe, expect, test } from "bun:test";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionState } from "@mica/protocol";
import { connectHost, HostDisconnectedError } from "./client.ts";
import type { HostRuntime } from "./host.ts";
import { serveHost } from "./socket-server.ts";
import {
	HOST_PROTOCOL_VERSION,
	type Push,
	type ResponseData,
	type SessionCommand,
} from "./wire.ts";

type PushListener = (push: Push) => void;

class FakeRuntime implements HostRuntime {
	private readonly pushListeners = new Set<PushListener>();
	private readonly openSessions = new Set<string>();
	private readonly pendingPrompt = Promise.withResolvers<ResponseData>();
	private readonly promptStarted = Promise.withResolvers<void>();
	private waitForPrompt = false;
	/** Which long-running command the fake holds open; a prompt unless told otherwise. */
	private heldCommand: SessionCommand["type"] = "session.prompt";
	/** A `session.messages` reply this many bytes long, when set. */
	private messagesReplyBytes = 0;
	shutdowns = 0;

	hello() {
		return {
			protocolVersion: 1,
			pid: process.pid,
			cwd: "/tmp/fake",
			sessions: [...this.openSessions],
		};
	}

	sessions() {
		return [...this.openSessions].map((sessionKey) => ({ sessionKey, streaming: false }));
	}

	async handle(command: SessionCommand): Promise<ResponseData> {
		if (command.type === "session.open") {
			this.openSessions.add(command.sessionKey);
			return { kind: "opened", sessionKey: command.sessionKey, state: {} as SessionState };
		}
		if (command.type === this.heldCommand && this.waitForPrompt) {
			this.promptStarted.resolve();
			return this.pendingPrompt.promise;
		}
		if (command.type === "session.state") return { kind: "state", state: {} as SessionState };
		if (command.type === "session.messages" && this.messagesReplyBytes > 0) {
			return {
				kind: "messages",
				messages: [
					{
						id: "m-0",
						index: 0,
						role: "assistant",
						timestamp: 0,
						content: [{ type: "text", text: "x".repeat(this.messagesReplyBytes) }],
					},
				],
				totalMessages: 1,
			};
		}
		if (command.type === "session.close") this.openSessions.delete(command.sessionKey);
		return { kind: "ok" };
	}

	resolveToolCall(): void {}

	resolveApproval(): void {}

	onPush(listener: PushListener): () => void {
		this.pushListeners.add(listener);
		return () => this.pushListeners.delete(listener);
	}

	async shutdown(): Promise<void> {
		this.shutdowns += 1;
	}

	emit(push: Push): void {
		for (const listener of this.pushListeners) listener(push);
	}

	blockPrompt(type: SessionCommand["type"] = "session.prompt"): void {
		this.heldCommand = type;
		this.waitForPrompt = true;
	}

	/** Make the next `session.messages` reply carry this many bytes of text. */
	answerMessagesWith(bytes: number): void {
		this.messagesReplyBytes = bytes;
	}

	promptReceived(): Promise<void> {
		return this.promptStarted.promise;
	}

	/** Let the held command end, the way a real one does when the work is done. */
	finishPrompt(data: ResponseData = { kind: "ok" }): void {
		this.pendingPrompt.resolve(data);
	}
}

async function testDirectory(): Promise<string> {
	return mkdtemp(join(tmpdir(), "mica-host-test-"));
}

async function cleanup(directory: string, server?: { stop(): Promise<void> }): Promise<void> {
	await server?.stop();
	await rm(directory, { recursive: true, force: true });
}

describe("agent host Unix transport", () => {
	test("rejects a version 9 handshake before opening a session", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		const reply = Promise.withResolvers<string>();
		const socket = await Bun.connect({
			unix: server.socketPath,
			socket: {
				open(socket) {
					socket.write(
						`${JSON.stringify({ id: "old", type: "host.hello", protocolVersion: 9 })}\n`,
					);
				},
				data(_socket, data) {
					reply.resolve(data.toString());
				},
				close() {},
				error(_socket, error) {
					reply.reject(error);
				},
			},
		});
		try {
			expect(JSON.parse(await reply.promise)).toMatchObject({
				id: "old",
				success: false,
				error: `Unsupported host protocol 9; expected ${HOST_PROTOCOL_VERSION}`,
			});
			expect(runtime.sessions()).toEqual([]);
		} finally {
			socket.end();
			await cleanup(directory, server);
		}
	});

	test("exchanges commands and pushes over a real Unix socket", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost(server.socketPath);
			const session = client.session("session-1");
			const events: number[] = [];
			const eventSeen = Promise.withResolvers<void>();
			const toolSeen = Promise.withResolvers<void>();
			let receivedTool: { agentId?: string; cwd?: string } | undefined;
			session.onEvent((_event, seq) => {
				events.push(seq);
				eventSeen.resolve();
			});
			session.onToolCall((call) => {
				receivedTool = call;
				toolSeen.resolve();
			});
			await session.open({ cwd: "/tmp/fake" });
			expect((await session.send<"state">({ type: "session.state" })).kind).toBe("state");
			runtime.emit({ type: "event", sessionKey: "session-1", seq: 0, event: {} as never });
			runtime.emit({
				type: "tool.call",
				sessionKey: "session-1",
				callId: "call-1",
				name: "ask_user",
				arguments: {},
				agentId: "agent-child",
				cwd: "/tmp/child",
			});
			await Promise.all([eventSeen.promise, toolSeen.promise]);
			expect(receivedTool).toMatchObject({ agentId: "agent-child", cwd: "/tmp/child" });
			expect(events).toEqual([0]);
			await client.close();
		} finally {
			await cleanup(directory, server);
		}
	});

	test("replaces a stale socket and reconnects to existing sessions", async () => {
		const directory = await testDirectory();
		const socketPath = join(directory, "host.sock");
		const stale = Bun.spawn(
			[
				"bun",
				"-e",
				`Bun.listen({unix:${JSON.stringify(socketPath)},socket:{data(){}}}); process.exit(0)`,
			],
			{ stdout: "ignore", stderr: "ignore" },
		);
		await stale.exited;
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath });
		try {
			expect((await lstat(socketPath)).isSocket()).toBe(true);
			const mode = (await lstat(socketPath)).mode & 0o777;
			expect(mode & 0o022).toBe(0);
			const first = await connectHost(socketPath);
			await first.session("warm").open({ cwd: "/tmp/fake" });
			await first.close();
			const second = await connectHost(socketPath);
			expect((await second.connect()).sessions).toContain("warm");
			await second.close();
		} finally {
			await cleanup(directory, server);
		}
	});

	test("keeps the socket bound until runtime shutdown releases its sessions", async () => {
		const directory = await testDirectory();
		const drained = Promise.withResolvers<void>();
		const runtime = new FakeRuntime();
		runtime.shutdown = () => drained.promise;
		const socketPath = join(directory, "host.sock");
		const server = await serveHost({ runtime, socketPath });
		const shuttingDown = server.shutdown();
		try {
			expect((await lstat(socketPath)).isSocket()).toBe(true);
			await expect(connectHost(socketPath)).rejects.toBeInstanceOf(HostDisconnectedError);
			drained.resolve();
			await shuttingDown;
			await expect(lstat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			drained.resolve();
			await shuttingDown;
			await cleanup(directory, server);
		}
	});

	test("rejects an in-flight request when the connection drops", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		runtime.blockPrompt();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		const client = await connectHost(server.socketPath);
		try {
			const pending = client.session("busy").send<"ok">({ type: "session.prompt", text: "wait" });
			const observed = pending.then(
				() => ({ ok: true as const }),
				(error: unknown) => ({ ok: false as const, error }),
			);
			await runtime.promptReceived();
			await server.stop();
			const result = await observed;
			expect(result.ok).toBe(false);
			if (result.ok) throw new Error("the prompt unexpectedly completed");
			expect(result.error).toBeInstanceOf(HostDisconnectedError);
		} finally {
			await client.close();
			await rm(directory, { recursive: true, force: true });
		}
	});
});

/*
 * One conversation working must not silence the rest of the host.
 *
 * Commands are handled one at a time per connection, and one connection carries
 * every session on the host — up to sixteen. `session.prompt` is answered when
 * the turn ends, so awaiting it in that queue meant a conversation held every
 * other conversation in the same directory for as long as it was working. A
 * `session.branchPoints` — a read of a list already in memory — waited sixty
 * seconds behind a turn, and the server, having heard nothing for a minute,
 * decided the host had stopped answering and dropped it mid-turn.
 */
describe("a host with a turn running", () => {
	test("answers another session while one is prompting", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost(server.socketPath);
			const working = client.session("working");
			const other = client.session("other");
			await working.open({ cwd: "/tmp/fake" });
			await other.open({ cwd: "/tmp/fake" });

			runtime.blockPrompt();
			const turn = working.send<"ok">({ type: "session.prompt", text: "long one" });
			await runtime.promptReceived();

			// The turn is still running, and has not been answered.
			const answered = await other.send<"state">({ type: "session.state" });
			expect(answered.kind).toBe("state");

			runtime.finishPrompt();
			expect((await turn).kind).toBe("ok");
			await client.close();
		} finally {
			await cleanup(directory, server);
		}
	});

	test("a compaction in one session holds up neither another session nor its own reads", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost(server.socketPath);
			const compacting = client.session("compacting");
			const other = client.session("other");
			await compacting.open({ cwd: "/tmp/fake" });
			await other.open({ cwd: "/tmp/fake" });

			runtime.blockPrompt("session.compact");
			const compaction = compacting.send<"state">({ type: "session.compact" });
			await runtime.promptReceived();

			// Sixteen conversations share this host; one summarising itself must not
			// stop the others from being read, nor stop itself from being watched.
			expect((await other.send<"state">({ type: "session.state" })).kind).toBe("state");
			expect((await compacting.send<"state">({ type: "session.state" })).kind).toBe("state");

			runtime.finishPrompt({ kind: "state", state: {} as SessionState });
			expect((await compaction).kind).toBe("state");
			await client.close();
		} finally {
			await cleanup(directory, server);
		}
	});

	test("a slow command for one session does not delay a read for another", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost(server.socketPath);
			const slow = client.session("slow");
			const quick = client.session("quick");
			await slow.open({ cwd: "/tmp/fake" });
			await quick.open({ cwd: "/tmp/fake" });

			// Reading a long history takes a while; on the shared queue every other
			// conversation waited with it.
			runtime.blockPrompt("session.messages");
			const history = slow.send<"messages">({ type: "session.messages" });
			await runtime.promptReceived();
			expect((await quick.send<"state">({ type: "session.state" })).kind).toBe("state");

			// Within the slow session, order is kept: its own read waits behind the history.
			let ownReadAnswered = false;
			const ownRead = slow.send<"state">({ type: "session.state" }).then(() => {
				ownReadAnswered = true;
			});
			await Bun.sleep(20);
			expect(ownReadAnswered).toBe(false);

			runtime.finishPrompt({ kind: "messages", messages: [], totalMessages: 0 });
			await history;
			await ownRead;
			expect(ownReadAnswered).toBe(true);
			await client.close();
		} finally {
			await cleanup(directory, server);
		}
	});

	test("answers the prompting session's own reads too", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost(server.socketPath);
			const session = client.session("working");
			await session.open({ cwd: "/tmp/fake" });

			runtime.blockPrompt();
			const turn = session.send<"ok">({ type: "session.prompt", text: "long one" });
			await runtime.promptReceived();

			// This is the one that waited sixty seconds and got the host killed.
			expect((await session.send<"state">({ type: "session.state" })).kind).toBe("state");

			runtime.finishPrompt();
			await turn;
			await client.close();
		} finally {
			await cleanup(directory, server);
		}
	});
});

describe("a reply too large for one frame", () => {
	test("is answered with an error, and the host connection stays up", async () => {
		const directory = await testDirectory();
		const runtime = new FakeRuntime();
		const server = await serveHost({ runtime, socketPath: join(directory, "host.sock") });
		try {
			const client = await connectHost(server.socketPath);
			const session = client.session("big");
			await session.open({ cwd: "/tmp/fake" });

			// Just over the cap once framed. This used to close the connection for
			// every session on the host, and again on the next attempt.
			runtime.answerMessagesWith(64 * 1024 * 1024);
			await expect(session.send<"messages">({ type: "session.messages" })).rejects.toMatchObject({
				message: expect.stringContaining("exceeding"),
			});

			expect((await session.send<"state">({ type: "session.state" })).kind).toBe("state");
			await client.close();
		} finally {
			await cleanup(directory, server);
		}
	});
});
