import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { type ClientCommand, McpInventoryResultSchema } from "@mica/protocol";
import { DeviceAuthStore } from "./auth/device-store.ts";
import { fixturePid, mcpFixture, pidGone, waitUntil } from "./mcp/fixture.ts";
import { createMicaServer, deviceAuthDbPath, type MicaServer } from "./server.ts";

async function connect(server: MicaServer, credential: string) {
	const socket = new WebSocket(`ws://${server.hostname}:${server.port}/ws`);
	await new Promise<void>((resolve, reject) => {
		socket.addEventListener("error", () => reject(new Error("Socket failed")), { once: true });
		const authenticate = (event: MessageEvent) => {
			const frame = JSON.parse(String(event.data));
			if (frame.kind === "hello") socket.send(JSON.stringify({ kind: "authenticate", credential }));
			if (frame.kind === "authenticated") {
				socket.removeEventListener("message", authenticate);
				resolve();
			}
			if (frame.kind === "auth-error") reject(new Error("Authentication failed"));
		};
		socket.addEventListener("message", authenticate);
	});
	return socket;
}
function command(socket: WebSocket, payload: ClientCommand) {
	const id = crypto.randomUUID();
	const result = new Promise<Record<string, unknown>>((resolve, reject) => {
		const close = () => {
			socket.removeEventListener("message", message);
			reject(new Error("Socket closed"));
		};
		const message = (event: MessageEvent) => {
			const frame = JSON.parse(String(event.data));
			if ((frame.kind === "result" || frame.kind === "error") && frame.id === id) {
				socket.removeEventListener("message", message);
				socket.removeEventListener("close", close);
				resolve(frame);
			}
		};
		socket.addEventListener("message", message);
		socket.addEventListener("close", close, { once: true });
	});
	socket.send(JSON.stringify({ id, payload }));
	return result;
}

test("real management socket checks, cancels by client ID and cleans up on disconnect", async () => {
	const fixture = mcpFixture();
	const authDbPath = deviceAuthDbPath(join(fixture.root, "state"));
	const auth = new DeviceAuthStore(authDbPath);
	const paired = auth.pair({ code: auth.createPairingCode().code, deviceName: "MCP test" });
	auth.close();
	if (!paired.ok) throw new Error("Pairing failed");
	const server = await createMicaServer({
		port: 0,
		sessionsRoot: join(fixture.root, "sessions"),
		agentDir: fixture.agentDir,
		serverStateDir: join(fixture.root, "state"),
		authDbPath,
		log: () => undefined,
	});
	let socket: WebSocket | undefined;
	let other: WebSocket | undefined;
	try {
		socket = await connect(server, paired.credential);
		other = await connect(server, paired.credential);
		const target = async (client: WebSocket) => {
			const frame = await command(client, { command: "getMcpInventory", cwd: fixture.root });
			return {
				cwd: fixture.root,
				name: "demo",
				revision: McpInventoryResultSchema.parse(frame.data).revision,
			};
		};
		expect(await command(socket, { command: "getMcpInventory", cwd: fixture.root })).toMatchObject({
			kind: "result",
		});
		expect(
			await command(socket, { command: "checkMcpServer", ...(await target(socket)) }),
		).toMatchObject({ kind: "result", data: { status: "connected", toolCount: 1 } });
		fixture.write({ command: 42 });
		expect(
			await command(socket, { command: "checkMcpServer", ...(await target(socket)) }),
		).toMatchObject({
			kind: "result",
			data: {
				diagnostics: [{ code: "invalid-config", field: "command", action: "edit-config" }],
			},
		});
		fixture.write(fixture.definition("hang"));
		rmSync(fixture.pidPath);
		const checkId = crypto.randomUUID();
		const pending = command(socket, {
			command: "checkMcpServer",
			...(await target(socket)),
			checkId,
		});
		const pid = await fixturePid(fixture.pidPath);
		expect(await command(other, { command: "cancelMcpCheck", checkId })).toMatchObject({
			data: { cancelled: false },
		});
		expect(await command(socket, { command: "cancelMcpCheck", checkId })).toMatchObject({
			data: { cancelled: true },
		});
		expect(await pending).toMatchObject({
			data: { checkId, status: "cancelled", diagnostics: [{ code: "cancelled" }] },
		});
		expect(pidGone(pid)).toBe(true);
		rmSync(fixture.pidPath);
		const disconnected = command(socket, {
			command: "checkMcpServer",
			...(await target(socket)),
			checkId: crypto.randomUUID(),
		}).catch(() => undefined);
		const disconnectedPid = await fixturePid(fixture.pidPath);
		socket.close();
		await disconnected;
		await waitUntil(() => pidGone(disconnectedPid));
		expect(pidGone(disconnectedPid)).toBe(true);
	} finally {
		socket?.close();
		other?.close();
		await server.stop();
		fixture.cleanup();
	}
}, 20_000);
