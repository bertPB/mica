import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type ClientCommand,
	type MarketplaceInventory,
	MarketplaceNameSchema,
	type MarketplacePlugin,
	type MarketplaceRecord,
	type MarketplaceSyncResult,
	MicaError,
	type SettingScope,
} from "@mica/protocol";
import { z } from "zod";
import { requireDirectory } from "../sessions/git-exec.ts";
import { REPOSITORY_NOT_TRUSTED } from "../sessions/project-trust.ts";

const text = z.string().optional();
const names = z.array(z.string());
const table = <T extends z.ZodType>(value: T) => z.record(z.string(), value).optional();
const install = z.object({
	version: z.string(),
	enabled: z.boolean().optional(),
	installedAt: text,
	updatedAt: text,
	resolvedSha: text,
	resources: z
		.object({
			skills: names.optional(),
			prompts: names.optional(),
			agents: names.optional(),
			mcpServers: names.optional(),
			hooks: names.optional(),
		})
		.optional(),
	hookEntries: z.array(z.object({ event: z.string(), matcher: text })).optional(),
	compatibility: z.object({ unsupported: names.optional() }).optional(),
});
const stateFile = "pi-claude-marketplace/state.json";
const marketplace = z.object({
	source: z.union([z.string(), z.object({ raw: text })]).optional(),
	lastUpdatedAt: text,
	plugins: table(install),
});
const stateSchema = z.object({
	schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
	marketplaces: table(marketplace),
});
const configSchema = z.object({
	schemaVersion: z.literal(1).optional(),
	marketplaces: table(z.object({ source: z.string() })),
	plugins: table(z.object({ enabled: z.boolean().optional() })),
});
const catalogSchema = z.object({
	name: z.string(),
	plugins: z.array(z.object({ name: z.string(), version: text })),
});

const maxJsonBytes = 2 * 1024 * 1024;

function within(root: string, file: string): boolean {
	const path = relative(root, file);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

async function readJson<T>(
	root: string,
	file: string,
	schema: z.ZodType<T>,
): Promise<T | undefined> {
	try {
		let path = await realpath(root);
		if (!within(root, file)) throw new Error("Unexpected inventory path");
		for (const part of relative(root, file).split(sep)) {
			path = join(path, part);
			if ((await lstat(path)).isSymbolicLink()) throw new Error("Unexpected inventory symlink");
		}
		const handle = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = await handle.stat();
			if (!stat.isFile() || stat.size > maxJsonBytes)
				throw new Error("Invalid inventory file size or type");
			const bytes = Buffer.alloc(stat.size + 1);
			let length = 0;
			while (length < bytes.length) {
				const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
				if (!bytesRead) break;
				length += bytesRead;
			}
			if (length > stat.size) throw new Error("Inventory file grew during read");
			return schema.parse(JSON.parse(bytes.toString("utf8", 0, length).replace(/^\uFEFF/, "")));
		} finally {
			await handle.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function sourceLabel(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	if (/^[\w.-]+\/[\w.-]+(?:#[\w./-]+)?$/.test(raw)) return raw;
	if (raw === "." || raw === ".." || (/^(?:\/|\.{1,2}\/|~\/)/.test(raw) && !/[:@?#]/.test(raw)))
		return raw;
	try {
		return new URL(raw).hostname || undefined;
	} catch {
		return undefined;
	}
}

// Bun also accepts non-SemVer forms such as partial versions and leading zeroes.
const strictSemver =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][a-zA-Z0-9-]*))*)?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/;

function newerVersion(
	installed: string | undefined,
	cached: string | undefined,
): string | undefined {
	if (!installed || !cached || !strictSemver.test(installed) || !strictSemver.test(cached)) return;
	try {
		if (Bun.semver.order(cached, installed) > 0) return cached;
	} catch {
		return undefined;
	}
}

async function readCatalog(root: string, directory: string, name: string) {
	if (!MarketplaceNameSchema.safeParse(name).success) return;
	const file = join(
		directory,
		"pi-claude-marketplace",
		"sources",
		name,
		".claude-plugin",
		"marketplace.json",
	);
	const catalog = await readJson(root, file, catalogSchema);
	if (catalog && catalog.name !== name) throw new Error("Catalog name mismatch");
	return catalog;
}

export async function getMarketplaceInventory(
	agentDir: string,
	cwd?: string,
): Promise<MarketplaceInventory> {
	const roots: [SettingScope, string, string][] = [["global", agentDir, agentDir]];
	if (cwd !== undefined) {
		const project = await requireDirectory(cwd);
		roots.push(["project", project, join(project, ".pi")]);
	}
	const result: MarketplaceInventory = { marketplaces: [], problems: [] };
	const globalSources = new Map<string, string>();
	for (const [scope, root, directory] of roots) {
		const read = async <T>(file: string, schema: z.ZodType<T>) => {
			try {
				return await readJson(root, join(directory, file), schema);
			} catch {
				result.problems.push({
					scope,
					message: `Could not read ${file}: invalid or inaccessible marketplace data.`,
				});
				return null;
			}
		};
		const [state, config, local] = await Promise.all([
			read(stateFile, stateSchema),
			read("claude-plugins.json", configSchema),
			read("claude-plugins.local.json", configSchema),
		]);
		const declarations = { ...config?.marketplaces, ...local?.marketplaces };
		if (state === null) {
			result.unreadableScopes ??= [];
			result.unreadableScopes.push(scope);
		}
		const records = new Map<string, MarketplaceRecord>();
		const group = (name: string) => {
			let row = records.get(name);
			if (!row) {
				row = { name, scope, plugins: [] };
				records.set(name, row);
			}
			return row;
		};
		for (const name of Object.keys(declarations)) group(name);
		for (const [name, recorded] of Object.entries(state?.marketplaces ?? {})) {
			const row = group(name);
			row.registered = true;
			row.source = sourceLabel(
				typeof recorded.source === "string" ? recorded.source : recorded.source?.raw,
			);
			row.checkedAt = recorded.lastUpdatedAt;
			const catalog = await readCatalog(root, directory, name).catch(() => {
				result.problems.push({ scope, message: "Could not read a cached marketplace catalog." });
			});
			const cached = new Map(catalog?.plugins.map((plugin) => [plugin.name, plugin]));
			for (const [name, plugin] of Object.entries(recorded.plugins ?? {})) {
				const entry = cached.get(name);
				const rowPlugin: MarketplacePlugin = {
					name,
					installed: true,
					version: plugin.version,
					enabled: plugin.enabled ?? true,
					installedAt: plugin.installedAt,
					updatedAt: plugin.updatedAt,
					revision: plugin.resolvedSha,
					catalogVersion: newerVersion(plugin.version, entry?.version),
					unsupported: plugin.compatibility?.unsupported,
				};
				if (plugin.resources || plugin.hookEntries) {
					rowPlugin.resources = {
						skills: plugin.resources?.skills ?? [],
						commands: plugin.resources?.prompts ?? [],
						agents: plugin.resources?.agents ?? [],
						mcpServers: plugin.resources?.mcpServers ?? [],
						hooks:
							plugin.hookEntries?.map(({ event, matcher }) =>
								matcher ? `${event} (${matcher})` : event,
							) ?? [],
						hookDetailsUnavailable: !plugin.hookEntries && !!plugin.resources?.hooks?.length,
					};
				}
				row.plugins.push(rowPlugin);
			}
		}
		for (const ref of Object.keys({ ...config?.plugins, ...local?.plugins })) {
			const parts = ref.split("@");
			const [name, market] = parts;
			if (parts.length !== 2 || !name || !market) {
				result.problems.push({
					scope,
					message: "Ignoring an invalid configured marketplace plugin reference.",
				});
				continue;
			}
			const row = group(market);
			if (!row.plugins.some((plugin) => plugin.name === name)) {
				row.plugins.push({ name, installed: state === null ? undefined : false });
			}
		}
		for (const row of records.values()) {
			row.source =
				row.source ??
				sourceLabel(
					Object.hasOwn(declarations, row.name) ? declarations[row.name]?.source : undefined,
				) ??
				globalSources.get(row.name);
			if (scope === "global" && row.source) globalSources.set(row.name, row.source);
			result.marketplaces.push(row);
		}
	}
	return result;
}

type SyncTarget = Extract<ClientCommand, { command: "syncMarketplace" }>["target"];
type ConcreteTarget = Exclude<SyncTarget, { type: "due" }>;
const day = 24 * 60 * 60 * 1000;

async function runUpdater(
	agentDir: string,
	cwd: string,
	target: ConcreteTarget,
	automatic: boolean,
) {
	const worker = Bun.resolveSync("@mica/agent-host/marketplace-worker", import.meta.dir);
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"--no-install",
			worker,
			JSON.stringify(target),
			automatic ? "auto" : "manual",
			cwd,
		],
		{
			cwd: dirname(worker),
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, GIT_TERMINAL_PROMPT: "0" },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		},
	);
	return (await child.exited) === 0;
}

async function syncMarketplaceWith(
	agentDir: string,
	command: { cwd?: string; target: SyncTarget },
	projectTrusted: (cwd: string) => Promise<boolean>,
	pending: Map<string, Promise<void>>,
	failedChecks: Map<string, number>,
): Promise<MarketplaceSyncResult> {
	const { target } = command;
	const cwd = command.cwd === undefined ? undefined : await requireDirectory(command.cwd);
	agentDir = resolve(agentDir);
	const trusted = cwd !== undefined && (await projectTrusted(cwd));
	if (target.type !== "due" && target.scope === "project" && cwd !== undefined && !trusted)
		throw new MicaError("invalid_state", REPOSITORY_NOT_TRUSTED);
	const scopes: SettingScope[] =
		target.type !== "due" ? [target.scope] : trusted ? ["global", "project"] : ["global"];
	const results = await Promise.all(
		scopes.map((scope) => syncScope(agentDir, cwd, scope, target, pending, failedChecks)),
	);
	return {
		inventory: await getMarketplaceInventory(agentDir, cwd),
		problems: results.flatMap((result) => result.problems),
		changedPlugins: results.some((result) => result.changedPlugins),
	};
}

async function syncScope(
	agentDir: string,
	cwd: string | undefined,
	scope: SettingScope,
	target: SyncTarget,
	pending: Map<string, Promise<void>>,
	failedChecks: Map<string, number>,
) {
	const problems: MarketplaceSyncResult["problems"] = [];
	const fail = (message: string) => problems.push({ scope, message });
	let changedPlugins = false;
	const root = scope === "project" ? cwd : agentDir;
	if (root === undefined) {
		fail("A project directory is required to sync this marketplace.");
		return { problems, changedPlugins };
	}
	const directory = scope === "project" ? join(root, ".pi") : root;
	const key = await realpath(directory).catch(() => directory);
	const path = join(directory, stateFile);
	const readState = () => readJson(root, path, stateSchema);
	const work = (pending.get(key) ?? Promise.resolve()).then(async () => {
		try {
			const before = await readState();
			const records = before?.marketplaces ?? {};
			const automatic = target.type === "due";
			const targets: ConcreteTarget[] = automatic
				? Object.keys(records).map((marketplace) => ({ type: "catalog", scope, marketplace }))
				: [target];
			for (const item of targets) {
				const record = Object.hasOwn(records, item.marketplace)
					? records[item.marketplace]
					: undefined;
				if (
					!record ||
					(item.type === "plugin" && !Object.hasOwn(record.plugins ?? {}, item.plugin))
				) {
					fail("The requested marketplace or installed plugin was not found.");
					continue;
				}
				const attemptKey = JSON.stringify([key, item.marketplace]);
				const syncError = "Could not sync the marketplace.";
				if (item.type === "catalog") {
					const now = Date.now();
					for (const [id, at] of failedChecks) if (now - at >= day) failedChecks.delete(id);
					if (automatic && failedChecks.has(attemptKey)) {
						fail(syncError);
						continue;
					}
					if (automatic && now - (Date.parse(record.lastUpdatedAt ?? "") || 0) < day) continue;
					if (
						!MarketplaceNameSchema.safeParse(item.marketplace).success ||
						(automatic &&
							Object.keys(record.plugins ?? {}).some(
								(name) => !MarketplaceNameSchema.safeParse(name).success,
							))
					) {
						fail("The marketplace contains an invalid name.");
						continue;
					}
				}
				if (await runUpdater(agentDir, root, item, automatic).catch(() => false)) {
					failedChecks.delete(attemptKey);
				} else if (item.type === "catalog") {
					failedChecks.set(attemptKey, Date.now());
					fail(syncError);
				} else {
					fail("Could not update the installed plugin.");
				}
			}
			const installed = (state: typeof before) =>
				Object.fromEntries(
					Object.entries(state?.marketplaces ?? {}).flatMap(([name, row]) =>
						row.plugins && Object.keys(row.plugins).length ? [[name, row.plugins]] : [],
					),
				);
			changedPlugins = !isDeepStrictEqual(installed(before), installed(await readState()));
		} catch {
			fail("Could not read marketplace data for synchronization.");
		}
	});
	pending.set(key, work);
	try {
		await work;
	} finally {
		if (pending.get(key) === work) pending.delete(key);
	}
	return { problems, changedPlugins };
}

export function createMarketplaceSync(
	agentDir: string,
	projectTrusted: (cwd: string) => Promise<boolean>,
) {
	const pending = new Map<string, Promise<void>>();
	const failedChecks = new Map<string, number>();
	const inFlight = new Set<Promise<MarketplaceSyncResult>>();
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const sync = async (command: { cwd?: string; target: SyncTarget }) => {
		if (stopped) throw new Error("Marketplace sync is stopping.");
		const job = syncMarketplaceWith(agentDir, command, projectTrusted, pending, failedChecks);
		inFlight.add(job);
		try {
			return await job;
		} finally {
			inFlight.delete(job);
		}
	};
	const sweep = async () => {
		await sync({ target: { type: "due" } }).catch(() => undefined);
		if (!stopped) timer = setTimeout(sweep, day).unref();
	};
	return {
		sync,
		start: () => {
			if (!stopped) void sweep();
		},
		stop: async () => {
			stopped = true;
			clearTimeout(timer);
			await Promise.allSettled(inFlight);
		},
	};
}
