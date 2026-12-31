import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	MicaError,
	type ServiceDefinition,
	type ServiceDefinitionInput,
	ServiceDefinitionInputSchema,
	ServiceDefinitionSchema,
} from "@mica/protocol";
import { z } from "zod";
import { repositoryRoot } from "../sessions/git-exec.ts";
import { repositoryId } from "../sessions/workspace.ts";

const DefinitionsFileSchema = z.array(ServiceDefinitionSchema);
const LegacyActionSchema = z.object({
	id: z.uuid(),
	name: z.string().min(1),
	command: z.string().min(1),
});
const LegacyActionsFileSchema = z.array(LegacyActionSchema);

export type ServiceDefinitionStoreOptions = { agentDir: string };

/** Persistent project definitions. The old actions file is read once during migration. */
export class ServiceDefinitionStore {
	readonly #agentDir: string;
	readonly #locks = new Map<string, Promise<void>>();
	#knownLegacyCwds?: Promise<string[]>;

	constructor(
		options: string | ServiceDefinitionStoreOptions,
		private readonly knownCwds?: () => Promise<string[]>,
	) {
		this.#agentDir = typeof options === "string" ? options : options.agentDir;
	}

	pathFor(projectId: string): string {
		return join(this.#agentDir, "mica", "services", `project-${this.#key(projectId)}.json`);
	}

	#cwdPath(cwd: string): string {
		return join(this.#agentDir, "mica", "services", `${this.#key(cwd)}.json`);
	}

	legacyPathFor(cwd: string): string {
		return join(this.#agentDir, "mica", "actions", `${this.#key(cwd)}.json`);
	}

	async list(cwd: string, legacyCwds: readonly string[] = []): Promise<ServiceDefinition[]> {
		const canonical = await ServiceDefinitionStore.canonicalDirectory(cwd);
		const projectId = await ServiceDefinitionStore.projectId(canonical);
		return this.#withLock(projectId, () =>
			this.#ensureMigrated(projectId, canonical, [cwd, ...legacyCwds]),
		);
	}

	async save(
		cwd: string,
		input: ServiceDefinitionInput,
		legacyCwds: readonly string[] = [],
	): Promise<ServiceDefinition> {
		const parsed = ServiceDefinitionInputSchema.parse(input);
		const canonical = await ServiceDefinitionStore.canonicalDirectory(cwd);
		const root = await ServiceDefinitionStore.checkoutRoot(canonical);
		const target = await ServiceDefinitionStore.relativeDirectory(canonical, parsed.cwd);
		const definitionCwd = relative(root, target);
		const projectId = await ServiceDefinitionStore.projectId(canonical);
		return this.#withLock(projectId, async () => {
			const definitions = await this.#ensureMigrated(projectId, canonical, [cwd, ...legacyCwds]);
			const definition: ServiceDefinition = {
				id: parsed.id ?? randomUUID(),
				name: parsed.name,
				command: parsed.command,
				...(definitionCwd ? { cwd: definitionCwd } : {}),
			};
			const index = definitions.findIndex((candidate) => candidate.id === definition.id);
			if (index < 0) definitions.push(definition);
			else definitions[index] = definition;
			await this.#write(projectId, definitions);
			return definition;
		});
	}

	async delete(
		cwd: string,
		definitionId: string,
		legacyCwds: readonly string[] = [],
	): Promise<void> {
		const canonical = await ServiceDefinitionStore.canonicalDirectory(cwd);
		const projectId = await ServiceDefinitionStore.projectId(canonical);
		await this.#withLock(projectId, async () => {
			const definitions = await this.#ensureMigrated(projectId, canonical, [cwd, ...legacyCwds]);
			const index = definitions.findIndex((candidate) => candidate.id === definitionId);
			if (index < 0)
				throw new MicaError("invalid_state", `service definition ${definitionId} was not found`);
			definitions.splice(index, 1);
			await this.#write(projectId, definitions);
		});
	}

	async #ensureMigrated(
		projectId: string,
		cwd: string,
		legacyCwds: readonly string[],
	): Promise<ServiceDefinition[]> {
		const path = this.pathFor(projectId);
		const marker = `${this.#cwdPath(cwd)}.migrated`;
		const definitions = await this.#readDefinitions(path);
		const marked = await exists(marker);
		const canonicalLegacyPath = this.legacyPathFor(cwd);
		const legacyPaths = [
			...new Set([cwd, ...legacyCwds].map((legacyCwd) => this.legacyPathFor(legacyCwd))),
		];
		const pathsToRead = marked
			? legacyPaths.filter((legacyPath) => legacyPath !== canonicalLegacyPath)
			: legacyPaths;
		const legacySources: Array<Array<z.infer<typeof LegacyActionSchema>>> = [];
		for (const legacyPath of pathsToRead) {
			const legacy = await this.#readLegacy(legacyPath);
			if (legacy !== undefined) legacySources.push(legacy);
		}

		const merged = [...definitions];
		const ids = new Set(merged.map((definition) => definition.id));
		const migratedPaths = new Set<string>();
		this.#knownLegacyCwds ??= this.#scanKnownLegacyCwds(dirname(path));
		const known = await this.#knownLegacyCwds;
		for (const candidate of new Set([cwd, ...legacyCwds, ...known])) {
			const oldPath = this.#cwdPath(candidate);
			const canonical = await ServiceDefinitionStore.canonicalDirectory(candidate).catch(
				() => undefined,
			);
			if (!canonical) continue;
			for (const source of new Set([oldPath, this.#cwdPath(canonical)])) {
				if (migratedPaths.has(source) || !(await exists(source))) continue;
				if (canonical !== cwd && (await ServiceDefinitionStore.projectId(canonical)) !== projectId)
					continue;
				migratedPaths.add(source);
				const root = await ServiceDefinitionStore.checkoutRoot(canonical);
				for (const { cwd: oldCwd, ...definition } of await this.#readDefinitions(source)) {
					if (ids.has(definition.id)) continue;
					ids.add(definition.id);
					const definitionCwd = relative(root, resolve(canonical, oldCwd?.trim() || "."));
					merged.push({ ...definition, ...(definitionCwd ? { cwd: definitionCwd } : {}) });
				}
			}
		}
		const actionCwd = legacySources.length
			? relative(await ServiceDefinitionStore.checkoutRoot(cwd), cwd)
			: "";
		for (const source of legacySources) {
			for (const action of source) {
				if (ids.has(action.id)) continue;
				ids.add(action.id);
				merged.push({ ...action, ...(actionCwd ? { cwd: actionCwd } : {}) });
			}
		}
		if (merged.length !== definitions.length) await this.#write(projectId, merged);
		for (const oldPath of migratedPaths) await rm(oldPath, { force: true });
		await mkdir(dirname(marker), { recursive: true });
		await Bun.write(marker, "migrated\n");
		return merged;
	}

	async #scanKnownLegacyCwds(directory: string): Promise<string[]> {
		if (!this.knownCwds) return [];
		const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		// The old filenames are hashes, so recover their cwd from the session index.
		return files.some((file) => /^[a-f0-9]{64}\.json$/.test(file)) ? this.knownCwds() : [];
	}

	async #readDefinitions(path: string): Promise<ServiceDefinition[]> {
		let raw: string;
		try {
			raw = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw new MicaError("internal", "could not read service definitions", { cause: error });
		}
		try {
			return DefinitionsFileSchema.parse(JSON.parse(raw));
		} catch (error) {
			throw new MicaError("internal", "service definitions file is invalid", { cause: error });
		}
	}

	async #readLegacy(path: string): Promise<Array<z.infer<typeof LegacyActionSchema>> | undefined> {
		let raw: string;
		try {
			raw = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw new MicaError("internal", "could not read legacy project actions", {
				cause: error,
			});
		}
		try {
			return LegacyActionsFileSchema.parse(JSON.parse(raw));
		} catch (error) {
			throw new MicaError("internal", "legacy project actions file is invalid", {
				cause: error,
			});
		}
	}

	async #write(cwd: string, definitions: ServiceDefinition[]): Promise<void> {
		const path = this.pathFor(cwd);
		await mkdir(dirname(path), { recursive: true });
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			await Bun.write(temp, JSON.stringify(definitions, null, "\t"));
			await rename(temp, path);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => undefined);
			throw new MicaError("internal", "could not persist service definitions", {
				cause: error,
			});
		}
	}

	async #withLock<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
		const path = this.pathFor(cwd);
		const prior = this.#locks.get(path) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const queued = prior.then(() => current);
		this.#locks.set(path, queued);
		await prior;
		try {
			return await operation();
		} finally {
			release();
			if (this.#locks.get(path) === queued) this.#locks.delete(path);
		}
	}

	#key(cwd: string): string {
		return createHash("sha256").update(cwd).digest("hex");
	}

	static async checkoutRoot(cwd: string): Promise<string> {
		return (await repositoryRoot(cwd)) ?? cwd;
	}

	static async projectId(cwd: string): Promise<string> {
		const canonical = await ServiceDefinitionStore.canonicalDirectory(cwd);
		return repositoryId(canonical).catch(() => canonical);
	}

	/** Canonicalize and require an existing project directory. */
	static async canonicalDirectory(cwd: string): Promise<string> {
		let canonical: string;
		try {
			canonical = await realpath(cwd);
			const info = await stat(canonical);
			if (!info.isDirectory()) throw new Error("not a directory");
		} catch (error) {
			throw new MicaError("session_not_found", "session cwd is not an existing directory", {
				cause: error,
			});
		}
		return canonical;
	}

	/** Require a target directory to remain inside the real project directory. */
	static async containedDirectory(projectCwd: string, targetCwd: string): Promise<string> {
		const canonicalProject = await ServiceDefinitionStore.canonicalDirectory(projectCwd);
		const canonicalTarget = await ServiceDefinitionStore.canonicalDirectory(targetCwd);
		const inside = relative(canonicalProject, canonicalTarget);
		if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside))
			throw new MicaError(
				"invalid_request",
				`service cwd must stay inside the project: ${projectCwd}`,
			);
		return canonicalTarget;
	}

	/** Resolve a user supplied relative cwd without allowing it outside the project. */
	static async relativeDirectory(projectCwd: string, value: string | undefined): Promise<string> {
		const canonicalProject = await ServiceDefinitionStore.canonicalDirectory(projectCwd);
		if (value === undefined || value.trim() === "") return canonicalProject;
		const trimmed = value.trim();
		if (isAbsolute(trimmed))
			throw new MicaError("invalid_request", "service cwd must be relative to the project");
		const resolved = resolve(canonicalProject, trimmed);
		const lexical = relative(canonicalProject, resolved);
		if (lexical === ".." || lexical.startsWith(`..${sep}`) || isAbsolute(lexical))
			throw new MicaError(
				"invalid_request",
				`service cwd must stay inside the project: ${projectCwd}`,
			);
		return ServiceDefinitionStore.containedDirectory(canonicalProject, resolved);
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}
