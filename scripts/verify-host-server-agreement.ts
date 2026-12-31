/**
 * Do the server and the host give the same answer to the same question?
 *
 * Five defects in this rework had one shape. Two sides of a seam each passed
 * their own tests against a fake of the other, and disagreed in production: the
 * response kind table, a frame larger than the socket buffer, which directory
 * holds the credential, a dropped sign-in URL, and a model mapper that had been
 * copied. A unit test cannot catch this, because the fake is the bug.
 *
 * So this asks two real code paths the same thing and fails when they differ.
 * No fakes appear anywhere in it.
 *
 *   listModelsForDirectory   the server's own catalog, used by the composer
 *                            before any session exists.
 *   listModels               the host's answer, through a real child process
 *                            holding a real base Pi session.
 *
 * The model mapper defect lived exactly here. Both paths returned the same
 * models, so a list comparison alone stayed green, while the effort levels on
 * the server's side were empty for every one of them.
 *
 * Needs one authenticated provider in `~/.pi/agent/auth.json`, because a
 * catalog filtered to available models is empty without one. It spawns a host
 * but never runs a turn, so it costs nothing.
 *
 * Run: bun run scripts/verify-host-server-agreement.ts
 */
import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClientCommand, ModelInfo, ServerFrame } from "../packages/protocol/src/index.ts";
import { DeviceAuthStore } from "../packages/server/src/auth/device-store.ts";
import { createMicaServer, deviceAuthDbPath } from "../packages/server/src/server.ts";

const REPO_ROOT = dirname(import.meta.dir);
const SCRATCH = join(REPO_ROOT, ".spike-scratch", "host-server-agreement");
const WORK_DIR = join(SCRATCH, "work");

rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(WORK_DIR, { recursive: true });

const authDbPath = deviceAuthDbPath(SCRATCH);
const server = await createMicaServer({
	port: 0,
	// Base Pi's real agent directory. Both paths must read this same one.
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
pairSocket.send(JSON.stringify({ kind: "pair", code: code.code, deviceName: "agreement" }));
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
	const id = `hsa-${counter}`;
	const settled = Promise.withResolvers<ServerFrame>();
	replies.set(id, settled.resolve);
	socket.send(JSON.stringify({ id, payload }));
	const timer = Promise.withResolvers<never>();
	const handle = setTimeout(
		() => timer.reject(new Error(`${payload.command} never answered in 60s`)),
		60_000,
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

function resultData(frame: ServerFrame): Record<string, unknown> | undefined {
	if (frame.kind !== "result") return undefined;
	const data = frame.data;
	if (data === null || typeof data !== "object") return undefined;
	return data as Record<string, unknown>;
}

function modelsFrom(frame: ServerFrame): ModelInfo[] {
	const data = resultData(frame);
	return Array.isArray(data?.models) ? (data.models as ModelInfo[]) : [];
}

/** A model's identity and everything about it a picker relies on. */
function fingerprint(model: ModelInfo): string {
	const efforts = [...(model.thinkingLevels ?? [])].sort().join("|");
	return [
		`${model.provider}/${model.id}`,
		`name=${model.name ?? ""}`,
		`ctx=${model.contextWindow ?? ""}`,
		`out=${model.maxOutput ?? ""}`,
		`in=${model.priceIn ?? ""}`,
		`outPrice=${model.priceOut ?? ""}`,
		`efforts=${efforts}`,
	].join(" ");
}

const directory = modelsFrom(await call({ command: "listModelsForDirectory", cwd: WORK_DIR }));
check(
	"the directory catalog answers with models",
	directory.length > 0,
	`models=${directory.length}`,
);
check(
	"the directory catalog offers effort levels",
	directory.every((model) => (model.thinkingLevels ?? []).length > 0 || model.id === ""),
	`withEfforts=${directory.filter((m) => (m.thinkingLevels ?? []).length > 0).length}/${directory.length}`,
);

const created = await call({ command: "newSession", cwd: WORK_DIR });
const sessionId = (() => {
	const data = resultData(created);
	return typeof data?.sessionId === "string" ? data.sessionId : "";
})();
check("a real host session starts", sessionId !== "", `id=${sessionId || "none"}`);

if (sessionId) {
	const hosted = modelsFrom(await call({ command: "listModels", sessionId }));
	check("the host answers with models", hosted.length > 0, `models=${hosted.length}`);

	const directoryPrints = new Map(
		directory.map((model) => [`${model.provider}/${model.id}`, model]),
	);
	const hostedPrints = new Map(hosted.map((model) => [`${model.provider}/${model.id}`, model]));

	const onlyDirectory = [...directoryPrints.keys()].filter((key) => !hostedPrints.has(key));
	const onlyHosted = [...hostedPrints.keys()].filter((key) => !directoryPrints.has(key));
	check(
		"both paths list the same models",
		onlyDirectory.length === 0 && onlyHosted.length === 0,
		onlyDirectory.length === 0 && onlyHosted.length === 0
			? `models=${hostedPrints.size}`
			: `serverOnly=[${onlyDirectory.slice(0, 3).join(",")}] hostOnly=[${onlyHosted.slice(0, 3).join(",")}]`,
	);

	/*
	 * The comparison that matters. The mapper defect left both lists identical
	 * while every effort list on the server's side was empty, so comparing names
	 * alone would have called that agreement.
	 */
	const differing: string[] = [];
	for (const [key, hostedModel] of hostedPrints) {
		const directoryModel = directoryPrints.get(key);
		if (!directoryModel) continue;
		if (fingerprint(directoryModel) !== fingerprint(hostedModel)) {
			differing.push(
				`${key}\n      server: ${fingerprint(directoryModel)}\n      host:   ${fingerprint(hostedModel)}`,
			);
		}
	}
	check(
		"both paths describe every model identically",
		differing.length === 0,
		differing.length === 0
			? `compared=${hostedPrints.size}`
			: `differing=${differing.length}\n    ${differing.slice(0, 2).join("\n    ")}`,
	);
}

socket.close();
await server.stop();

console.log("");
if (failures.length > 0) {
	console.log(`FAIL  ${failures.length} check(s): ${failures.join("; ")}`);
	process.exitCode = 1;
} else {
	console.log("PASS  the server and the host agree about every model they both describe");
}
