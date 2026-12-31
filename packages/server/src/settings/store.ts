/**
 * Reading and writing base Pi's settings files.
 *
 * Two files matter, both plain JSON:
 *
 * - global — `<agent dir>/settings.json`
 * - project — `<session cwd>/.pi/settings.json`
 *
 * Project wins where both set a key. Dotted setting paths map straight onto nested
 * keys, which is how base Pi stores them: `compaction.enabled` is `{ compaction: {
 * enabled } }` on disk.
 *
 * **Base Pi's `SettingsManager` is deliberately not used for writing.** It has a
 * named accessor per setting and no generic set, so several settings a person can
 * see have no setter at all, and `applyOverrides` is an in-memory override for
 * command-line flags that never reaches disk. Both were measured rather than
 * assumed. So the file is written here, and locked the way base Pi locks it.
 */

import { randomUUID } from "node:crypto";
import { mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	type AdmissionSettings,
	AdmissionSettingsSchema,
	MicaError,
	type SettingScope,
	type SettingValueView,
} from "@mica/protocol";
import lockfile from "proper-lockfile";

/**
 * How long a second writer waits for the settings file.
 *
 * The same lock library base Pi uses, on the same file, so our writes and the
 * agent's own are mutually exclusive rather than merely both careful. Base Pi
 * retries 10 times at 20 ms, which is tuned for its own quick set-and-forget
 * writes. A read-modify-write from a person changing a setting is worth waiting
 * longer for than a tenth of a second, so this waits up to 30.
 */
const LOCK_RETRIES = 300;
const LOCK_RETRY_DELAY_MS = 100;

/**
 * Follow symlinks to the file we will actually lock and write.
 *
 * omp calls `realpath` before locking, so a `config.yml` that is a symlink would
 * otherwise leave the two processes holding different `.lock` directories while writing
 * the same underlying file.
 *
 * A file that does not exist yet has nothing to resolve, so its directory is resolved
 * instead — that is what catches a symlinked `.omp` directory.
 */
export async function resolvePath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch {
		try {
			return join(await realpath(dirname(path)), basename(path));
		} catch {
			// Neither exists yet; the caller has already created the directory, so the
			// literal path is the best available answer.
			return path;
		}
	}
}

/**
 * Replace a file's contents without a window where it is truncated.
 *
 * `Bun.write` truncates in place, so a crash partway through leaves a half-written
 * config — for a file every future agent reads, on a machine the user did not expect to
 * be editing config at all. Writing a sibling temp file and renaming over the target is
 * atomic on POSIX, so a reader sees either the old file or the new one.
 *
 * The temp file is a sibling rather than in the system temp dir, because `rename` is
 * only atomic within a filesystem.
 */
export async function writeFileAtomically(
	path: string,
	contents: string,
	mode?: number,
): Promise<void> {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		// Bun.write ignores `mode`, so a secret would sit world-readable until a later chmod.
		await writeFile(temp, contents, mode === undefined ? undefined : { mode });
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => undefined);
		throw error;
	}
}

export type SettingsStoreOptions = {
	/**
	 * Base Pi's agent directory, holding `settings.json`.
	 *
	 * Required rather than defaulted. A default here used to point at omp's
	 * directory, and a store that silently reads the wrong world is the mistake
	 * that cost this rework a whole afternoon on the catalog.
	 */
	agentDir: string;
	/** Whether the settings of a folder count for the sessions in it. */
	projectTrusted?: (cwd: string) => Promise<boolean>;
};

export class SettingsStore {
	#agentDir: string;
	readonly projectTrusted: (cwd: string) => Promise<boolean>;

	constructor(options: SettingsStoreOptions) {
		this.#agentDir = options.agentDir;
		this.projectTrusted = options.projectTrusted ?? (async () => true);
	}

	globalPath(): string {
		return join(this.#agentDir, "settings.json");
	}

	async admission(): Promise<AdmissionSettings> {
		const settings = await this.read(this.globalPath());
		return AdmissionSettingsSchema.parse(settings.admission ?? {});
	}

	projectPath(cwd: string): string {
		return join(cwd, ".pi", "settings.json");
	}

	pathFor(scope: SettingScope, cwd: string): string {
		return scope === "global" ? this.globalPath() : this.projectPath(cwd);
	}

	/**
	 * Read one config file.
	 *
	 * A missing file is an empty object — that is the normal state for a project that
	 * has never overridden anything. A file that exists but cannot be parsed throws,
	 * because silently treating a broken config as empty would report every setting as
	 * unset and invite the user to overwrite a file they had merely mistyped.
	 */
	async read(path: string): Promise<Record<string, unknown>> {
		const file = Bun.file(path);
		if (!(await file.exists())) return {};

		const text = await file.text();
		if (text.trim().length === 0) return {};

		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new MicaError("invalid_state", `${path} is not valid JSON, so it was left alone`, {
				cause: error,
			});
		}

		/*
		 * Valid JSON that is not an object — `[]`, `42`, `"text"` — is refused rather
		 * than treated as empty.
		 *
		 * Returning `{}` here reported every setting as unset *and* let the writer
		 * replace the file with a fresh mapping, destroying whatever was there. A config
		 * we do not understand is left alone, which is what the caller is told.
		 */
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new MicaError(
				"invalid_state",
				`${path} is valid JSON but not an object, so it was left alone`,
			);
		}
		return parsed as Record<string, unknown>;
	}

	async exists(path: string): Promise<boolean> {
		return Bun.file(path).exists();
	}

	/**
	 * Resolve every requested key across both scopes.
	 *
	 * Reads each file once rather than per key. A settings snapshot can request many
	 * filtered keys, so re-parsing per lookup would repeat the same file reads.
	 */
	async resolveAll(
		keys: readonly string[],
		cwd: string,
		options: { secrets?: ReadonlySet<string> } = {},
	): Promise<SettingValueView[]> {
		const [global, project] = await Promise.all([
			this.read(this.globalPath()),
			this.read(this.projectPath(cwd)),
		]);
		const secrets = options.secrets ?? new Set<string>();

		return keys.map((key) => {
			// A credential's value never leaves the server, in either scope. Whether it
			// is set is still reported, because "unset" is a fact a user needs.
			if (secrets.has(key)) {
				const inProject = readPath(project, key) !== undefined;
				const inGlobal = readPath(global, key) !== undefined;
				return {
					key,
					source: inProject ? "project" : inGlobal ? "global" : "default",
				};
			}

			const globalValue = readPath(global, key);
			const projectValue = readPath(project, key);
			const source =
				projectValue !== undefined ? "project" : globalValue !== undefined ? "global" : "default";

			return {
				key,
				...(globalValue !== undefined ? { global: globalValue } : {}),
				...(projectValue !== undefined ? { project: projectValue } : {}),
				...(projectValue !== undefined
					? { effective: projectValue }
					: globalValue !== undefined
						? { effective: globalValue }
						: {}),
				source,
			};
		});
	}

	/**
	 * Write or clear one setting.
	 *
	 * `value === null` removes the key so the next scope down takes over. That is not
	 * the same as writing the default, and a user who wants "let global decide" needs
	 * the removal.
	 *
	 * Read-modify-write under omp's own `withFileLock`, on the **resolved** path — omp
	 * resolves symlinks before locking, so locking the link would put us on a different
	 * lock directory and the exclusion would be decorative.
	 *
	 * Since omp 18 that lock comes from the operating system, so a second writer cannot
	 * break in while the first still holds it, and it is released even if the holder
	 * dies. A lost update is no longer possible through this path. It waits rather than
	 * breaking in, so the critical section is still kept to read-modify-write, and the
	 * backup still happens before it.
	 *
	 * **Comments and formatting do not survive.** `YAML.stringify` re-emits parsed
	 * values, so a hand-maintained file comes back normalized. A one-time backup is
	 * written beside the file before the first change; it is best effort, so treat it as
	 * a likely escape hatch rather than a guarantee.
	 */
	async write(path: string, key: string, value: unknown): Promise<void> {
		await this.update(path, (next) => {
			if (value === null) deletePath(next, key);
			else writePath(next, key, value);
		});
	}

	async update(
		path: string,
		mutate: (settings: Record<string, unknown>) => void | Promise<void>,
	): Promise<void> {
		await mkdir(dirname(path), { recursive: true });
		const target = await resolvePath(path);

		// Outside the lock deliberately: it is a read-only copy taken once in the file's
		// lifetime, and holding the lock across it would make every other writer wait
		// out a whole file copy.
		await this.#backupOnce(target);

		const release = await lockfile.lock(target, {
			realpath: false,
			retries: { retries: LOCK_RETRIES, minTimeout: LOCK_RETRY_DELAY_MS, factor: 1 },
		});
		try {
			const current = await this.read(target);

			const next = structuredClone(current);
			await mutate(next);

			await writeFileAtomically(target, `${JSON.stringify(next, null, 2)}\n`);
		} finally {
			await release();
		}
	}

	/**
	 * Keep one copy of the file as it was before mica first touched it.
	 *
	 * Written once and never overwritten: the point is to preserve the hand-written
	 * original with its comments, not to track every edit. A failure here is ignored —
	 * losing a backup must not block a setting the user asked to change.
	 */
	async #backupOnce(path: string): Promise<void> {
		const backup = `${path}.mica-backup`;
		try {
			if (await Bun.file(backup).exists()) return;
			const original = Bun.file(path);
			if (!(await original.exists())) return;
			await Bun.write(backup, await original.text());
		} catch {
			// Best effort. The write itself is what the user asked for.
		}
	}
}

/**
 * Read a dotted path out of parsed YAML.
 *
 * Stops at anything that is not a plain object, so `a.b` on `a: 3` reports unset rather
 * than throwing.
 */
/**
 * Fold a settings file written in the wrong place into the one the agent reads.
 *
 * Until the state directories were separated, the panel's global scope wrote a file
 * of its own beside the server's state, and no host ever opened it. The keys in it
 * are the person's choices — a default model, thinking levels — and belong in the
 * agent's file. Each top-level key the agent's file lacks is copied; one it already
 * has wins, with a nested object merged one level so a per-model table gains entries
 * without losing any. The old file is then renamed beside itself, so this runs once
 * and the original stays available. Returns the keys adopted, or null when there was
 * nothing to adopt.
 */
export async function adoptLegacySettings(
	legacyPath: string,
	targetPath: string,
): Promise<string[] | null> {
	if (!(await Bun.file(legacyPath).exists())) return null;
	const reader = new SettingsStore({ agentDir: dirname(targetPath) });
	const legacy = await reader.read(legacyPath);
	const adopted: string[] = [];

	await mkdir(dirname(targetPath), { recursive: true });
	const target = await resolvePath(targetPath);
	const release = await lockfile.lock(target, {
		realpath: false,
		retries: { retries: LOCK_RETRIES, minTimeout: LOCK_RETRY_DELAY_MS, factor: 1 },
	});
	try {
		const current = await reader.read(target);
		const next = structuredClone(current);
		for (const [key, value] of Object.entries(legacy)) {
			const held = next[key];
			if (held === undefined) {
				next[key] = value;
				adopted.push(key);
				continue;
			}
			if (isPlainObject(held) && isPlainObject(value)) {
				let gained = false;
				for (const [inner, innerValue] of Object.entries(value)) {
					if (held[inner] !== undefined) continue;
					held[inner] = innerValue;
					gained = true;
				}
				if (gained) adopted.push(key);
			}
		}
		if (adopted.length > 0) {
			await writeFileAtomically(target, `${JSON.stringify(next, null, 2)}\n`);
		}
	} finally {
		await release();
	}
	await rename(legacyPath, `${legacyPath}.adopted`);
	return adopted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPath(root: Record<string, unknown>, key: string): unknown {
	let node: unknown = root;
	for (const part of key.split(".")) {
		if (!node || typeof node !== "object" || Array.isArray(node)) return undefined;
		node = (node as Record<string, unknown>)[part];
	}
	return node;
}

/** Set a dotted path, creating intermediate objects. */
export function writePath(root: Record<string, unknown>, key: string, value: unknown): void {
	const parts = key.split(".");
	const last = parts.pop();
	if (!last) return;

	let node = root;
	for (const part of parts) {
		const existing = node[part];
		// Replace a non-object rather than writing through it — `a: 3` cannot hold `a.b`,
		// and throwing here would leave the user unable to fix it from the UI.
		if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
			node[part] = {};
		}
		node = node[part] as Record<string, unknown>;
	}
	node[last] = value;
}

/**
 * Remove a dotted path, and any parent left empty by the removal.
 *
 * Without the parent sweep, clearing the last key under `statusLine` would leave
 * `statusLine: {}` behind, which reads as configuration that is not there.
 */
export function deletePath(root: Record<string, unknown>, key: string): void {
	const parts = key.split(".");
	const chain: Array<Record<string, unknown>> = [root];

	let node: Record<string, unknown> = root;
	for (const part of parts.slice(0, -1)) {
		const next = node[part];
		if (!next || typeof next !== "object" || Array.isArray(next)) return;
		node = next as Record<string, unknown>;
		chain.push(node);
	}

	const last = parts.at(-1);
	if (!last) return;
	delete node[last];

	for (let depth = chain.length - 1; depth > 0; depth -= 1) {
		const child = chain[depth];
		const parent = chain[depth - 1];
		const name = parts[depth - 1];
		if (!child || !parent || !name) break;
		if (Object.keys(child).length > 0) break;
		delete parent[name];
	}
}
