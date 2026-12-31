import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
	type Definition,
	isRecord,
	type ManagedMcpState,
	type OverridePatch,
	redactMcpInventory,
	resolveMcpConfig,
	type Scope,
	type SourceIdentity,
	validateManagedState,
} from "@mica/agent-host/mcp-config";
import { McpInventoryResultSchema, MicaError } from "@mica/protocol";
import { readConfigFile } from "pi-mcp-adapter/config";
import { SettingsStore } from "../settings/store.ts";

export type ImportSource =
	| { kind: "discovered"; source: SourceIdentity; names: string[] }
	| { kind: "paste" | "upload"; text: string; label?: string };
const fail = (message: string): never => {
	throw new MicaError("invalid_state", message);
};
export class McpConfigStore {
	#settings: SettingsStore;
	#agentDir: string;
	#previews = new Map<
		string,
		{ cwd: string; scope: Scope; source: ImportSource; revision: string }
	>();
	constructor({ agentDir }: { agentDir: string }) {
		this.#agentDir = agentDir;
		this.#settings = new SettingsStore({ agentDir });
	}
	inventory(cwd: string) {
		const inventory = {
			...redactMcpInventory(this.#resolve(cwd)),
			chatMcpTools: this.#chatSelection(this.#globalSettings()),
		};
		let budget = 128 * 1024;
		let truncated = false;
		const cap = <T>(items: T[]): T[] => {
			if (items.length > 4096) truncated = true;
			return items.slice(0, 4096);
		};
		inventory.entries = cap(inventory.entries);
		inventory.candidates = cap(inventory.candidates);
		inventory.problems = cap(inventory.problems);
		const bounded = (value: unknown): unknown => {
			const size = Buffer.byteLength(JSON.stringify(value));
			if (size > budget) {
				truncated = true;
				return { truncated: true };
			}
			budget -= size;
			return value;
		};
		inventory.config = bounded(inventory.config) as typeof inventory.config;
		for (const entry of inventory.entries) {
			if (entry.effective) entry.effective = bounded(entry.effective) as typeof entry.effective;
			entry.occurrences = cap(entry.occurrences);
			for (const occurrence of entry.occurrences) {
				occurrence.raw = bounded(occurrence.raw);
				if (occurrence.definition)
					occurrence.definition = bounded(occurrence.definition) as typeof occurrence.definition;
				if (occurrence.disabledMcpServers !== undefined)
					occurrence.disabledMcpServers = bounded(occurrence.disabledMcpServers);
				if (occurrence.enabled !== undefined) occurrence.enabled = bounded(occurrence.enabled);
			}
		}
		for (const candidate of inventory.candidates) {
			candidate.occurrences = cap(candidate.occurrences);
			for (const occurrence of candidate.occurrences) {
				occurrence.raw = bounded(occurrence.raw);
				if (occurrence.definition)
					occurrence.definition = bounded(occurrence.definition) as typeof occurrence.definition;
				if (occurrence.disabledMcpServers !== undefined)
					occurrence.disabledMcpServers = bounded(occurrence.disabledMcpServers);
				if (occurrence.enabled !== undefined) occurrence.enabled = bounded(occurrence.enabled);
			}
		}
		inventory.entries = inventory.entries.filter((entry) => {
			if (McpInventoryResultSchema.shape.entries.element.safeParse(entry).success) return true;
			inventory.problems.push({
				kind: "validation",
				path: cwd,
				message: "MCP inventory entry omitted because its metadata exceeds protocol limits",
			});
			return false;
		});
		inventory.candidates = inventory.candidates.filter((candidate) => {
			if (McpInventoryResultSchema.shape.candidates.element.safeParse(candidate).success)
				return true;
			inventory.problems.push({
				kind: "validation",
				path: cwd,
				message: "MCP inventory candidate omitted because its metadata exceeds protocol limits",
			});
			return false;
		});
		inventory.problems = cap(inventory.problems);
		while (Buffer.byteLength(JSON.stringify(inventory)) > 1024 * 1024 - 8192) {
			truncated = true;
			if (inventory.candidates.length) inventory.candidates.pop();
			else if (inventory.entries.length) inventory.entries.pop();
			else if (inventory.problems.length) inventory.problems.pop();
			else break;
		}
		if (truncated)
			inventory.problems = [
				...inventory.problems.slice(0, 4095),
				{
					kind: "size-limit",
					path: cwd,
					message: "MCP inventory truncated to its response size limit",
				},
			];
		return McpInventoryResultSchema.parse(inventory);
	}
	#resolve(cwd: string) {
		return resolveMcpConfig({
			cwd,
			agentDir: this.#agentDir,
			globalOnly: cwd === join(this.#agentDir, ".mica", "chat"),
		});
	}
	#globalSettings(): Record<string, unknown> {
		let text: string;
		try {
			text = readConfigFile(this.#settings.globalPath());
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
			throw error;
		}
		const settings: unknown = text.trim() ? JSON.parse(text) : {};
		if (!isRecord(settings)) return fail("Invalid global settings");
		return settings;
	}
	#chatSelection(settings: Record<string, unknown>) {
		if (settings.mica !== undefined && !isRecord(settings.mica))
			return fail("Invalid mica settings");
		const selection = (settings.mica as Definition | undefined)?.chatMcpTools;
		const parsed = McpInventoryResultSchema.shape.chatMcpTools.safeParse(selection);
		if (!parsed.success) return fail("Invalid Chat MCP tool selection");
		return parsed.data;
	}
	async setChatMcpTools(name: string, tools: string[], expectedRevision: string) {
		const cwd = join(this.#agentDir, ".mica", "chat");
		await this.#settings.update(this.#settings.globalPath(), (settings) => {
			const inventory = this.#resolve(cwd);
			if (inventory.revision !== expectedRevision)
				fail("MCP configuration changed; refresh before saving");
			let selection = this.#chatSelection(settings) ?? {};
			if (tools.length && !inventory.entries.some((entry) => entry.name === name))
				fail("MCP server is not available in global configuration");
			if (tools.length) selection = { ...selection, [name]: tools };
			else delete selection[name];
			settings.mica ??= {};
			(settings.mica as Definition).chatMcpTools = selection;
			if (Buffer.byteLength(`${JSON.stringify(settings, null, 2)}\n`) > 1024 * 1024)
				fail("MCP settings exceed the 1 MiB persisted settings limit");
		});
		return this.inventory(cwd);
	}
	#definitions(source: ImportSource, cwd: string): Record<string, Definition> {
		if (Buffer.byteLength(JSON.stringify(source)) > 256 * 1024) fail("MCP import exceeds 256 KiB");
		if (source.kind === "discovered") {
			const inventory = this.#resolve(cwd);
			const matches = inventory.candidates
				.flatMap((l) => l.occurrences)
				.filter(
					(o) =>
						o.path === source.source.path &&
						o.projectSelector === source.source.projectSelector &&
						source.names.includes(o.name),
				);
			if (!source.names.length || source.names.some((n) => !matches.some((o) => o.name === n)))
				fail("Discovered source is no longer available");
			if (matches.some((o) => !isRecord(o.raw)))
				fail("Selected source contains invalid definitions");
			return Object.fromEntries(matches.map((o) => [o.name, o.raw as Definition]));
		}
		if (Buffer.byteLength(source.text) > 256 * 1024) fail("MCP import exceeds 256 KiB");
		let value: unknown;
		try {
			value = JSON.parse(source.text);
		} catch {
			return fail("Import is not valid JSON");
		}
		if (
			!isRecord(value) ||
			!isRecord(value.mcpServers) ||
			!Object.values(value.mcpServers).every(isRecord)
		)
			return fail("Import must contain an mcpServers object of definitions");
		return value.mcpServers as Record<string, Definition>;
	}
	previewImport(source: ImportSource, scope: Scope, cwd: string) {
		const definitions = this.#definitions(source, cwd);
		const inventory = this.#resolve(cwd);
		// Chat grants are keyed by name and may outlive the previous global definition.
		const chatGrants = scope === "global" ? this.#chatSelection(this.#globalSettings()) : undefined;
		const id = randomUUID();
		if (this.#previews.size >= 100)
			this.#previews.delete(this.#previews.keys().next().value as string);
		this.#previews.set(id, {
			cwd,
			scope,
			source: structuredClone(source),
			revision: inventory.revision,
		});
		return {
			id,
			previewRevision: inventory.revision,
			entries: redactMcpInventory(definitions),
			collisions: Object.keys(definitions).filter(
				(n) =>
					inventory.entries.some((e) => e.name === n) ||
					(chatGrants && Object.hasOwn(chatGrants, n) && chatGrants[n]?.length),
			),
			destinationPath: this.#settings.pathFor(scope, cwd),
			resultingPrecedence: Object.keys(definitions).map((name) => {
				const existing = inventory.entries.find((entry) => entry.name === name);
				const blockers =
					existing?.occurrences.filter(
						(occurrence) =>
							isRecord(occurrence.raw) &&
							((scope === "global" && occurrence.scope === "project") ||
								(occurrence.scope === scope &&
									occurrence.layer !== "managed-link" &&
									!occurrence.layer.startsWith("snapshot:"))),
					) ?? [];
				const winner = blockers.at(-1);
				return {
					name,
					wins: !winner,
					shadowedBy: winner
						? { path: winner.path, layer: winner.layer, scope: winner.scope }
						: undefined,
				};
			}),
		};
	}
	async #mutate(
		cwd: string,
		scope: Scope,
		expectedRevision: string,
		mutate: (state: ManagedMcpState) => void,
	) {
		await this.#settings.update(this.#settings.pathFor(scope, cwd), (settings) => {
			if (this.#resolve(cwd).revision !== expectedRevision)
				fail("MCP configuration changed; refresh before saving");
			if (settings.mica !== undefined && !isRecord(settings.mica)) fail("Invalid mica settings");
			settings.mica ??= {};
			const mica = settings.mica as Definition;
			const state = validateManagedState(mica.mcp ?? {});
			mutate(state);
			mica.mcp = state;
			if (Buffer.byteLength(`${JSON.stringify(settings, null, 2)}\n`) > 1024 * 1024)
				fail("MCP settings exceed the 1 MiB persisted settings limit");
		});
		return this.inventory(cwd);
	}
	async commitImport(id: string, previewRevision: string) {
		const preview = this.#previews.get(id);
		if (!preview || preview.revision !== previewRevision)
			return fail("Import preview is missing or stale");
		const definitions = this.#definitions(preview.source, preview.cwd);
		const result = await this.#mutate(preview.cwd, preview.scope, previewRevision, (state) => {
			if (preview.source.kind === "discovered") {
				state.links ??= [];
				state.links.push({ source: preview.source.source, names: preview.source.names });
			} else {
				state.snapshots ??= [];
				state.snapshots.push({
					id: randomUUID(),
					label: preview.source.label?.slice(0, 200) ?? preview.source.kind,
					definitions,
				});
			}
		});
		this.#previews.delete(id);
		return result;
	}
	async unlink(
		source: SourceIdentity | { id: string },
		scope: Scope,
		cwd: string,
		expectedRevision: string,
	) {
		return this.#mutate(cwd, scope, expectedRevision, (state) => {
			if ("id" in source)
				state.snapshots = (state.snapshots ?? []).filter((s) => s.id !== source.id);
			else
				state.links = (state.links ?? []).filter(
					(l) =>
						l.source.path !== source.path || l.source.projectSelector !== source.projectSelector,
				);
		});
	}
	async saveOverride(
		name: string,
		patch: OverridePatch,
		scope: Scope,
		cwd: string,
		expectedRevision: string,
	) {
		if (Buffer.byteLength(JSON.stringify(patch)) > 256 * 1024) fail("Override exceeds 256 KiB");
		const rejectMarkers = (value: unknown): void => {
			if (isRecord(value)) {
				if (value.present === true) fail("Redacted secrets cannot be saved");
				for (const item of Object.values(value)) rejectMarkers(item);
			}
			if (Array.isArray(value)) value.forEach(rejectMarkers);
		};
		rejectMarkers(patch);
		return this.#mutate(cwd, scope, expectedRevision, (state) => {
			state.overrides ??= {};
			const override = { ...state.overrides[name] };
			const merge = (target: Definition, patch: Definition) => {
				for (const [field, value] of Object.entries(patch)) {
					if (isRecord(value) && value.$inherit === true && Object.keys(value).length === 1)
						delete target[field];
					else if (field === "oauth" && isRecord(value)) {
						const nested = isRecord(target[field]) ? { ...target[field] } : {};
						merge(nested, value);
						if (Object.keys(nested).length) target[field] = nested;
						else delete target[field];
					} else target[field] = value;
				}
			};
			merge(override, patch);
			if (Object.keys(override).length) state.overrides[name] = override;
			else delete state.overrides[name];
		});
	}
	async resetOverride(name: string, scope: Scope, cwd: string, expectedRevision: string) {
		return this.#mutate(cwd, scope, expectedRevision, (state) => {
			if (state.overrides) delete state.overrides[name];
		});
	}
}
