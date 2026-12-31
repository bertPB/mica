/**
 * Argument parsing, kept separate so the rules are testable without starting a server.
 *
 * Deliberately small: this is a launcher, not a CLI toolkit, and every flag here has to
 * justify itself against "just edit the config".
 */

export type ServeArgs = {
	port?: number;
	host?: string;
	/** Where the server keeps its own state. Defaults to `~/.mica/server`. */
	stateDir?: string;
	/** Base Pi's agent directory for hosts and sessions. Defaults to `~/.pi/agent`. */
	piAgentDir?: string;
	/** Where the host stores sessions. Defaults to `<pi-agent-dir>/sessions`. */
	sessionsRoot?: string;
	/**
	 * How many project hosts may run at once.
	 *
	 * The ceiling on projects with live sessions in parallel: past it, attaching is
	 * refused rather than queued.
	 */
	maxHosts?: number;
	/**
	 * How many sessions one project host may hold at once.
	 *
	 * The ceiling is per project directory, since one host owns all of that directory's
	 * live sessions.
	 */
	maxSessionsPerHost?: number;
	idleMinutes?: number;
	viewerGraceMinutes?: number;
	/** Extra origins allowed to open the control channel. */
	allowedOrigins: string[];
	open: boolean;
	help: boolean;
	version: boolean;
	/** Suppress everything except errors and the URL. */
	quiet: boolean;
	/**
	 * Do not start server-side terminals.
	 *
	 * Terminal support is enabled by default because the shell runs on the agent host.
	 */
	noTerminal: boolean;
};

export class ArgError extends Error {}

/**
 * Read a flag's value, rejecting a missing one.
 *
 * `--port` with nothing after it must not silently become `--host`, which is what
 * happens when the next argument is taken without checking it is not itself a flag.
 */
function valueFor(argv: readonly string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new ArgError(`${flag} needs a value`);
	}
	return value;
}

/** Not `parseInt`: "8080abc" and "80.5" must be errors, not silently truncated. */
function wholeNumber(raw: string, flag: string): number {
	if (!/^\d+$/.test(raw)) throw new ArgError(`${flag} must be a whole number, got ${raw}`);
	return Number(raw);
}

function portFrom(raw: string): number {
	const port = wholeNumber(raw, "--port");
	if (port > 65_535) throw new ArgError(`--port must be between 0 and 65535, got ${raw}`);
	return port;
}

function capacityFrom(raw: string, flag: string): number {
	const value = wholeNumber(raw, flag);
	// Zero would make every session refuse to attach, which reads as a broken install.
	if (value < 1) throw new ArgError(`${flag} must be at least 1`);
	return value;
}

export type ServeArgsOptions = {
	allowOpen: boolean;
};

export function parseServeArgs(argv: readonly string[], options: ServeArgsOptions): ServeArgs {
	const parsed: ServeArgs = {
		allowedOrigins: [],
		open: false,
		help: false,
		version: false,
		quiet: false,
		noTerminal: false,
	};

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		switch (arg) {
			case "--help":
			case "-h":
				parsed.help = true;
				break;
			case "--version":
			case "-v":
				parsed.version = true;
				break;
			case "--open":
				if (!options.allowOpen) throw new ArgError("--open is only supported by mica");
				parsed.open = true;
				break;
			case "--quiet":
				parsed.quiet = true;
				break;
			case "--no-terminal":
				parsed.noTerminal = true;
				break;
			case "--port":
				parsed.port = portFrom(valueFor(argv, index, "--port"));
				index += 1;
				break;
			case "--host":
				parsed.host = valueFor(argv, index, "--host");
				index += 1;
				break;
			case "--state-dir":
			// `--agent-dir` is what this was called while the server still shared omp's
			// directory. Undocumented now, and accepted so a launcher that was not
			// updated keeps working rather than dying on an unknown argument.
			case "--agent-dir":
				parsed.stateDir = valueFor(argv, index, arg);
				index += 1;
				break;
			case "--pi-agent-dir":
				parsed.piAgentDir = valueFor(argv, index, "--pi-agent-dir");
				index += 1;
				break;
			case "--sessions-root":
				parsed.sessionsRoot = valueFor(argv, index, "--sessions-root");
				index += 1;
				break;
			case "--idle-timeout": {
				const minutes = wholeNumber(valueFor(argv, index, "--idle-timeout"), "--idle-timeout");
				if (minutes < 0) throw new ArgError("--idle-timeout cannot be negative");
				parsed.idleMinutes = minutes;
				index += 1;
				break;
			}

			case "--viewer-grace": {
				const minutes = wholeNumber(valueFor(argv, index, "--viewer-grace"), "--viewer-grace");
				if (minutes < 0) throw new ArgError("--viewer-grace cannot be negative");
				parsed.viewerGraceMinutes = minutes;
				index += 1;
				break;
			}

			case "--max-hosts":
				parsed.maxHosts = capacityFrom(valueFor(argv, index, "--max-hosts"), "--max-hosts");
				index += 1;
				break;
			case "--max-sessions-per-host":
				parsed.maxSessionsPerHost = capacityFrom(
					valueFor(argv, index, "--max-sessions-per-host"),
					"--max-sessions-per-host",
				);
				index += 1;
				break;
			case "--allow-origin":
				parsed.allowedOrigins.push(valueFor(argv, index, "--allow-origin"));
				index += 1;
				break;
			default:
				throw new ArgError(`unknown argument: ${arg}`);
		}
	}

	return parsed;
}

export const HELP = `mica — a web UI for the base Pi coding agent

Usage
  mica [options]

Options
  --port <n>             Port to listen on. 0 picks a free one. Default 30141.
  --host <addr>          Address to bind. Default 127.0.0.1.
  --state-dir <path>     Where the server keeps its own state: preferences, paired
                         devices, usage and browser profiles. Default: ~/.mica/server.
  --pi-agent-dir <path>  Base Pi agent directory for hosts and sessions. Default: ~/.pi/agent.
  --sessions-root <path> Where hosts keep sessions. Default: <pi-agent-dir>/sessions.
  --idle-timeout <min>   Stop a quiet session after this many minutes, freeing its host
                         slot. Reopening loses nothing because history is on disk.
                         Default 15. 0 disables only the idle timer.
  --viewer-grace <min>   Stop a quiet session this long after the last viewer leaves.
                         Default 10. 0 disables only the viewer grace timer.
  --max-hosts <n>        How many project hosts may run at once. Default 6. At the cap,
                         stop the least recently used idle host to make room. Refuse
                         another host only if none can be stopped.
  --max-sessions-per-host <n>
                         How many live sessions one project host may hold. Default 16.
  --allow-origin <url>   Also allow this origin to connect. Repeatable.
  --open                 Open a browser once the server is up.
  --quiet                Print only the URL and any errors.
  --no-terminal          Disable the server-side terminal pane.
  -h, --help             Show this.
  -v, --version          Show the version.
Binding
  Loopback by default. --host 0.0.0.0 exposes the API to your network, and any
  browser origin you reach it through must be passed with --allow-origin or the
  connection is refused.
`;
