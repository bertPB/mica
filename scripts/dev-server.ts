/**
 * Dev server for working on the UI.
 *
 * Boots the mica server against scratch directories under `.spike-scratch/dev/`.
 * Pair with `bun run --cwd packages/ui dev`, whose UI connects directly to this server.
 *
 * Scratch-only by design: it never touches the real base Pi agent directory or sessions.
 *
 * Run: bun run dev:server
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime } from "../packages/agent-host/node_modules/@earendil-works/pi-coding-agent";
import { BUN_IN_REPOSITORY } from "../packages/agent-host/src/bun-command.ts";
import { offeredModels } from "../packages/agent-host/src/models.ts";
import { DeviceAuthStore } from "../packages/server/src/auth/device-store.ts";
import { createMicaServer, deviceAuthDbPath } from "../packages/server/src/server.ts";
import { devStatesProvider, writeScriptedAgent } from "./dev-states.ts";

const REPO_ROOT = dirname(import.meta.dir);
/**
 * The model a scratch session starts on.
 *
 * A Codex subscription model, so a dev session costs the same as a real one and
 * nothing here depends on a provider the user has not authenticated.
 */
const MODEL = "openai-codex/gpt-6-luna";

const PI_AGENT_DIR = join(homedir(), ".pi", "agent");
const SCRATCH = join(REPO_ROOT, ".spike-scratch", "dev");
const AGENT_DIR = SCRATCH;
const WORK_DIR = join(SCRATCH, "work");
const RUN_DIR = join(SCRATCH, "run");
const PORT = Number(process.env.MICA_SERVER_PORT ?? 30_141);
/**
 * Bind address, loopback unless asked otherwise.
 *
 * Set `MICA_SERVER_HOST=0.0.0.0` when the dev server runs inside a
 * container and a browser on another machine reaches it through an ssh tunnel
 * to the container's address. Loopback would not be reachable there. The
 * container is the boundary, so binding wide inside it exposes nothing new.
 */
const HOSTNAME = process.env.MICA_SERVER_HOST ?? "127.0.0.1";
/** Kept in step with `packages/ui/vite.config.ts`, which reads the same variable. */
const UI_PORT = Number(process.env.MICA_UI_PORT ?? 30_142);

mkdirSync(AGENT_DIR, { recursive: true });
mkdirSync(WORK_DIR, { recursive: true });
writeScriptedAgent(WORK_DIR);
mkdirSync(RUN_DIR, { recursive: true });

const server = await createMicaServer({
	port: PORT,
	hostname: HOSTNAME,
	/*
	 * Base Pi's real agent directory, because that is where `auth.json` lives
	 * and a host with no credentials cannot run a turn. Transcripts still go to
	 * scratch through `sessionsRoot`, so a dev session writes nothing into the
	 * real session store.
	 */
	agentDir: PI_AGENT_DIR,
	marketplaceSyncDisabled: true,
	sessionsRoot: join(SCRATCH, "sessions"),
	/* Every host also loads the scripted `dev/states` model; see `dev-states.ts`. */
	hostCommand: [
		...BUN_IN_REPOSITORY,
		join(REPO_ROOT, "packages", "agent-host", "src", "main.ts"),
		"--extension",
		join(import.meta.dir, "dev-states.ts"),
	],
	/* The server's own list, which the new-session picker reads, offers it too. */
	catalogFactory: async () => {
		const runtime = await ModelRuntime.create({
			authPath: join(PI_AGENT_DIR, "auth.json"),
			modelsPath: join(PI_AGENT_DIR, "models.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		runtime.registerNativeProvider(devStatesProvider);
		return {
			getAvailable: (signal) => offeredModels(runtime, signal),
			refresh: async (signal) => {
				await runtime.refresh(signal ? { allowNetwork: false, signal } : { allowNetwork: false });
			},
		};
	},
	/*
	 * Your real history, listed and never written.
	 *
	 * New sessions still land in scratch, so nothing of yours is touched. Without
	 * this the sidebar would be empty here and there would be no way to see that
	 * older conversations still read correctly. Base Pi's root, not omp's: the omp
	 * conversations were imported into it, so reading both would list each twice.
	 */
	extraRoots: [join(homedir(), ".pi", "agent", "sessions")],
	serverStateDir: SCRATCH,
	runDir: RUN_DIR,
	/*
	 * The vite dev server is a different origin to this one, so the control channel
	 * would refuse it. Production serves the UI itself and needs no entry here.
	 */
	allowedOrigins: [`http://localhost:${UI_PORT}`, `http://127.0.0.1:${UI_PORT}`],
	model: MODEL,
	authDbPath: deviceAuthDbPath(AGENT_DIR),
	maxHosts: 2,
	maxSessionsPerHost: 8,
	/*
	 * Keep a record, because a stall in the browser is otherwise invisible.
	 *
	 * Twice now a session has stopped part way with nothing in the log to say
	 * where, and each time the only way to find out was to build a separate
	 * server with diagnostics on. This is that, permanently, in the one place
	 * being driven by hand.
	 */
	diagnostics: {
		level: "info",
		enabled: (level) => level !== "debug",
		log: (level, event, fields) =>
			console.error(`[${level}] ${event} ${JSON.stringify(fields ?? {})}`),
		debug: () => undefined,
		info: (event, fields) => console.error(`[info] ${event} ${JSON.stringify(fields ?? {})}`),
		warn: (event, fields) => console.error(`[warn] ${event} ${JSON.stringify(fields ?? {})}`),
		error: (event, fields) => console.error(`[error] ${event} ${JSON.stringify(fields ?? {})}`),
	},
});

/* A link that pairs on open, so a scripted or fresh browser skips the form. */
const auth = new DeviceAuthStore(deviceAuthDbPath(AGENT_DIR));
const { code } = auth.createPairingCode();
auth.close();
const serverUrl = `http://${HOSTNAME === "0.0.0.0" ? "127.0.0.1" : HOSTNAME}:${PORT}`;

console.log(`server:   ${server.url}`);
console.log(`work dir: ${WORK_DIR}`);
console.log("now run: bun run --cwd packages/ui dev");
console.log(
	`pair:     http://localhost:${UI_PORT}/#pair=${code}&server=${encodeURIComponent(serverUrl)} (one use, five minutes)`,
);
console.log("states:   pick the dev/states model and send `help` for scripted UI states");

const shutdown = async () => {
	console.log("\nshutting down...");
	await server.stop();
	process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
