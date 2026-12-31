/**
 * The model roles a user has actually configured.
 *
 * A role names a model indirectly: `default`, `smol`, `plan`, and whatever else
 * someone wants. Plan mode uses them twice, switching to the `plan` role on
 * entry and letting an approval hand execution to a different one.
 *
 * Base Pi has no notion of roles. It has one default, as `defaultProvider`,
 * `defaultModel` and `defaultThinkingLevel`. So roles are mica's, with one
 * deliberate join: **the `default` role is base Pi's own default**, not a copy
 * of it. That way the `pi` command line and this application agree about the
 * model a new session starts on, and there is no second place to change it.
 *
 * Every other role lives under `modelRoles` in the same file. Base Pi carries
 * keys it does not know through its own writes, which was measured rather than
 * assumed, so the two coexist in one file.
 *
 * The stored shape uses base Pi's own words:
 *
 * ```json
 * {
 *   "defaultProvider": "openai-codex",
 *   "defaultModel": "gpt-5.6-luna",
 *   "defaultThinkingLevel": "medium",
 *   "modelRoles": {
 *     "smol": { "provider": "openai-codex", "modelId": "gpt-5.4-mini" },
 *     "plan": { "provider": "anthropic", "modelId": "claude-opus-5", "thinkingLevel": "high" }
 *   }
 * }
 * ```
 *
 * omp wrote a role as one `provider/model:thinking` string, which meant guessing
 * whether a trailing `:max` was an effort or part of the model's name. Three
 * fields cannot be ambiguous, so that guess and its special cases are gone.
 *
 * Project settings win over global for a role set in both, as every other
 * setting resolves.
 */
import type { ModelRef, ModelRole, ThinkingLevel } from "@mica/protocol";
import { ThinkingLevelSchema } from "@mica/protocol";
import { readPath, type SettingsStore } from "./store.ts";

/** A configured default model, and the effort it pins when one is configured. */
export type ConfiguredDefaultModel = {
	model: ModelRef;
	thinkingLevel?: ThinkingLevel;
};

/*
 * A role travels as `@mica/protocol`'s `ModelRole`. It used to be declared again
 * here, which let the two drift: this copy typed the effort as any string, so the
 * effort a role pinned was quietly dropped where a real level was needed.
 */

/** A role as it is stored: base Pi's vocabulary, so nothing needs translating. */
type StoredRole = {
	provider: string;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
};

function readString(source: Record<string, unknown>, key: string): string | undefined {
	const value = source[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readThinkingLevel(value: unknown): ThinkingLevel | undefined {
	const parsed = ThinkingLevelSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
}

/** One entry of the `modelRoles` map, or undefined when it says nothing usable. */
function readStoredRole(value: unknown): StoredRole | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
	const record = value as Record<string, unknown>;
	const provider = readString(record, "provider");
	const modelId = readString(record, "modelId");
	if (!provider || !modelId) return undefined;
	const thinkingLevel = readThinkingLevel(record.thinkingLevel);
	return { provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

/** Base Pi's own default, from the three fields it keeps it in. */
function readStoredDefault(config: Record<string, unknown>): StoredRole | undefined {
	const provider = readString(config, "defaultProvider");
	const modelId = readString(config, "defaultModel");
	if (!provider || !modelId) return undefined;
	const thinkingLevel = readThinkingLevel(config.defaultThinkingLevel);
	return { provider, modelId, ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

async function readScope(
	settings: SettingsStore,
	scope: "global" | "project",
	cwd: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		if (scope === "project" && !(await settings.projectTrusted(cwd))) return undefined;
		return await settings.read(
			scope === "global" ? settings.globalPath() : settings.projectPath(cwd),
		);
	} catch {
		// A file that cannot be read says nothing, rather than losing the whole answer.
		return undefined;
	}
}

/**
 * Read the configured default, project over global.
 *
 * A project that names a provider without a model, or the other way about, has
 * not chosen a default, and global is used instead. Half a selection is not one.
 */
export async function readDefaultModel(
	settings: SettingsStore,
	cwd: string,
): Promise<ConfiguredDefaultModel | null> {
	for (const scope of ["project", "global"] as const) {
		const config = await readScope(settings, scope, cwd);
		if (!config) continue;
		const stored = readStoredDefault(config);
		if (!stored) continue;
		return {
			model: { provider: stored.provider, id: stored.modelId },
			...(stored.thinkingLevel !== undefined ? { thinkingLevel: stored.thinkingLevel } : {}),
		};
	}
	return null;
}

/**
 * Every role this session could name, project winning where both set one.
 *
 * A role with nothing usable behind it is dropped rather than listed. Offering
 * one would be a control that looks like it works and does not, because nothing
 * would resolve it to a model.
 */
export async function readModelRoles(settings: SettingsStore, cwd: string): Promise<ModelRole[]> {
	const byRole = new Map<string, ModelRole>();

	for (const scope of ["global", "project"] as const) {
		const config = await readScope(settings, scope, cwd);
		if (!config) continue;

		const add = (role: string, stored: StoredRole | undefined): void => {
			if (!stored) return;
			// Project is read second, so it replaces global for a role set in both.
			byRole.set(role, {
				role,
				model: `${stored.provider}/${stored.modelId}`,
				...(stored.thinkingLevel !== undefined ? { thinking: stored.thinkingLevel } : {}),
				scope,
			});
		};

		add("default", readStoredDefault(config));

		const roles = readPath(config, "modelRoles");
		if (!roles || typeof roles !== "object" || Array.isArray(roles)) continue;
		for (const [role, value] of Object.entries(roles as Record<string, unknown>)) {
			// `default` lives in base Pi's own fields. A duplicate here is ignored, so
			// there is exactly one place to change it.
			if (role === "default") continue;
			add(role, readStoredRole(value));
		}
	}

	return [...byRole.values()].sort((left, right) => left.role.localeCompare(right.role));
}
