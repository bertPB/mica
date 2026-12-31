/**
 * A host that answers the handshake and then goes quiet.
 *
 * This is what a wedged host looks like from the server: the socket is open, so
 * nothing reports a disconnect, and a request with no timer waits for a reply
 * that never comes. The supervisor runs attach, create and delete through one
 * queue, so a single request stuck like this held all three: the browser sat on
 * "Connecting to agent", a new chat sat on "Starting session", and the stuck
 * conversation could not even be deleted.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHost, type HostClient } from "./client.ts";

const HELLO_KIND = "hello";

let server: Server | undefined;
let directory: string | undefined;
let client: HostClient | undefined;
/** The accepted sockets, so a test can hang up the way a dying host does. */
let accepted: Socket[] = [];

afterEach(async () => {
	await client?.close().catch(() => undefined);
	if (server?.listening) {
		await new Promise<void>((resolve) => server?.close(() => resolve()));
	}
	if (directory) await rm(directory, { recursive: true, force: true });
	client = undefined;
	server = undefined;
	directory = undefined;
	accepted = [];
});

/**
 * A socket that completes the handshake and answers nothing else.
 *
 * Framing matches `codec.ts`: one JSON object per line, delimited by LF.
 */
async function silentAfterHello(): Promise<string> {
	directory = mkdtempSync(join(tmpdir(), "mica-silent-host-"));
	const socketPath = join(directory, "host.sock");
	server = createServer((socket) => {
		accepted.push(socket);
		let buffered = "";
		socket.on("data", (chunk) => {
			buffered += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			const lines = buffered.split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim() === "") continue;
				const frame = JSON.parse(line) as { id?: string; type?: string };
				// Only the handshake is answered. Everything after it is ignored.
				if (frame.type !== "host.hello" || frame.id === undefined) continue;
				socket.write(
					`${JSON.stringify({
						type: "response",
						id: frame.id,
						success: true,
						data: {
							kind: HELLO_KIND,
							protocolVersion: 1,
							pid: process.pid,
							cwd: "/work",
							sessions: [],
						},
					})}\n`,
				);
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server?.once("error", reject);
		server?.listen(socketPath, resolve);
	});
	return socketPath;
}

describe("a host that stops answering", () => {
	test("a command fails instead of waiting forever", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 150 });

		const started = Date.now();
		await expect(client.session("s").send({ type: "session.state" })).rejects.toMatchObject({
			code: "agent_unavailable",
		});
		// Bounded by the allowance, not by the test runner giving up.
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	test("the reason names the command that went unanswered", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 150 });

		await expect(client.session("s").send({ type: "session.state" })).rejects.toThrow(
			/session\.state within 0\.15s/,
		);
	});

	/*
	 * A turn is answered when it ends, and that is as long as the work takes, so
	 * these two must never be cut off by the allowance.
	 */
	test("a prompt is left to run for as long as it needs", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 100 });

		const prompt = client.session("s").send({ type: "session.prompt", text: "hello" });
		const settled = await Promise.race([
			prompt.then(
				() => "settled",
				() => "settled",
			),
			new Promise<string>((resolve) => {
				setTimeout(() => resolve("still waiting"), 400);
			}),
		]);

		expect(settled).toBe("still waiting");
	});

	/*
	 * A minute of silence used to leave no trace until it ended. These two say so
	 * while it is happening, and then let the host go, because a host that has not
	 * answered one bounded command is not going to answer the next: it used to stay
	 * in the pool and every later attach queued behind it for a minute of its own.
	 */
	test("says a command is slow before it gives up on it", async () => {
		const seen: { command: string; gaveUp: boolean }[] = [];
		const socketPath = await silentAfterHello();
		client = await connectHost({
			socketPath,
			requestTimeoutMs: 400,
			slowCommandMs: 50,
			onSlowCommand: (info) => seen.push({ command: info.command, gaveUp: info.gaveUp }),
		});

		await expect(client.session("s").send({ type: "session.state" })).rejects.toMatchObject({
			code: "agent_unavailable",
		});

		expect(seen).toEqual([
			{ command: "session.state", gaveUp: false },
			{ command: "session.state", gaveUp: true },
		]);
	});

	test("lets the host go once it has given up on one", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 150, slowCommandMs: 50 });

		await expect(client.session("s").send({ type: "session.state" })).rejects.toMatchObject({
			code: "agent_unavailable",
		});

		// The next command does not wait its own allowance: the host is gone.
		const started = Date.now();
		await expect(client.session("s").send({ type: "session.state" })).rejects.toMatchObject({
			name: "HostDisconnectedError",
		});
		expect(Date.now() - started).toBeLessThan(100);
	});

	test("a command that gives up before the slow mark is reported once", async () => {
		const seen: unknown[] = [];
		const socketPath = await silentAfterHello();
		client = await connectHost({
			socketPath,
			requestTimeoutMs: 400,
			slowCommandMs: 1_000,
			onSlowCommand: (info) => seen.push(info),
		});

		await expect(client.session("s").send({ type: "session.state" })).rejects.toMatchObject({
			code: "agent_unavailable",
		});

		// The slow mark was never reached, so the only report is the one for giving up.
		expect(seen).toEqual([
			{ command: "session.state", waitedMs: expect.any(Number), gaveUp: true },
		]);
	});
});

/**
 * A host whose socket dies, rather than one that merely goes quiet.
 *
 * The death was reported to the pool and to nobody else. The pool marks its
 * record dead and reconnects on the next acquire, but the runner holding this
 * client heard nothing: `session.gone` is a push frame, and a socket that has
 * died cannot carry one. The runner stayed `started`, and `supervisor.get`,
 * `attach` and `withRunner`'s retry all read `started` as "usable", so every
 * command rejected on the spot with "not connected" for as long as the
 * container ran.
 */
describe("a host whose socket dies", () => {
	test("tells the sessions on it, not only the pool", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 150, slowCommandMs: 50 });

		const gone: string[] = [];
		const closed: string[] = [];
		client.session("s").onGone((reason) => gone.push(reason));
		client.onClosed((reason) => closed.push(reason));

		// Giving up on one bounded command is what lets the host go.
		await expect(client.session("s").send({ type: "session.state" })).rejects.toMatchObject({
			code: "agent_unavailable",
		});

		expect(closed).toHaveLength(1);
		expect(gone).toEqual(closed);
	});

	test("tells every session on the host, not just the one that asked", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 150, slowCommandMs: 50 });

		const gone: string[] = [];
		client.session("first").onGone(() => gone.push("first"));
		client.session("second").onGone(() => gone.push("second"));

		await expect(client.session("first").send({ type: "session.state" })).rejects.toMatchObject({
			code: "agent_unavailable",
		});

		expect(gone.sort()).toEqual(["first", "second"]);
	});

	test("a peer that hangs up is a death too", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 5_000 });

		const gone = Promise.withResolvers<string>();
		client.session("s").onGone((reason) => gone.resolve(reason));

		// The host process exiting looks like this from the server's side. Hang up
		// before closing the listener: `close` waits for open connections, and
		// these are the connections it would wait for.
		for (const socket of accepted) socket.destroy();
		await new Promise<void>((resolve) => server?.close(() => resolve()));

		expect(await gone.promise).toBeTruthy();
	});

	/*
	 * Closing on purpose is not a death. Detaching an idle session and replacing a
	 * runner both close the client, and reporting those as deaths would announce
	 * "the agent host stopped" over an ordinary idle sweep.
	 */
	test("closing on purpose says nothing", async () => {
		const socketPath = await silentAfterHello();
		client = await connectHost({ socketPath, requestTimeoutMs: 5_000 });

		const gone: string[] = [];
		client.session("s").onGone((reason) => gone.push(reason));

		await client.close();

		expect(gone).toEqual([]);
	});
});
