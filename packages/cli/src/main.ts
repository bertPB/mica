#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createMicaServer, deviceAuthDbPath } from "@mica/server";
import { DeviceAuthStore } from "@mica/server/auth";
import { serveStaticAsset } from "@mica/ui/static-assets";
import { ArgError, HELP, parseServeArgs } from "./args.ts";
import { UI_ROOT, VERSION } from "./installation.ts";
import {
	agentDirFor,
	browserUrlFor,
	buildServerOptions,
	diagnosticLoggerFor,
	formatPairingNotice,
	serverStateDirFor,
	startBootstrapPairing,
} from "./server-main.ts";
import { NEEDS_A_PERSON, portForAccount, startProblem, systemdNotifier } from "./service.ts";

export { browserUrlFor } from "./server-main.ts";

/**
 * The `mica` binary.
 *
 * Starts the base Pi agent host server and serves the built UI from the same origin,
 * so one process is the whole application. The dev scripts stay pointed at scratch
 * directories, so development never touches real state.
 */

function fail(message: string): never {
	console.error(`mica: ${message}`);
	process.exit(1);
}
if (import.meta.main) {
	const args = (() => {
		try {
			return parseServeArgs(process.argv.slice(2), { allowOpen: true });
		} catch (error) {
			if (error instanceof ArgError) fail(`${error.message}\n\nTry --help.`);
			throw error;
		}
	})();

	if (args.help) {
		console.log(HELP);
		process.exit(0);
	}
	if (args.version) {
		console.log(VERSION);
		process.exit(0);
	}

	const say = (message: string): void => {
		if (!args.quiet) console.error(message);
	};

	const bindHost = args.host ?? "127.0.0.1";
	/*
	 * A browser URL only exists for local binds. Refuse before checking the build or starting
	 * the agent host so `--open` never starts a server that cannot be opened safely from this command.
	 */
	if (args.open && browserUrlFor(bindHost, 0) === undefined) {
		fail(
			`--open cannot choose a browser URL for --host ${bindHost}. ` +
				"Use a TLS proxy URL manually instead.",
		);
	}

	/*
	 * Refuse rather than serve nothing. Without the built UI this would start, answer the API,
	 * and hand the browser a 404 — which reads as "mica is broken" rather than "run the
	 * build".
	 */
	if (!existsSync(join(UI_ROOT, "index.html"))) {
		fail(
			`the UI has not been built.\n\n  bun run build\n\nExpected: ${join(UI_ROOT, "index.html")}`,
		);
	}
	const notify = await systemdNotifier();
	if (notify) args.port ??= portForAccount(process.getuid?.() ?? 0);
	const serverStateDir = serverStateDirFor(args.stateDir);
	const agentDir = agentDirFor(args.piAgentDir);
	const sessionsRoot = args.sessionsRoot ?? join(agentDir, "sessions");

	let pairingCode: { code: string; expiresAt: number } | undefined;
	if (args.open) {
		const authStore = new DeviceAuthStore(deviceAuthDbPath(serverStateDir));
		try {
			pairingCode = authStore.createPairingCode();
		} finally {
			authStore.close();
		}
	}
	const diagnostics = diagnosticLoggerFor(args);

	const server = await createMicaServer(
		buildServerOptions(args, {
			onNotice: (message) => console.error(`mica: ${message}`),
			serveUiAsset: (pathname) => serveStaticAsset(pathname, { uiRoot: UI_ROOT }),
			log: (message) => say(message),
			diagnostics,
		}),
	).catch(async (error) => {
		if (!notify) throw error;
		console.error(error);
		const problem = await startProblem(error, args.port ?? 0);
		if (problem) await notify(`--status=${problem}`);
		process.exit(problem ? NEEDS_A_PERSON : 1);
	});
	await notify?.("--ready", `--status=${browserUrlFor(bindHost, server.port) ?? server.url}`);

	/*
	 * The URL goes to stdout on its own line, so it can be piped or captured. Everything
	 * else is stderr, which is what makes `--quiet` a real mode rather than a suggestion.
	 */
	console.log(server.url);

	say(`  sessions:  ${sessionsRoot}`);
	say(`  host agent dir: ${agentDir}`);
	say(`  state dir:     ${serverStateDir}`);
	// What a service prints is kept in a log.
	const stopBootstrapPairing =
		args.open || notify ? undefined : startBootstrapPairing(serverStateDir, say);
	if (args.host && args.host !== "127.0.0.1" && args.host !== "localhost") {
		say(
			`\n  Bound to ${args.host}, so the API is reachable from your network. Browser\n` +
				"  origins other than this server's own must be passed with --allow-origin.",
		);
	}
	say(
		"\n  Settings changes rewrite settings.json. A one-time .mica-backup is written\n" +
			"  beside an existing file before the first change.",
	);

	if (args.open) {
		const browserUrl = browserUrlFor(bindHost, server.port);
		if (!browserUrl || !pairingCode) {
			await server.stop();
			fail("unable to create a browser pairing URL; use a TLS proxy URL manually.");
		}
		say(
			`\n  ${formatPairingNotice(pairingCode.code, pairingCode.expiresAt).replace("\n", "\n  ")}`,
		);
		const opener =
			process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
		Bun.spawn([opener, `${browserUrl}/#pair=${pairingCode.code}`], {
			stdout: "ignore",
			stderr: "ignore",
		}).exited.catch(() => undefined);
	}

	const shutdown = async (): Promise<void> => {
		say("\nshutting down...");
		stopBootstrapPairing?.();
		await server.stop();
		process.exit(0);
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}
