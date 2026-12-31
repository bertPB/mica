import { type BundledExtensionOptions, createHostRuntime } from "./host.ts";
import { type HostSocketServer, serveHost } from "./socket-server.ts";

const importsDoneMs = performance.now();
const { user, system } = process.cpuUsage();
const importsCpuMs = (user + system) / 1_000;

for (const name of ["PI_CODING_AGENT_DIR", "PI_CONFIG_FILES", "PI_PROFILE", "OMP_PROFILE"])
	delete process.env[name];

const USAGE =
	"Usage: mica-host --cwd <path> --agent-dir <path> --socket <path> [--extension <path>]... [--verbose] [--no-subagents] [--no-mcp]";
const SHUTDOWN_FORCE_EXIT_MS = 2_000;

export type HostCliOptions = {
	cwd: string;
	agentDir: string;
	/** Transcript root, when it is not below the agent directory. */
	sessionsRoot: string | undefined;
	socket: string;
	verbose: boolean;
	/** Which bundled extensions to load. Each is on unless its flag turns it off. */
	extensions: BundledExtensionOptions;
	/** Extension files loaded into every session, beside the bundled ones. */
	extensionPaths: string[];
};

function valueFor(argv: string[], index: number, option: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) throw new Error(`${option} needs a value`);
	return value;
}

export function parseHostArgs(argv: string[]): HostCliOptions {
	let cwd: string | undefined;
	let agentDir: string | undefined;
	let sessionsRoot: string | undefined;
	let socket: string | undefined;
	const extensionPaths: string[] = [];
	let verbose = false;
	let subagents = true;
	let mcp = true;
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index];
		switch (argument) {
			case "--cwd":
				cwd = valueFor(argv, index, "--cwd");
				index += 1;
				break;
			case "--agent-dir":
				agentDir = valueFor(argv, index, "--agent-dir");
				index += 1;
				break;
			case "--sessions-root":
				sessionsRoot = valueFor(argv, index, "--sessions-root");
				index += 1;
				break;
			case "--socket":
				socket = valueFor(argv, index, "--socket");
				index += 1;
				break;
			case "--extension":
				extensionPaths.push(valueFor(argv, index, "--extension"));
				index += 1;
				break;
			case "--verbose":
				verbose = true;
				break;
			case "--no-subagents":
				subagents = false;
				break;
			case "--no-mcp":
				mcp = false;
				break;
			default:
				throw new Error(`unknown option ${argument}`);
		}
	}
	if (cwd === undefined || agentDir === undefined || socket === undefined) {
		throw new Error("--cwd, --agent-dir, and --socket are required");
	}
	return {
		cwd,
		agentDir,
		sessionsRoot,
		socket,
		verbose,
		extensions: { subagents, mcp },
		extensionPaths,
	};
}

export async function runHost(argv: string[] = process.argv.slice(2)): Promise<void> {
	let options: HostCliOptions;
	try {
		options = parseHostArgs(argv);
	} catch {
		console.error(USAGE);
		process.exitCode = 2;
		return;
	}

	let server: HostSocketServer | undefined;
	let runtime: Awaited<ReturnType<typeof createHostRuntime>> | undefined;
	let shutdownPromise: Promise<void> | undefined;
	let forceExitTimer: ReturnType<typeof setTimeout> | undefined;
	let ready = false;
	let signalRequested = false;
	const stopped = Promise.withResolvers<void>();

	const shutdown = (): Promise<void> => {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = (async () => {
			if (options.verbose) console.log("mica-host shutting down");
			forceExitTimer = setTimeout(() => {
				process.exitCode = 1;
				process.exit(1);
			}, SHUTDOWN_FORCE_EXIT_MS);
			if (server) await server.shutdown();
			else await runtime?.shutdown();
			if (forceExitTimer !== undefined) clearTimeout(forceExitTimer);
			process.nextTick(() => process.exit(process.exitCode ?? 0));
		})().catch((error: unknown) => {
			console.error(
				`mica-host shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
			);
			process.exitCode = 1;
			process.exit(1);
		});
		return shutdownPromise;
	};

	const onSignal = (): void => {
		signalRequested = true;
		if (ready) void shutdown().then(stopped.resolve, stopped.reject);
	};
	process.once("SIGTERM", onSignal);
	process.once("SIGINT", onSignal);
	try {
		runtime = await createHostRuntime({
			cwd: options.cwd,
			agentDir: options.agentDir,
			extensions: options.extensions,
			...(options.sessionsRoot !== undefined ? { sessionsRoot: options.sessionsRoot } : {}),
			...(options.extensionPaths.length > 0
				? { resourceLoaderOptions: { additionalExtensionPaths: options.extensionPaths } }
				: {}),
		});
		if (!signalRequested) {
			server = await serveHost({
				runtime,
				socketPath: options.socket,
				startup: {
					processStartMs: 0,
					importsDoneMs,
					importsCpuMs,
					runtimeCreatedMs: performance.now(),
				},
			});
		}
		ready = true;
		if (signalRequested) void shutdown().then(stopped.resolve, stopped.reject);
		await stopped.promise;
	} catch (error) {
		console.error(`mica-host failed: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
		await shutdown();
	} finally {
		process.removeListener("SIGTERM", onSignal);
		process.removeListener("SIGINT", onSignal);
	}
}

if (import.meta.main) await runHost();
