/**
 * End to end through every layer, on a real model.
 *
 *   WebSocket client -> mica server -> SessionSupervisor -> HostPool
 *                    -> mica-host process -> base Pi AgentSession -> real model
 *
 * It exists because unit tests prove
 * each layer against a fake of the next one, and a fake cannot show that a real
 * host process starts, a real socket carries the frames, and a real provider
 * streams a turn back into the protocol the browser reads.
 *
 * It spends a small amount of real quota, so the prompt is tiny.
 *
 * Everything lives under `.spike-scratch/e2e/`, so no real session store, agent
 * directory, or credential store is touched. Provider credentials are read from
 * the base Pi agent directory, which is the only thing it reads from outside.
 *
 * Run: bun run scripts/verify-host-e2e.ts
 */
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClientCommand, ServerFrame, SessionEvent } from "../packages/protocol/src/index.ts";
import { DeviceAuthStore } from "../packages/server/src/auth/device-store.ts";
import { createMicaServer, deviceAuthDbPath } from "../packages/server/src/server.ts";

const REPO_ROOT = dirname(import.meta.dir);
const SCRATCH = join(REPO_ROOT, ".spike-scratch", "e2e");
const WORK_DIR = join(SCRATCH, "work");
const MODEL = "openai-codex/gpt-6.2-sol";
const PROMPT = "Reply with exactly this token and nothing else: MICA_HOST_OK";
const TOKEN = "MICA_HOST_OK";
/** A real turn on a reasoning model, plus host startup. */
const TURN_TIMEOUT_MS = 180_000;

rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(WORK_DIR, { recursive: true });

/**
 * The host reads provider credentials from base Pi's agent directory. Session
 * state stays in scratch, so a real transcript is never written here.
 */
const authDbPath = deviceAuthDbPath(SCRATCH);
const server = await createMicaServer({
	port: 0,
	agentDir: join(homedir(), ".pi", "agent"),
	serverStateDir: SCRATCH,
	runDir: join(SCRATCH, "run"),
	sessionsRoot: join(SCRATCH, "sessions"),
	authDbPath,
	model: MODEL,
	maxHosts: 1,
	maxSessionsPerHost: 2,
	log: (message) => console.log(`  [server] ${message}`),
});

/** Pair a throwaway device directly, so the run needs no human at a browser. */
const auth = new DeviceAuthStore(authDbPath);
const code = auth.createPairingCode();
auth.close();

/**
 * Pairing and command traffic are two connections on purpose.
 *
 * A pairing code is one-use: the server answers with a credential and closes
 * that socket. The real client then reconnects and authenticates with the
 * credential it was given, which is what this does.
 */
const events: SessionEvent[] = [];
const replies = new Map<string, (frame: ServerFrame) => void>();
let streamed = "";
const finished = Promise.withResolvers<void>();

function connect(): Promise<WebSocket> {
	const socket = new WebSocket(`${server.url.replace("http", "ws")}/ws`);
	const opened = Promise.withResolvers<WebSocket>();
	socket.addEventListener("open", () => opened.resolve(socket));
	socket.addEventListener("error", () => opened.reject(new Error("socket failed to open")));
	return opened.promise;
}

const pairSocket = await connect();
const paired = Promise.withResolvers<string>();
pairSocket.addEventListener("message", (message) => {
	const frame: ServerFrame = JSON.parse(typeof message.data === "string" ? message.data : "");
	if (frame.kind === "paired") paired.resolve(frame.credential);
});
pairSocket.send(JSON.stringify({ kind: "pair", code: code.code, deviceName: "e2e" }));
const credential = await paired.promise;
pairSocket.close();
console.log(`paired    yes`);

const socket = await connect();
const authenticated = Promise.withResolvers<void>();
socket.addEventListener("message", (message) => {
	const frame: ServerFrame = JSON.parse(typeof message.data === "string" ? message.data : "");
	switch (frame.kind) {
		case "authenticated":
			authenticated.resolve();
			return;
		case "session-event": {
			events.push(frame.event);
			if (frame.event.type === "part.delta" && frame.event.channel === "text") {
				streamed += frame.event.delta;
			}
			if (frame.event.type === "agent.end") finished.resolve();
			return;
		}
		case "result":
		case "error": {
			const waiting = replies.get(frame.id);
			if (waiting) {
				replies.delete(frame.id);
				waiting(frame);
			}
			return;
		}
		default:
			return;
	}
});
socket.send(JSON.stringify({ kind: "authenticate", credential }));
await authenticated.promise;
console.log("authed    yes");

let nextId = 0;
async function command(payload: ClientCommand): Promise<ServerFrame> {
	nextId += 1;
	const id = `e2e-${nextId}`;
	const settled = Promise.withResolvers<ServerFrame>();
	replies.set(id, settled.resolve);
	socket.send(JSON.stringify({ id, payload }));
	// A command that never answers should name itself rather than stall the run.
	const timer = Promise.withResolvers<never>();
	const handle = setTimeout(
		() => timer.reject(new Error(`${payload.command} never answered within 45s`)),
		45_000,
	);
	try {
		return await Promise.race([settled.promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

function fail(message: string): never {
	console.error(`\nFAIL  ${message}`);
	process.exit(1);
}

/** Read one field from a `result` frame, whose data is deliberately unknown. */
function resultField(frame: ServerFrame, field: string): string | undefined {
	if (frame.kind !== "result") return undefined;
	const data = frame.data;
	if (data === null || typeof data !== "object" || !(field in data)) return undefined;
	const value = (data as Record<string, unknown>)[field];
	return typeof value === "string" ? value : undefined;
}

const created = await command({ command: "newSession", cwd: WORK_DIR });
if (created.kind !== "result") fail(`newSession: ${JSON.stringify(created)}`);
const sessionId = resultField(created, "sessionId") ?? "";
if (!sessionId) fail(`newSession returned no session id: ${JSON.stringify(created.data)}`);
console.log(`session   ${sessionId}`);

const subscribed = await command({ command: "subscribe", sessionId });
if (subscribed.kind !== "result") fail(`subscribe: ${JSON.stringify(subscribed)}`);

const startedAt = performance.now();
const prompted = await command({ command: "prompt", sessionId, text: PROMPT });
if (prompted.kind !== "result") fail(`prompt: ${JSON.stringify(prompted)}`);

const timeout = setTimeout(
	() => finished.reject(new Error("the turn never ended")),
	TURN_TIMEOUT_MS,
);
try {
	await finished.promise;
} catch (error) {
	fail(error instanceof Error ? error.message : String(error));
} finally {
	clearTimeout(timeout);
}
const elapsed = Math.round(performance.now() - startedAt);

const kinds = new Map<string, number>();
for (const event of events) kinds.set(event.type, (kinds.get(event.type) ?? 0) + 1);

console.log(`elapsed   ${elapsed}ms`);
console.log(`events    ${[...kinds].map(([type, count]) => `${type}=${count}`).join(" ")}`);
console.log(`streamed  ${JSON.stringify(streamed.trim().slice(0, 80))}`);

const sawToken = streamed.includes(TOKEN);
const sawTurn = kinds.has("turn.start") && kinds.has("turn.end");
const sawStream = (kinds.get("part.delta") ?? 0) > 0;

socket.close();
await server.stop();

console.log("");
console.log(`token in stream   ${sawToken}`);
console.log(`turn bracketed    ${sawTurn}`);
console.log(`deltas streamed   ${sawStream}`);
if (!sawToken || !sawTurn || !sawStream) fail("the stack did not deliver a complete streamed turn");
console.log("\nPASS  a real turn reached the protocol through a real host process");
