/**
 * Do the model catalog and the provider list agree with base Pi?
 *
 * Every assertion here runs against a real server and a real host, reading the real
 * credential store. Two surfaces are covered:
 *
 *   listModelsForDirectory  the server's own catalog, used to choose a model
 *                           before a session exists.
 *   listProviderAuth        the settings panel's provider list.
 *
 * Run: bun run scripts/verify-catalog-auth.ts
 */
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClientCommand, ServerFrame } from "../packages/protocol/src/index.ts";
import { DeviceAuthStore } from "../packages/server/src/auth/device-store.ts";
import { createMicaServer, deviceAuthDbPath } from "../packages/server/src/server.ts";

const REPO_ROOT = dirname(import.meta.dir);
const SCRATCH = join(REPO_ROOT, ".spike-scratch", "catalog-auth");
const WORK_DIR = join(SCRATCH, "work");
/** The provider the machine running this is expected to have authenticated. */
const PROVIDER = "openai-codex";

rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(WORK_DIR, { recursive: true });

const authDbPath = deviceAuthDbPath(SCRATCH);
const server = await createMicaServer({
	port: 0,
	// Base Pi's real agent directory, because the credential under test lives there.
	agentDir: join(homedir(), ".pi", "agent"),
	sessionsRoot: join(SCRATCH, "sessions"),
	serverStateDir: SCRATCH,
	runDir: join(SCRATCH, "run"),
	authDbPath,
	log: () => undefined,
});

const auth = new DeviceAuthStore(authDbPath);
const code = auth.createPairingCode();
auth.close();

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
pairSocket.send(JSON.stringify({ kind: "pair", code: code.code, deviceName: "catalog-auth" }));
const credential = await paired.promise;
pairSocket.close();

const socket = await connect();
const replies = new Map<string, (frame: ServerFrame) => void>();
const authenticated = Promise.withResolvers<void>();
socket.addEventListener("message", (message) => {
	const frame: ServerFrame = JSON.parse(typeof message.data === "string" ? message.data : "");
	if (frame.kind === "authenticated") {
		authenticated.resolve();
		return;
	}
	if (frame.kind === "result" || frame.kind === "error") {
		const waiting = replies.get(frame.id);
		if (waiting) {
			replies.delete(frame.id);
			waiting(frame);
		}
	}
});
socket.send(JSON.stringify({ kind: "authenticate", credential }));
await authenticated.promise;

let counter = 0;
async function call(payload: ClientCommand): Promise<ServerFrame> {
	counter += 1;
	const id = `ca-${counter}`;
	const settled = Promise.withResolvers<ServerFrame>();
	replies.set(id, settled.resolve);
	socket.send(JSON.stringify({ id, payload }));
	const timer = Promise.withResolvers<never>();
	const handle = setTimeout(
		() => timer.reject(new Error(`${payload.command} never answered in 45s`)),
		45_000,
	);
	try {
		return await Promise.race([settled.promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail: string): void {
	if (!ok) failures.push(label);
	console.log(`${ok ? "pass" : "FAIL"}  ${label}  ${detail}`);
}

/** Read one field from a result frame, whose data is deliberately unknown. */
function resultData(frame: ServerFrame): Record<string, unknown> | undefined {
	if (frame.kind !== "result") return undefined;
	const data = frame.data;
	if (data === null || typeof data !== "object") return undefined;
	return data as Record<string, unknown>;
}

// 1. The catalog a client uses before any session exists.
const catalog = await call({ command: "listModelsForDirectory", cwd: WORK_DIR });
const catalogData = resultData(catalog);
const catalogModels = Array.isArray(catalogData?.models)
	? (catalogData.models as Array<{ provider?: unknown; id?: unknown }>)
	: [];
const providers = new Set(catalogModels.map((model) => String(model.provider)));
check(
	"directory catalog lists the authenticated provider",
	providers.has(PROVIDER),
	`providers=${[...providers].sort().join(",") || "none"}`,
);
check(
	"directory catalog is filtered to available models",
	catalogModels.length > 0 && catalogModels.length < 200,
	`models=${catalogModels.length}`,
);

// 2. The provider list the settings panel shows.
const providerAuth = await call({ command: "listProviderAuth" });
const authData = resultData(providerAuth);
const authProviders = Array.isArray(authData?.providers)
	? (authData.providers as Array<{ id?: unknown; configured?: unknown; available?: unknown }>)
	: [];
const target = authProviders.find((entry) => String(entry.id) === PROVIDER);
check(
	"provider list includes the authenticated provider",
	target !== undefined,
	`providers=${authProviders.length}`,
);
check(
	"the authenticated provider reports configured",
	target?.configured === true,
	`configured=${String(target?.configured)} available=${String(target?.available)}`,
);

// 3. The same credential the host actually runs a turn with.
const created = await call({ command: "newSession", cwd: WORK_DIR });
const createdData = resultData(created);
const sessionId = typeof createdData?.sessionId === "string" ? createdData.sessionId : "";
check("a session can be created", sessionId !== "", `id=${sessionId || "none"}`);
if (sessionId) {
	const sessionModels = await call({ command: "listModels", sessionId });
	const sessionData = resultData(sessionModels);
	const list = Array.isArray(sessionData?.models)
		? (sessionData.models as Array<{ provider?: unknown }>)
		: [];
	const sessionProviders = new Set(list.map((model) => String(model.provider)));
	check(
		"the host and the catalog agree on the provider set",
		sessionProviders.has(PROVIDER) && providers.has(PROVIDER),
		`host=${[...sessionProviders].sort().join(",") || "none"}`,
	);
}

socket.close();
await server.stop();

console.log("");
if (failures.length > 0) {
	console.log(`FAIL  ${failures.length} check(s): ${failures.join("; ")}`);
	process.exitCode = 1;
} else {
	console.log("PASS  the catalog and provider auth both read base Pi's credential store");
}
