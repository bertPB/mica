export type UiServeArgs = {
	hostname: string;
	port: number;
	open: boolean;
	quiet: boolean;
	help: boolean;
	version: boolean;
};

export class UiServeArgError extends Error {}

function valueFor(argv: readonly string[], index: number, flag: string): string {
	const value = argv[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new UiServeArgError(`${flag} needs a value`);
	}
	return value;
}

function portFrom(raw: string): number {
	if (!/^\d+$/.test(raw)) {
		throw new UiServeArgError(`--port must be a whole number, got ${raw}`);
	}
	const port = Number(raw);
	if (port > 65_535) {
		throw new UiServeArgError(`--port must be between 0 and 65535, got ${raw}`);
	}
	return port;
}

export function parseUiServeArgs(argv: readonly string[]): UiServeArgs {
	const parsed: UiServeArgs = {
		hostname: "127.0.0.1",
		port: 30_142,
		open: false,
		quiet: false,
		help: false,
		version: false,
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
				parsed.open = true;
				break;
			case "--quiet":
				parsed.quiet = true;
				break;
			case "--host":
			case "--hostname":
				parsed.hostname = valueFor(argv, index, arg);
				index += 1;
				break;
			case "--port":
				parsed.port = portFrom(valueFor(argv, index, "--port"));
				index += 1;
				break;
			default:
				throw new UiServeArgError(`unknown argument: ${arg}`);
		}
	}

	return parsed;
}

export const UI_SERVE_HELP = `mica-ui — serve the mica web UI

Usage
  mica-ui [options]

Options
  --host <addr>          Address to bind. Default 127.0.0.1.
  --hostname <addr>      Alias for --host.
  --port <n>             Port to listen on. 0 picks a free port. Default 30142.
  --open                 Open the UI in the default browser.
  --quiet                Print only the URL and any errors.
  -h, --help             Show this help.
  -v, --version          Show the version.
`;
