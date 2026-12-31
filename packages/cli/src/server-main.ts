#!/usr/bin/env bun
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	createDiagnosticLogger,
	createFileSink,
	createMicaServer,
	type DiagnosticLogger,
	deviceAuthDbPath,
	fanOut,
	type ServerOptions,
} from "@mica/server";
import { DeviceAuthStore } from "@mica/server/auth";
import { ArgError, parseServeArgs, type ServeArgs } from "./args.ts";

const VERSION = "0.0.0";

/** Repo root, from `packages/cli/src/server-main.ts`. */
export const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..", "..", "..");
export const UI_ROOT = join(ROOT, "packages", "ui", "dist");

export type ServerOptionOverrides = {
	onNotice?: (message: string) => void;
	log?: (message: string) => void;
	serveUiAsset?: (pathname: string) => Promise<Response | undefined>;
	diagnostics?: DiagnosticLogger;
};

/** Resolve the base Pi agent directory used by project hosts. */
export function agentDirFor(agentDir: string | undefined): string {
	return agentDir ?? join(homedir(), ".pi", "agent");
}

/**
 * Resolve where the server keeps its own state.
 *
 * Not `PI_CODING_AGENT_DIR`, which used to be read here: that variable names the
 * agent's directory, and the two are no longer the same place.
 */
export function serverStateDirFor(stateDir: string | undefined): string {
	return stateDir ?? join(homedir(), ".mica", "server");
}
/** Build the structured log sink used by a server process. */
export function diagnosticLoggerFor(args: Pick<ServeArgs, "quiet">): DiagnosticLogger {
	/*
	 * `MICA_LOG_FILE` puts the records somewhere that outlives the container.
	 * Every diagnosis here has come out of these logs, and a deploy replaces the
	 * container and takes them with it — so the fix for one failure destroys the
	 * evidence for the next. Point this at a mounted path and that stops.
	 */
	const path = process.env.MICA_LOG_FILE;
	const toConsole = (line: string): void => console.error(line);
	return createDiagnosticLogger({
		level: args.quiet ? "error" : process.env.MICA_LOG_LEVEL,
		write: path ? fanOut(toConsole, createFileSink(path)) : toConsole,
	});
}

/** Build the common server options used by both launcher commands. */
export function buildServerOptions(
	args: ServeArgs,
	overrides: ServerOptionOverrides = {},
): ServerOptions {
	const agentDir = agentDirFor(args.piAgentDir);
	const serverStateDir = serverStateDirFor(args.stateDir);
	const options: ServerOptions = {
		agentDir,
		serverStateDir,
		// Left absent unless asked for, so the server derives it from the agent dir.
		...(args.sessionsRoot !== undefined ? { sessionsRoot: args.sessionsRoot } : {}),
		terminalsEnabled: !args.noTerminal,
		marketplaceSweepEnabled: true,
		tinyTitlesEnabled: process.env.MICA_TINY_TITLES !== "off",
		authDbPath: deviceAuthDbPath(serverStateDir),
		...(args.maxHosts !== undefined ? { maxHosts: args.maxHosts } : {}),
		...(args.maxSessionsPerHost !== undefined
			? { maxSessionsPerHost: args.maxSessionsPerHost }
			: {}),
		...(args.idleMinutes !== undefined ? { idleTimeoutMs: args.idleMinutes * 60_000 } : {}),
		...(args.viewerGraceMinutes !== undefined
			? { viewerGraceMs: args.viewerGraceMinutes * 60_000 }
			: {}),
		...(args.port !== undefined ? { port: args.port } : {}),
		...(args.host !== undefined ? { hostname: args.host } : {}),
		...(args.allowedOrigins.length > 0 ? { allowedOrigins: args.allowedOrigins } : {}),
		...(overrides.onNotice ? { onNotice: overrides.onNotice } : {}),
		...(overrides.log ? { log: overrides.log } : {}),
		...(overrides.serveUiAsset ? { serveUiAsset: overrides.serveUiAsset } : {}),
		...(overrides.diagnostics ? { diagnostics: overrides.diagnostics } : {}),
	};
	return options;
}

/** Map a server bind address to a browser URL, or refuse non-loopback binds. */
export function browserUrlFor(hostname: string, port: number): string | undefined {
	switch (hostname) {
		case "127.0.0.1":
		case "0.0.0.0":
			return `http://127.0.0.1:${port}`;
		case "localhost":
			return `http://localhost:${port}`;
		case "::1":
		case "::":
			return `http://[::1]:${port}`;
		default:
			return undefined;
	}
}

const SERVER_HELP = `mica-server — API server and device administration

Usage
  mica-server [server options]
  mica-server pair [--state-dir <path>]
  mica-server devices list [--state-dir <path>]
  mica-server devices revoke <device-id> [--state-dir <path>]

Commands
  pair                    Create a one-use pairing code valid for five minutes.
  devices list            List paired devices.
  devices revoke <id>    Revoke a paired device.

Server options
  --port <n>             Port to listen on. 0 picks a free one. Default 30141.
  --host <addr>          Address to bind. Default 127.0.0.1.
  --state-dir <path>     Where the server keeps its own state: preferences, paired
                         devices, usage and browser profiles. Default: ~/.mica/server.
  --pi-agent-dir <path>  Base Pi agent directory for hosts and sessions. Default: ~/.pi/agent.
  --idle-timeout <min>   Stop a quiet session after this many minutes. Default 15.
  --viewer-grace <min>   Stop a session this long after the last viewer. Default 10.
  --max-hosts <n>        How many project hosts may run at once. Default 6.
  --max-sessions-per-host <n>
                         How many live sessions one project host may hold. Default 16.
  --allow-origin <url>   Also allow this browser origin. Repeatable.
  --quiet                Print only the URL and errors.
  --no-terminal          Disable the server-side terminal pane.
  MICA_TINY_TITLES=off
                         Disable local session-title generation.
  -h, --help             Show this.
  -v, --version          Show the version.
`;

function fail(message: string): number {
	console.error(`mica-server: ${message}`);
	return 1;
}

function adminArgs(argv: readonly string[]): { stateDir?: string; help: boolean } {
	let stateDir: string | undefined;
	let help = false;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		switch (arg) {
			case "--state-dir":
			// The former name, still accepted. See args.ts.
			case "--agent-dir": {
				const value = argv[index + 1];
				if (value === undefined || value.startsWith("-"))
					throw new ArgError(`${arg} needs a value`);
				stateDir = value;
				index += 1;
				break;
			}
			case "--help":
			case "-h":
				help = true;
				break;
			default:
				throw new ArgError(`unknown argument: ${arg}`);
		}
	}
	return { stateDir, help };
}

function withAuthStore<T>(stateDir: string | undefined, fn: (store: DeviceAuthStore) => T): T {
	const store = new DeviceAuthStore(deviceAuthDbPath(serverStateDirFor(stateDir)));
	try {
		return fn(store);
	} finally {
		store.close();
	}
}

export function formatPairingCode(code: string): string {
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function formatPairingNotice(code: string, expiresAt: number): string {
	return `pairing code: ${formatPairingCode(code)}\nexpires: ${new Date(expiresAt).toISOString()}`;
}

export function startBootstrapPairing(
	serverStateDir: string,
	say: (message: string) => void,
): () => void {
	const store = new DeviceAuthStore(deviceAuthDbPath(serverStateDir));
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
		store.close();
	};

	if (store.listDevices().length > 0) {
		store.close();
		return () => {};
	}

	const announce = (): void => {
		if (stopped) return;
		if (store.listDevices().length > 0) {
			stop();
			return;
		}
		const pairing = store.createPairingCode();
		say(
			"\n  No device is paired yet, so this code was made automatically.\n" +
				`  ${formatPairingNotice(pairing.code, pairing.expiresAt).replace("\n", "\n  ")}`,
		);
		timer = setTimeout(announce, Math.max(1, pairing.expiresAt - Date.now() + 1));
		timer.unref?.();
	};

	announce();
	return stop;
}

function runPair(argv: readonly string[]): number {
	const { stateDir, help } = adminArgs(argv);
	if (help) {
		console.log("Usage: mica-server pair [--state-dir <path>]");
		return 0;
	}
	const result = withAuthStore(stateDir, (store) => store.createPairingCode());
	console.log(`Pairing code: ${formatPairingCode(result.code)}`);
	console.log(`Expires: ${new Date(result.expiresAt).toISOString()}`);
	return 0;
}

function runDevices(argv: readonly string[]): number {
	const actionIndex = argv.findIndex((arg) => arg === "list" || arg === "revoke");
	if (actionIndex < 0) {
		if (argv.includes("--help") || argv.includes("-h")) {
			console.log("Usage: mica-server devices {list|revoke <device-id>} [--state-dir <path>]");
			return 0;
		}
		throw new ArgError("devices needs list or revoke");
	}
	const action = argv[actionIndex];
	const before = argv.slice(0, actionIndex);
	let deviceId: string | undefined;
	const admin: string[] = [];
	for (let index = actionIndex + 1; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined) throw new ArgError("missing devices argument");
		if (arg === "--state-dir" || arg === "--agent-dir") {
			admin.push(arg);
			const value = argv[index + 1];
			if (value === undefined) throw new ArgError(`${arg} needs a value`);
			admin.push(value);
			index += 1;
		} else if (arg.startsWith("-")) {
			admin.push(arg);
		} else if (deviceId === undefined) {
			deviceId = arg;
		} else {
			throw new ArgError(`unexpected argument: ${arg}`);
		}
	}
	const { stateDir, help } = adminArgs([...before, ...admin]);
	if (help) {
		console.log(
			action === "list"
				? "Usage: mica-server devices list [--state-dir <path>]"
				: "Usage: mica-server devices revoke <device-id> [--state-dir <path>]",
		);
		return 0;
	}
	if (action === "list" && deviceId !== undefined)
		throw new ArgError("devices list does not accept a device id");
	if (action === "revoke" && deviceId === undefined)
		throw new ArgError("devices revoke needs a device id");
	return withAuthStore(stateDir, (store) => {
		if (action === "list") {
			const devices = store.listDevices();
			if (devices.length === 0) {
				console.log("No paired devices.");
				return 0;
			}
			for (const device of devices) {
				console.log(
					`${device.id}\t${device.name}\t${new Date(device.createdAt).toISOString()}\t${device.lastSeenAt === undefined ? "-" : new Date(device.lastSeenAt).toISOString()}`,
				);
			}
			return 0;
		}
		if (store.revokeDevice(deviceId as string)) return 0;
		console.error(`Unknown device: ${deviceId}`);
		return 1;
	});
}

async function runServer(args: ServeArgs): Promise<number> {
	if (args.help) {
		console.log(SERVER_HELP);
		return 0;
	}
	if (args.version) {
		console.log(VERSION);
		return 0;
	}
	const serverStateDir = serverStateDirFor(args.stateDir);
	const agentDir = agentDirFor(args.piAgentDir);
	const sessionsRoot = args.sessionsRoot ?? join(agentDir, "sessions");
	const say = (message: string): void => {
		if (!args.quiet) console.error(message);
	};
	const diagnostics = diagnosticLoggerFor(args);
	try {
		const server = await createMicaServer(
			buildServerOptions(args, {
				onNotice: (message) => console.error(`mica-server: ${message}`),
				log: say,
				diagnostics,
			}),
		);
		console.log(server.url);
		say(`  sessions:      ${sessionsRoot}`);
		say(`  host agent dir: ${agentDir}`);
		say(`  state dir:     ${serverStateDir}`);
		const stopBootstrapPairing = startBootstrapPairing(serverStateDir, say);
		if (args.host && args.host !== "127.0.0.1" && args.host !== "localhost") {
			say(
				`\n  Bound to ${args.host}, so the API is reachable from your network. Browser\n` +
					"  origins other than this server's own must be passed with --allow-origin.",
			);
		}
		const shutdown = async (): Promise<void> => {
			say("\nshutting down...");
			stopBootstrapPairing();
			await server.stop();
			process.exit(0);
		};
		process.on("SIGINT", shutdown);
		process.on("SIGTERM", shutdown);
		return 0;
	} catch (error) {
		return fail(error instanceof Error ? error.message : String(error));
	}
}

export async function runServerCommand(
	argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
	try {
		const pairIndex = argv.indexOf("pair");
		if (pairIndex >= 0) {
			return runPair([...argv.slice(0, pairIndex), ...argv.slice(pairIndex + 1)]);
		}
		const devicesIndex = argv.indexOf("devices");
		if (devicesIndex >= 0) {
			return runDevices([...argv.slice(0, devicesIndex), ...argv.slice(devicesIndex + 1)]);
		}
		if (argv[0] === "server") return runServer(parseServeArgs(argv.slice(1), { allowOpen: false }));
		return runServer(parseServeArgs(argv, { allowOpen: false }));
	} catch (error) {
		if (error instanceof ArgError) return fail(`${error.message}\n\nTry --help.`);
		return fail(error instanceof Error ? error.message : String(error));
	}
}

if (import.meta.main) {
	const exitCode = await runServerCommand();
	if (exitCode !== 0) process.exit(exitCode);
}
