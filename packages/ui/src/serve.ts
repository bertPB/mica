#!/usr/bin/env bun
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	parseUiServeArgs,
	UI_SERVE_HELP,
	UiServeArgError,
	type UiServeArgs,
} from "./serve-args.ts";
import { serveStaticAsset } from "./static-assets.ts";

const VERSION = "0.0.0";
const DEFAULT_UI_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

type UiListener = {
	port: number;
	stop: () => Promise<void>;
};

type UiStartOptions = {
	hostname: string;
	port: number;
	fetch: (request: Request) => Promise<Response>;
};

export type UiCommandDependencies = {
	uiRoot: string;
	start: (options: UiStartOptions) => UiListener;
	open: (url: string) => void | Promise<void>;
	stdout: (line: string) => void;
	stderr: (line: string) => void;
};

function urlFor(hostname: string, port: number): string {
	const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
	return `http://${host}:${port}`;
}

/**
 * Return the static UI handler used by Bun.serve and by tests. The API server owns every
 * reserved path, so this handler intentionally reports those paths as ordinary misses.
 */
export function createUiFetchHandler(uiRoot: string): (request: Request) => Promise<Response> {
	return async (request: Request): Promise<Response> => {
		const method = request.method.toUpperCase();
		if (method !== "GET" && method !== "HEAD") {
			return new Response("method not allowed", {
				status: 405,
				headers: { Allow: "GET, HEAD" },
			});
		}

		const asset = await serveStaticAsset(new URL(request.url).pathname, { uiRoot });
		if (!asset) return new Response("not found", { status: 404 });
		if (method === "GET") return asset;

		return new Response(null, {
			status: asset.status,
			statusText: asset.statusText,
			headers: asset.headers,
		});
	};
}

function defaultDependencies(): UiCommandDependencies {
	return {
		uiRoot: DEFAULT_UI_ROOT,
		start: ({ hostname, port, fetch }) => {
			const listener = Bun.serve({ hostname, port, fetch, development: false });
			return {
				port: listener.port ?? port,
				stop: async () => {
					await listener.stop();
				},
			};
		},
		open: async (url) => {
			const opener =
				process.platform === "darwin"
					? "open"
					: process.platform === "win32"
						? "start"
						: "xdg-open";
			await Bun.spawn([opener, url], { stdout: "ignore", stderr: "ignore" }).exited;
		},
		stdout: (line) => console.log(line),
		stderr: (line) => console.error(line),
	};
}
async function hasBuild(uiRoot: string): Promise<boolean> {
	return Bun.file(join(uiRoot, "index.html")).exists();
}

export async function runUiCommand(
	argv: readonly string[],
	dependencies: UiCommandDependencies = defaultDependencies(),
): Promise<number> {
	let args: UiServeArgs;
	try {
		args = parseUiServeArgs(argv);
	} catch (error) {
		if (error instanceof UiServeArgError) {
			dependencies.stderr(`mica-ui: ${error.message}\n\nTry --help.`);
			return 1;
		}
		throw error;
	}

	// These actions must stay independent of the build and never start a listener.
	if (args.help) {
		dependencies.stdout(UI_SERVE_HELP);
		return 0;
	}
	if (args.version) {
		dependencies.stdout(VERSION);
		return 0;
	}

	if (!(await hasBuild(dependencies.uiRoot))) {
		dependencies.stderr(
			`mica-ui: the UI has not been built.\n\n  bun run build\n\nExpected: ${join(dependencies.uiRoot, "index.html")}`,
		);
		return 1;
	}

	const listener = dependencies.start({
		hostname: args.hostname,
		port: args.port,
		fetch: createUiFetchHandler(dependencies.uiRoot),
	});
	const url = urlFor(args.hostname, listener.port);
	dependencies.stdout(url);

	let stopping: Promise<void> | undefined;
	const stop = (): Promise<void> => {
		if (!stopping) stopping = listener.stop();
		return stopping;
	};
	process.once("SIGINT", () => {
		void stop();
	});
	process.once("SIGTERM", () => {
		void stop();
	});

	if (args.open) {
		try {
			await dependencies.open(url);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			dependencies.stderr(`mica-ui: could not open browser: ${message}`);
		}
	}

	return 0;
}

if (import.meta.main) {
	process.exitCode = await runUiCommand(process.argv.slice(2));
}
