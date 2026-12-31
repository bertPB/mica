/**
 * Does the server's session store read what base Pi writes in the host?
 *
 * Two halves. The first runs a turn on a real host and reads its transcript back.
 * The second holds the line on transcripts written by omp, which begin with a
 * title line that base Pi's own loader rejects.
 *
 * Needs one authenticated provider, because the first half runs a real turn.
 * Run: bun run scripts/verify-store-reads-host-writes.ts
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClientCommand, ServerFrame } from "../packages/protocol/src/index.ts";
import { DeviceAuthStore } from "../packages/server/src/auth/device-store.ts";
import { createMicaServer, deviceAuthDbPath } from "../packages/server/src/server.ts";
import { deleteSessionFiles } from "../packages/server/src/sessions/delete.ts";
import { SessionStore } from "../packages/server/src/sessions/store.ts";

const REPO_ROOT = dirname(import.meta.dir);
const SCRATCH = join(REPO_ROOT, ".spike-scratch", "store-reads");
const WORK_DIR = join(SCRATCH, "work");
const SESSIONS_ROOT = join(SCRATCH, "sessions");
/** Cheap and fast. This check cares that a turn happened, not what it said. */
const MODEL = "openai-codex/gpt-6.1-sol";

rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(WORK_DIR, { recursive: true });

const failures: string[] = [];
function check(label: string, ok: boolean, detail: string): void {
	if (!ok) failures.push(label);
	console.log(`${ok ? "pass" : "FAIL"}  ${label}  ${detail}`);
}

const authDbPath = deviceAuthDbPath(SCRATCH);
const server = await createMicaServer({
	port: 0,
	agentDir: join(homedir(), ".pi", "agent"),
	sessionsRoot: SESSIONS_ROOT,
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
pairSocket.send(JSON.stringify({ kind: "pair", code: code.code, deviceName: "store-reads" }));
const credential = await paired.promise;
pairSocket.close();

const socket = await connect();
const replies = new Map<string, (frame: ServerFrame) => void>();
const authenticated = Promise.withResolvers<void>();
const turnEnded = Promise.withResolvers<void>();
socket.addEventListener("message", (message) => {
	const frame: ServerFrame = JSON.parse(typeof message.data === "string" ? message.data : "");
	if (frame.kind === "authenticated") {
		authenticated.resolve();
		return;
	}
	if (frame.kind === "session-event" && frame.event.type === "agent.end") {
		turnEnded.resolve();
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
	const id = `sr-${counter}`;
	const settled = Promise.withResolvers<ServerFrame>();
	replies.set(id, settled.resolve);
	socket.send(JSON.stringify({ id, payload }));
	const timer = Promise.withResolvers<never>();
	const handle = setTimeout(
		() => timer.reject(new Error(`${payload.command} never answered in 120s`)),
		120_000,
	);
	try {
		return await Promise.race([settled.promise, timer.promise]);
	} finally {
		clearTimeout(handle);
	}
}

function resultData(frame: ServerFrame): Record<string, unknown> | undefined {
	if (frame.kind !== "result") return undefined;
	const data = frame.data;
	if (data === null || typeof data !== "object") return undefined;
	return data as Record<string, unknown>;
}

const [provider, modelId] = MODEL.split("/", 2) as [string, string];

// ---------------------------------------------------------------------------
// One: a transcript this host wrote, read back through the store.
// ---------------------------------------------------------------------------

const created = resultData(await call({ command: "newSession", cwd: WORK_DIR }));
const sessionId = typeof created?.sessionId === "string" ? created.sessionId : "";
const sessionPath = typeof created?.sessionPath === "string" ? created.sessionPath : "";
check("a real host session starts", sessionId !== "", `id=${sessionId || "none"}`);

if (sessionId) {
	await call({ command: "subscribe", sessionId });
	await call({ command: "setModel", sessionId, provider, modelId });
	await call({ command: "prompt", sessionId, text: "Reply with the single word: recorded." });
	await turnEnded.promise;

	const hosted = resultData(await call({ command: "getMessages", sessionId }));
	const hostedCount = Array.isArray(hosted?.messages) ? hosted.messages.length : 0;
	check("the host recorded the turn", hostedCount > 0, `messages=${hostedCount}`);

	const state = resultData(await call({ command: "getState", sessionId }));
	const liveModel = (() => {
		const model = state?.model;
		if (model === null || typeof model !== "object") return "none";
		const record = model as Record<string, unknown>;
		return `${String(record.provider)}/${String(record.id)}`;
	})();
	check("the host reports the model it ran", liveModel === MODEL, `model=${liveModel}`);

	/*
	 * Unsubscribe rather than close. There is no close command: a session is
	 * detached by leaving it, and the disk read below is exactly what a client
	 * sees when it comes back to one.
	 */
	await call({ command: "unsubscribe", sessionId });

	/*
	 * Read from disk with no child attached, which is the sidebar's path and the
	 * path a reopened session takes.
	 */
	const store = new SessionStore({ sessionsRoot: SESSIONS_ROOT });
	const path = sessionPath || (await store.find(sessionId))?.path || "";
	check("the store finds the session on disk", path !== "", `path=${path ? "found" : "none"}`);

	if (path) {
		const history = await store.readHistory(path);
		check(
			"the store reads every message the host wrote",
			history.messages.length === hostedCount && history.skipped === 0,
			`store=${history.messages.length} host=${hostedCount} skipped=${history.skipped}`,
		);

		const summary = await store.findByPath(path);
		check(
			"the listing counts and sizes the session truthfully",
			summary?.messageCount === hostedCount && (summary?.sizeBytes ?? 0) > 0,
			`count=${summary?.messageCount ?? "none"} size=${summary?.sizeBytes ?? "none"}`,
		);

		const persisted = await store.readPersistedModel(path);
		const persistedLabel = persisted ? `${persisted.provider}/${persisted.id}` : "null";
		check(
			"a reopened session knows which model it used",
			persistedLabel === MODEL,
			`persisted=${persistedLabel} expected=${MODEL}`,
		);

		const changes = await store.readModelChanges(path);
		check(
			"the store reads the model switches on disk",
			changes.length > 0,
			`changes=${changes.length}`,
		);
	}
}

// ---------------------------------------------------------------------------
// Two: a transcript omp wrote. 1703 of these exist in a real store, and they
// must keep reading after the loader is replaced.
// ---------------------------------------------------------------------------

const ompProject = join(SESSIONS_ROOT, "-legacy-omp-project");
mkdirSync(ompProject, { recursive: true });
const ompPath = join(
	ompProject,
	"2026-08-30T17-00-12-071Z_01a05000-0000-4000-8000-000000000001.jsonl",
);
/*
 * The shape a real omp transcript has: a padded title line first, which base
 * Pi's own loader rejects because it wants the header first, then omp's
 * `model_change` carrying a `provider/id` selector string rather than separate
 * fields.
 */
writeFileSync(
	ompPath,
	[
		JSON.stringify({
			type: "title",
			v: 1,
			title: "an older conversation",
			updatedAt: "2026-08-30T17:00:12.071Z",
			pad: " ".repeat(64),
		}),
		JSON.stringify({
			type: "session",
			version: 3,
			id: "01a05000-0000-4000-8000-000000000001",
			timestamp: "2026-08-30T17:00:12.071Z",
			cwd: WORK_DIR,
		}),
		JSON.stringify({
			type: "model_change",
			id: "aaaaaaaa",
			parentId: null,
			timestamp: "2026-08-30T17:00:12.072Z",
			model: "openai-codex/gpt-5.6-luna",
		}),
		JSON.stringify({
			type: "message",
			id: "bbbbbbbb",
			parentId: "aaaaaaaa",
			timestamp: "2026-08-30T17:00:12.073Z",
			message: { role: "user", content: "what did we decide?" },
		}),
		JSON.stringify({
			type: "message",
			id: "cccccccc",
			parentId: "bbbbbbbb",
			timestamp: "2026-08-30T17:00:12.074Z",
			message: {
				role: "assistant",
				provider: "openai-codex",
				model: "gpt-5.6-luna",
				content: [{ type: "text", text: "to keep reading your old sessions." }],
			},
		}),
		"",
	].join("\n"),
);

const legacyStore = new SessionStore({ sessionsRoot: SESSIONS_ROOT });
const legacyHistory = await legacyStore.readHistory(ompPath);
check(
	"an omp transcript still reads past its title line",
	legacyHistory.messages.length === 2,
	`messages=${legacyHistory.messages.length} skipped=${legacyHistory.skipped}`,
);

const legacyModel = await legacyStore.readPersistedModel(ompPath);
const legacyLabel = legacyModel ? `${legacyModel.provider}/${legacyModel.id}` : "null";
check(
	"an omp transcript still reports its model",
	legacyLabel === "openai-codex/gpt-5.6-luna",
	`persisted=${legacyLabel}`,
);

const legacySummary = await legacyStore.findByPath(ompPath);
check(
	"an omp transcript is listed with its title",
	legacySummary?.title === "an older conversation",
	`title=${JSON.stringify(legacySummary?.title)}`,
);

// ---------------------------------------------------------------------------
// Three: an omp transcript whose image lives in the blob directory. 139 of the
// 1705 transcripts on this machine hold one. This passes today, because omp's
// loader resolves the reference, and it is here to keep passing once that
// loader is gone. Base Pi has no resolver and would hand the reference string
// to the browser as image data.
// ---------------------------------------------------------------------------

const blobsDir = join(SCRATCH, "blobs");
mkdirSync(blobsDir, { recursive: true });
/** A one-pixel PNG, so the bytes are a real image rather than a placeholder. */
const imageBytes = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);
const imageHash = new Bun.SHA256().update(imageBytes).digest("hex");
writeFileSync(join(blobsDir, imageHash), imageBytes);

const blobPath = join(
	ompProject,
	"2026-08-30T18-00-00-000Z_01a05000-0000-4000-8000-000000000002.jsonl",
);
writeFileSync(
	blobPath,
	[
		JSON.stringify({
			type: "session",
			version: 3,
			id: "01a05000-0000-4000-8000-000000000002",
			timestamp: "2026-08-30T18:00:00.000Z",
			cwd: WORK_DIR,
		}),
		JSON.stringify({
			type: "message",
			id: "dddddddd",
			parentId: null,
			timestamp: "2026-08-30T18:00:00.001Z",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "look at this" },
					{ type: "image", mimeType: "image/png", data: `blob:sha256:${imageHash}` },
				],
			},
		}),
		"",
	].join("\n"),
);

const blobStore = new SessionStore({ sessionsRoot: SESSIONS_ROOT, blobsDir });
const blobHistory = await blobStore.readHistory(blobPath);
const imagePart = blobHistory.messages
	.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
	.find((part) => part.type === "image");
const imageData = imagePart && "data" in imagePart ? imagePart.data : undefined;
check(
	"an image held in omp's blob directory reads back as image bytes",
	typeof imageData === "string" &&
		!imageData.startsWith("blob:sha256:") &&
		imageData === imageBytes.toString("base64"),
	typeof imageData === "string"
		? imageData.startsWith("blob:sha256:")
			? "still a reference, not the image"
			: `inlined ${imageData.length} base64 chars`
		: "no image part found",
);

// ---------------------------------------------------------------------------
// Four: a title base Pi can actually write. omp rewrote a fixed 256-byte slot
// in place; base Pi appends a `session_info` entry and reads the newest one.
// Renaming has to keep working after the move, so the listing must read a name
// from there rather than only from omp's first line.
// ---------------------------------------------------------------------------

const namedPath = join(
	ompProject,
	"2026-09-03T09-00-00-000Z_01a05000-0000-4000-8000-000000000003.jsonl",
);
writeFileSync(
	namedPath,
	[
		JSON.stringify({
			type: "session",
			version: 3,
			id: "01a05000-0000-4000-8000-000000000003",
			timestamp: "2026-09-03T09:00:00.000Z",
			cwd: WORK_DIR,
		}),
		JSON.stringify({
			type: "message",
			id: "eeeeeeee",
			parentId: null,
			timestamp: "2026-09-03T09:00:00.001Z",
			message: { role: "user", content: "name this one" },
		}),
		JSON.stringify({
			type: "session_info",
			id: "ffffffff",
			parentId: "eeeeeeee",
			timestamp: "2026-09-03T09:00:00.002Z",
			name: "renamed through base Pi",
		}),
		"",
	].join("\n"),
);

const namedSummary = await legacyStore.findByPath(namedPath);
check(
	"a session named the way base Pi names one is listed with that name",
	namedSummary?.title === "renamed through base Pi",
	`title=${JSON.stringify(namedSummary?.title)}`,
);

// ---------------------------------------------------------------------------
// Five: two roots. The host writes under base Pi's directory while 1705
// conversations from before the move sit under omp's. Listing only one of them
// would make the rest vanish from the sidebar while still sitting on disk,
// which is the worst failure available here: it looks like data loss and is
// indistinguishable from it until someone checks the filesystem.
// ---------------------------------------------------------------------------

const ompRoot = join(SCRATCH, "omp-sessions");
const ompRootProject = join(ompRoot, "-older-project");
mkdirSync(ompRootProject, { recursive: true });
const olderPath = join(
	ompRootProject,
	"2026-07-01T12-00-00-000Z_01a04000-0000-4000-8000-000000000004.jsonl",
);
writeFileSync(
	olderPath,
	[
		JSON.stringify({
			type: "title",
			v: 1,
			title: "from before the move",
			updatedAt: "2026-07-01T12:00:00.000Z",
			pad: " ".repeat(64),
		}),
		JSON.stringify({
			type: "session",
			version: 3,
			id: "01a04000-0000-4000-8000-000000000004",
			timestamp: "2026-07-01T12:00:00.000Z",
			cwd: WORK_DIR,
		}),
		JSON.stringify({
			type: "message",
			id: "11111111",
			parentId: null,
			timestamp: "2026-07-01T12:00:00.001Z",
			message: { role: "user", content: "an older conversation" },
		}),
		"",
	].join("\n"),
);

const bothRoots = new SessionStore({ sessionsRoot: SESSIONS_ROOT, extraRoots: [ompRoot] });
const listed = await bothRoots.list();
const paths = new Set(listed.sessions.map((entry) => entry.path));
check(
	"sessions from both roots are listed together",
	paths.has(olderPath) && paths.has(ompPath),
	`sessions=${listed.sessions.length} older=${paths.has(olderPath)} current=${paths.has(ompPath)}`,
);

const olderSummary = listed.sessions.find((entry) => entry.path === olderPath);
check(
	"a session from the read-only root is listed in full",
	olderSummary?.title === "from before the move" && olderSummary?.messageCount === 1,
	`title=${JSON.stringify(olderSummary?.title)} count=${olderSummary?.messageCount ?? "none"}`,
);

/*
 * The read-only half of the promise. Only `sessionsRoot` is writable, and
 * `deleteSessionFiles` refuses anything outside it, so a delete aimed at an old
 * session fails loudly instead of removing a file from a store we only read.
 */
const refused = await (async () => {
	try {
		await deleteSessionFiles(SESSIONS_ROOT, { path: olderPath });
		return "deleted it";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
})();
check(
	"deleting a session in the read-only root is refused",
	refused.includes("outside the sessions root") && existsSync(olderPath),
	`${refused.slice(0, 60)}${existsSync(olderPath) ? "" : " and the file is gone"}`,
);

// ---------------------------------------------------------------------------
// Six: continuing a conversation from before the move. The host cannot open
// omp's file, so it is copied into the writable root first, keeping its id so
// nothing has to learn a new one. The original must come out unchanged, and the
// conversation must still be listed once rather than twice.
// ---------------------------------------------------------------------------

const originalBefore = readFileSync(olderPath, "utf8");
const continued = await bothRoots.importForContinuation(olderPath);
check(
	"a conversation from before the move is copied into the writable root",
	bothRoots.isWritable(continued) && continued !== olderPath,
	`copy=${continued.startsWith(SESSIONS_ROOT) ? "in the writable root" : continued}`,
);
check(
	"the original is left exactly as it was",
	readFileSync(olderPath, "utf8") === originalBefore,
	originalBefore.length === readFileSync(olderPath, "utf8").length ? "unchanged" : "REWRITTEN",
);
const copyText = readFileSync(continued, "utf8");
check(
	"the copy starts at the header base Pi requires",
	copyText.startsWith('{"type":"session"'),
	`first line begins ${JSON.stringify(copyText.slice(0, 22))}`,
);
const relisted = await bothRoots.list();
const sameId = relisted.sessions.filter((entry) => entry.id === olderSummary?.id);
check(
	"the conversation is still listed once, as the copy",
	sameId.length === 1 && sameId[0]?.path === continued,
	`listed=${sameId.length} path=${sameId[0]?.path === continued ? "the copy" : "the original"}`,
);
check(
	"the copy keeps the name the original had",
	sameId[0]?.title === "from before the move",
	`title=${JSON.stringify(sameId[0]?.title)}`,
);

socket.close();
await server.stop();

console.log("");
if (failures.length > 0) {
	console.log(`FAIL  ${failures.length} check(s): ${failures.join("; ")}`);
	process.exitCode = 1;
} else {
	console.log("PASS  the store reads what the host writes, and still reads what omp wrote");
}
