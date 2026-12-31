import { createHash } from "node:crypto";
import { join } from "node:path";
import {
	inspectMcpConfig,
	loadMcpConfig,
	type McpConfigOccurrence,
	mergeServerMaps,
	readConfigFile,
	traceConfigReads,
} from "pi-mcp-adapter/config";

export type Scope = "global" | "project";
export type Definition = Record<string, unknown>;
export type OverridePatch = Record<string, unknown | null>;
export type SourceIdentity = { path: string; projectSelector?: string };
export type ManagedMcpState = {
	links?: Array<{ source: SourceIdentity; names: string[] }>;
	snapshots?: Array<{ id: string; label: string; definitions: Record<string, Definition> }>;
	overrides?: Record<string, OverridePatch>;
};
export type InventoryOccurrence = McpConfigOccurrence & {
	scope: Scope;
	winner: boolean;
	reason: string;
};
export const isRecord = (value: unknown): value is Definition =>
	!!value && typeof value === "object" && !Array.isArray(value);
export function validateManagedState(value: unknown): ManagedMcpState {
	if (!isRecord(value)) throw new Error("Managed MCP state must be an object");
	if (
		value.links !== undefined &&
		(!Array.isArray(value.links) ||
			!value.links.every(
				(l) =>
					isRecord(l) &&
					isRecord(l.source) &&
					typeof l.source.path === "string" &&
					(l.source.projectSelector === undefined ||
						typeof l.source.projectSelector === "string") &&
					Array.isArray(l.names) &&
					l.names.every((n) => typeof n === "string"),
			))
	)
		throw new Error("Invalid MCP links");
	if (
		value.snapshots !== undefined &&
		(!Array.isArray(value.snapshots) ||
			!value.snapshots.every(
				(s) =>
					isRecord(s) &&
					typeof s.id === "string" &&
					typeof s.label === "string" &&
					isRecord(s.definitions) &&
					Object.values(s.definitions).every(isRecord),
			))
	)
		throw new Error("Invalid MCP snapshots");
	if (
		value.overrides !== undefined &&
		(!isRecord(value.overrides) || !Object.values(value.overrides).every(isRecord))
	)
		throw new Error("Invalid MCP overrides");
	return value as ManagedMcpState;
}
/** The servers that are there, or are what they are, because of the folder itself. */
export function projectMcpServers(context: { cwd: string; agentDir: string }) {
	const own = resolveMcpConfig({ ...context, globalOnly: true }).config.mcpServers;
	return Object.entries(resolveMcpConfig(context).config.mcpServers).filter(
		([name, definition]) => !Bun.deepEquals(definition, own[name]),
	);
}

/** With `globalOnly`, nothing from the folder counts, also where global settings import it. */
export function resolveMcpConfig(context: { cwd: string; agentDir: string; globalOnly?: boolean }) {
	const traced = traceConfigReads(() => resolveMcpConfigInner(context));
	const { inputHashes, ...inventory } = traced.value;
	return {
		...inventory,
		revision: createHash("sha256")
			.update(
				JSON.stringify(
					Object.entries({ ...inputHashes, ...traced.inputHashes }).sort(([a], [b]) =>
						a.localeCompare(b),
					),
				),
			)
			.digest("hex"),
	};
}
function resolveMcpConfigInner({
	cwd,
	agentDir,
	globalOnly = false,
}: {
	cwd: string;
	agentDir: string;
	globalOnly?: boolean;
}) {
	if (globalOnly) cwd = agentDir;
	const inspection = inspectMcpConfig(join(agentDir, "mcp.json"), cwd);
	const problems = [...inspection.problems];
	const managedStages: Record<
		Scope,
		{ before: McpConfigOccurrence[]; after: McpConfigOccurrence[] }
	> = { global: { before: [], after: [] }, project: { before: [], after: [] } };
	const occurrences: InventoryOccurrence[] = [];
	const apply = (occurrence: McpConfigOccurrence, scope: Scope) => {
		const item = { ...occurrence, scope, winner: false, reason: "Invalid definition" };
		occurrences.push(item);
		if (!occurrence.definition) return;
		for (const previous of occurrences)
			if (previous.name === item.name) {
				previous.winner = false;
				previous.reason = `Shadowed by ${item.path} (${scope})`;
			}
		item.winner = true;
		item.reason = "Highest precedence definition (fields merge with lower layers)";
	};
	const fallbackLayers = inspection.layers.filter(
		(layer) =>
			(!globalOnly || layer.scope === "global") &&
			(layer.id.startsWith("package:") || layer.id.startsWith("plugin:")),
	);
	for (const layer of fallbackLayers)
		for (const occurrence of layer.occurrences) apply(occurrence, layer.scope);
	for (const scope of ["global", "project"] as const) {
		if (globalOnly && scope === "project") continue;
		const path =
			scope === "global" ? join(agentDir, "settings.json") : join(cwd, ".pi", "settings.json");
		let managed: ManagedMcpState = {};
		try {
			let text: string;
			try {
				text = readConfigFile(path);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") text = "{}";
				else throw error;
			}
			const settings: unknown = JSON.parse(text);
			if (!isRecord(settings)) throw new Error("Settings must be an object");
			if (settings.mica !== undefined && !isRecord(settings.mica))
				throw new Error("mica must be an object");
			if (isRecord(settings.mica) && settings.mica.mcp !== undefined)
				managed = validateManagedState(settings.mica.mcp);
		} catch {
			problems.push({
				kind: "validation",
				path,
				message: "Unable to read valid managed MCP settings",
			});
		}
		for (const link of managed.links ?? []) {
			const matches = [...inspection.layers, ...inspection.candidates]
				.flatMap((l) => l.occurrences)
				.filter(
					(o) =>
						o.path === link.source.path &&
						o.projectSelector === link.source.projectSelector &&
						link.names.includes(o.name),
				);
			if (link.names.some((name) => !matches.some((occurrence) => occurrence.name === name)))
				problems.push({
					kind: "read",
					path: link.source.path,
					message: "Linked MCP source or selected entries are missing",
				});
			for (const occurrence of matches) {
				const linked = {
					...occurrence,
					layer: "managed-link",
					definition: occurrence.definition && {
						...occurrence.definition,
						...(occurrence.enabled === false ||
						(Array.isArray(occurrence.disabledMcpServers) &&
							occurrence.disabledMcpServers.includes(occurrence.name))
							? { disabled: true }
							: {}),
					},
				};
				managedStages[scope].before.push(linked);
				apply(linked, scope);
			}
		}
		for (const snapshot of managed.snapshots ?? [])
			for (const [name, raw] of Object.entries(snapshot.definitions)) {
				const occurrence = { name, raw, definition: raw, path, layer: `snapshot:${snapshot.id}` };
				managedStages[scope].before.push(occurrence);
				apply(occurrence, scope);
			}
		for (const layer of inspection.layers.filter(
			(l) => l.scope === scope && !fallbackLayers.includes(l),
		))
			for (const occurrence of layer.occurrences) apply(occurrence, scope);
		for (const [name, raw] of Object.entries(managed.overrides ?? {})) {
			const occurrence = { name, raw, definition: raw, path, layer: "managed-override" };
			managedStages[scope].after.push(occurrence);
			apply(occurrence, scope);
		}
	}
	let config = inspection.config;
	let stagedServers = config.mcpServers;
	const packageServers: typeof stagedServers = {};
	const pluginServers: typeof stagedServers = {};
	for (const layer of fallbackLayers)
		for (const occurrence of layer.occurrences) {
			if (!occurrence.definition) continue;
			const servers = layer.id.startsWith("plugin:") ? pluginServers : packageServers;
			if (servers === pluginServers && Object.hasOwn(servers, occurrence.name)) continue;
			servers[occurrence.name] = occurrence.definition;
		}
	const fallbackServers = { ...packageServers, ...pluginServers };
	let globalConfig: typeof config | undefined;
	try {
		config = loadMcpConfig(
			join(agentDir, "mcp.json"),
			cwd,
			(problem) => problems.push(problem),
			(config, scope, phase) => {
				if (globalOnly && scope === "project" && globalConfig) return globalConfig;
				let servers = config.mcpServers;
				if (scope === "global" && phase === "before")
					servers = mergeServerMaps(fallbackServers, globalOnly ? {} : servers);
				for (const occurrence of managedStages[scope][phase]) {
					if (!occurrence.definition) continue;
					const definition = { ...occurrence.definition };
					const existing = servers[occurrence.name];
					if (
						phase === "after" &&
						isRecord(definition.oauth) &&
						!definition.command &&
						!definition.socket &&
						(definition.url === undefined || definition.url === existing?.url)
					) {
						definition.oauth = {
							...(isRecord(existing?.oauth) ? existing.oauth : {}),
							...definition.oauth,
						};
					}
					servers = mergeServerMaps(servers, { [occurrence.name]: definition });
					if (phase === "after") {
						const removeNulls = (target: Definition, patch: Definition) => {
							for (const [key, value] of Object.entries(patch)) {
								if (value === null) delete target[key];
								else if (key === "oauth" && isRecord(value) && isRecord(target[key]))
									removeNulls(target[key], value);
							}
						};
						removeNulls(
							servers[occurrence.name] as Definition,
							occurrence.definition as Definition,
						);
					}
				}
				stagedServers = servers;
				const resolved = { ...config, mcpServers: servers };
				if (scope === "global" && phase === "after") globalConfig = resolved;
				return resolved;
			},
		);
		// The adapter merges fallbacks again after stages, which would resurrect removed fields.
		config = globalOnly && globalConfig ? globalConfig : { ...config, mcpServers: stagedServers };
	} catch {
		if (globalOnly) config = { mcpServers: {} };
		problems.push({
			kind: "validation",
			path: join(agentDir, "mcp.json"),
			message: "Unable to resolve native MCP configuration",
		});
	}
	const servers = config.mcpServers;
	const entries = [...new Set(occurrences.map((o) => o.name))].map((name) => {
		const effective = servers[name];
		const all = occurrences.filter((o) => o.name === name);
		const valid =
			effective &&
			(typeof effective.command === "string" ||
				typeof effective.url === "string" ||
				typeof effective.socket === "string");
		return {
			name,
			effective,
			status: !valid ? "invalid" : effective.disabled ? "disabled" : "ok",
			occurrences: all,
		};
	});
	return {
		config,
		entries,
		problems,
		candidates: inspection.candidates,
		inputHashes: inspection.inputHashes,
	};
}
export type McpInventory = ReturnType<typeof resolveMcpConfig>;
export function redactMcpInventory<T>(value: T): T {
	const visit = (input: unknown, key = ""): unknown => {
		if (
			["env", "environment", "headers", "http_headers", "env_http_headers"].includes(key) &&
			isRecord(input)
		)
			return Object.fromEntries(Object.keys(input).map((k) => [k, { present: true }]));
		if (["bearerToken", "clientSecret"].includes(key)) return { present: true };
		if (
			typeof input === "string" &&
			(/url$/i.test(key) || /^[a-z][a-z0-9+.-]*:\/\//i.test(input))
		) {
			try {
				const url = new URL(input);
				url.username = "";
				url.password = "";
				url.search = "";
				return url.toString();
			} catch {
				return "[invalid URL]";
			}
		}
		if (Array.isArray(input)) return input.map((v) => visit(v));
		if (isRecord(input))
			return Object.fromEntries(Object.entries(input).map(([k, v]) => [k, visit(v, k)]));
		return input;
	};
	const result = visit(value) as T;
	if (isRecord(result) && Array.isArray(result.problems))
		(result as Definition).problems = result.problems.map((p) =>
			isRecord(p)
				? {
						...p,
						message:
							p.kind === "size-limit"
								? "MCP source exceeds 1 MiB size limit"
								: "MCP source could not be read or validated",
					}
				: p,
		);
	return result;
}
