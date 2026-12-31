import fs from "node:fs";
import { lstat, mkdtemp, readdir, readlink, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SyncMarketplaceSchema } from "@mica/protocol";
import type { ParsedSource } from "pi-claude-marketplace/extensions/pi-claude-marketplace/domain/source.ts";
import {
	DEFAULT_GIT_OPS,
	type GitOps,
} from "pi-claude-marketplace/extensions/pi-claude-marketplace/orchestrators/marketplace/shared.ts";
import { updateMarketplace } from "pi-claude-marketplace/extensions/pi-claude-marketplace/orchestrators/marketplace/update.ts";
import { createPluginUpdateOperations } from "pi-claude-marketplace/extensions/pi-claude-marketplace/orchestrators/plugin/update-flow.ts";
import { locationsFor } from "pi-claude-marketplace/extensions/pi-claude-marketplace/persistence/locations.ts";
import { loadState } from "pi-claude-marketplace/extensions/pi-claude-marketplace/persistence/state-io.ts";
import { buildAuthCallbacks } from "pi-claude-marketplace/extensions/pi-claude-marketplace/platform/git-auth-callbacks.ts";
import {
	createCredentialOps,
	NODE_CREDENTIAL_SPAWN,
} from "pi-claude-marketplace/extensions/pi-claude-marketplace/platform/git-credential.ts";
import { createCompletionCache } from "pi-claude-marketplace/extensions/pi-claude-marketplace/shared/completion-cache.ts";

function statPath(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
}

async function checkPath(
	path: string,
	recursive = false,
	checkout?: string,
	cloneStores: readonly string[] = [],
): Promise<void> {
	const stat = await statPath(path);
	if (!stat) return;
	if (stat.isSymbolicLink() && checkout) {
		const link = await readlink(path);
		if (!isAbsolute(link) && inWorkingTree(checkout, resolve(dirname(path), link))) {
			const root = await realpath(checkout);
			const target = await realpath(`${dirname(path)}${sep}${link}`);
			if (inWorkingTree(root, target)) return;
		}
	}
	if (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) {
		throw new Error("Unsafe marketplace write path");
	}
	if (recursive && stat.isDirectory()) {
		if (
			cloneStores.includes(dirname(path)) &&
			(await statPath(join(path, ".git")))?.isDirectory() &&
			(await statPath(join(path, ".git", "HEAD")))?.isFile()
		) {
			checkout = path;
		}
		for (const name of await readdir(path)) {
			await checkPath(join(path, name), true, name === ".git" ? undefined : checkout, cloneStores);
		}
	}
}

function inside(root: string, path: string): boolean {
	const part = relative(root, path);
	return (
		isAbsolute(path) &&
		resolve(path) === path &&
		part !== ".." &&
		!part.startsWith(`..${sep}`) &&
		!isAbsolute(part)
	);
}

function inWorkingTree(root: string, path: string): boolean {
	return path !== root && inside(root, path) && !relative(root, path).split(sep).includes(".git");
}

const require = createRequire(
	import.meta.resolve("pi-claude-marketplace/extensions/pi-claude-marketplace/platform/git.ts"),
);

async function fetchCatalog(opts: Parameters<GitOps["fetch"]>[0], host: string): Promise<void> {
	type Request = { url: string; fetchOptions?: Record<string, unknown> };
	const http = require("isomorphic-git/http/node") as { request(input: Request): Promise<unknown> };
	const { fetch } = require("isomorphic-git") as {
		fetch(
			options: {
				fs: typeof fs;
				http: typeof http;
				dir: string;
				remote?: string;
				ref?: string;
			} & Partial<ReturnType<typeof buildAuthCallbacks>>,
		): Promise<unknown>;
	};
	const signal = AbortSignal.timeout(120_000);
	await fetch({
		fs,
		dir: opts.dir,
		remote: opts.remote,
		ref: opts.ref,
		...(opts.auth && buildAuthCallbacks(opts.auth)),
		http: {
			request(input) {
				const url = URL.parse(input.url);
				// Check the effective destination after Git resolves its local configuration.
				if (url?.protocol !== "https:" || url.host !== host || url.username || url.password) {
					throw new Error("Unexpected marketplace fetch destination");
				}
				return http.request({
					...input,
					url: url.href,
					fetchOptions: { ...input.fetchOptions, maxRedirects: 0, signal },
				});
			},
		},
	});
}

const noPluginCredentials = {
	fill: async () => null,
	approve: async () => {},
	reject: async () => {},
};

async function checkWritePaths(locations: ReturnType<typeof locationsFor>) {
	// Docker points the configured Pi agent directory at persistent storage.
	await checkPath(
		locations.scope === "user" ? await realpath(locations.scopeRoot) : locations.scopeRoot,
	);
	// The entire extension tree includes temporary files and cross-plugin cleanup destinations.
	await checkPath(locations.extensionRoot, true, undefined, [
		locations.sourcesDir,
		locations.pluginClonesDir,
	]);
	await checkPath(locations.agentsDir, true);
	for (const file of [
		locations.mcpJsonPath,
		locations.configJsonPath,
		locations.configLocalJsonPath,
	]) {
		await checkPath(file);
	}
}

const disableDeviceFlow = async (): Promise<never> => {
	throw new Error("Interactive authentication is disabled");
};
const deviceFlowHttp = { requestCode: disableDeviceFlow, pollToken: disableDeviceFlow };

async function runWithCredentials(neutral: string) {
	const credentialOps = createCredentialOps({
		timeoutMs: 5_000,
		spawn: (command, args, options) => {
			const env: NodeJS.ProcessEnv = { ...options.env, GIT_DIR: join(neutral, "no-repository") };
			delete env.GIT_COMMON_DIR;
			const spawnOptions = { ...options, env, cwd: neutral };
			return NODE_CREDENTIAL_SPAWN(command, args, spawnOptions);
		},
	});

	const { target } = SyncMarketplaceSchema.parse({
		command: "syncMarketplace",
		target: JSON.parse(process.argv[2] ?? "null"),
	});
	if (target.type === "due") throw new Error("Expected a concrete target");
	const directory = process.argv[4];
	if (!directory || !isAbsolute(directory))
		throw new Error("Expected an absolute working directory");
	// Start Bun outside the project so its config cannot preload code into the updater.
	process.chdir(directory);
	const cwd = process.cwd();
	const scope = target.scope === "global" ? "user" : "project";
	const locations = locationsFor(scope, cwd);
	await checkWritePaths(locations);
	const record = (await loadState(locations.extensionRoot)).marketplaces[target.marketplace];
	if (!record) throw new Error("Marketplace is not registered");
	const source = record.source as ParsedSource;
	const clone =
		source.kind === "path" ? undefined : await locations.sourceCloneDir(target.marketplace);
	if (clone !== undefined) {
		if (record.marketplaceRoot !== clone || !inside(clone, record.manifestPath)) {
			throw new Error("Unsafe recorded marketplace path");
		}
	} else if (!inside(record.marketplaceRoot, record.manifestPath)) {
		throw new Error("Unsafe recorded marketplace manifest path");
	}
	for (const plugin of Object.values(record.plugins)) {
		const source = plugin.resolvedSource;
		if (!inside(locations.pluginClonesDir, source) && !inside(record.marketplaceRoot, source)) {
			throw new Error("Unsafe recorded plugin path");
		}
	}
	let failed = false;
	const ctx = {
		ui: {
			notify(_message: string, severity?: "info" | "warning" | "error") {
				failed ||= severity === "error";
			},
		},
	};
	const pi = { getAllTools: () => [] };
	const completionCache = createCompletionCache();
	// Persist resources for future sessions without touching any live hook router.
	const { updatePlugins, pluginUpdate } = createPluginUpdateOperations(
		{
			readAndCachePluginHooks: async () => {},
			removePluginConfigFromCache: () => {},
			rebuildRoutingTables: () => {},
		},
		completionCache,
	);
	const refreshGitOps: GitOps = {
		...DEFAULT_GIT_OPS,
		async fetch(opts) {
			const host =
				source.kind === "github"
					? "github.com"
					: source.kind === "url" && URL.parse(source.url)?.host;
			if (
				!host ||
				opts.dir !== clone ||
				opts.remote !== "origin" ||
				(opts.auth && opts.auth.host !== host)
			) {
				throw new Error("Unexpected marketplace fetch");
			}
			await fetchCatalog(opts, host);
		},
		async checkout(opts) {
			await DEFAULT_GIT_OPS.checkout(opts);
			await checkWritePaths(locations);
		},
	};
	if (target.type === "catalog" || clone !== undefined) {
		await updateMarketplace({
			ctx,
			pi,
			cwd,
			scope,
			completionCache,
			name: target.marketplace,
			credentialOps,
			deviceFlowHttp,
			gitOps: refreshGitOps,
			// The upstream cascade reads the merged scope config and only updates installed plugins.
			pluginUpdate:
				target.type === "catalog" && process.argv[3] === "auto"
					? async (...args) => {
							await checkWritePaths(locations);
							const outcome = await pluginUpdate(...args);
							failed ||= outcome.partition === "failed";
							return outcome;
						}
					: undefined,
		});
	}
	if (target.type === "plugin" && !failed) {
		// The direct flow replays the marketplace sync before updating the plugin.
		const skipRefresh = async ({ dir }: { dir: string }) => {
			if (dir !== clone) throw new Error("Unexpected marketplace checkout");
		};
		const gitOps: GitOps | undefined =
			clone === undefined
				? undefined
				: {
						...DEFAULT_GIT_OPS,
						fetch: skipRefresh,
						forceUpdateRef: skipRefresh,
						checkout: skipRefresh,
					};
		await updatePlugins({
			ctx,
			pi,
			cwd,
			scope,
			// Upstream's separate plugin mirrors do not use the bounded catalog transport.
			credentialOps: noPluginCredentials,
			deviceFlowHttp,
			...(gitOps && { gitOps }),
			target: { kind: "plugin", marketplace: target.marketplace, plugin: target.plugin },
		});
	}
	if (failed) process.exitCode = 1;
}

async function run() {
	const neutral = await mkdtemp(join(tmpdir(), "mica-marketplace-"));
	try {
		await runWithCredentials(neutral);
	} finally {
		await rm(neutral, { recursive: true, force: true });
	}
}

await run().catch(() => {
	process.exitCode = 1;
});
