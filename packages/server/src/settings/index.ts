/**
 * The settings surface, assembled.
 *
 * Keeps the descriptor list and the value lookup together so a client gets one
 * consistent snapshot, and validates a write before it reaches a file that every
 * future agent reads.
 */
import {
	AdmissionSettingsSchema,
	MicaError,
	type SettingDescriptor,
	type SettingScope,
	type SettingsSnapshot,
	ThinkingLevelSchema,
} from "@mica/protocol";
import { settingDescriptors, settingsTabs } from "./schema.ts";
import type { SettingsStore } from "./store.ts";

export function descriptors(): SettingDescriptor[] {
	return settingDescriptors();
}

export function descriptorFor(key: string): SettingDescriptor | undefined {
	return descriptors().find((descriptor) => descriptor.key === key);
}

export async function settingsSnapshot(
	store: SettingsStore,
	cwd: string,
): Promise<SettingsSnapshot> {
	const all = descriptors();
	const secrets = new Set(all.filter((descriptor) => descriptor.secret).map((d) => d.key));

	const globalPath = store.globalPath();
	const projectPath = store.projectPath(cwd);

	const [values, globalExists, projectExists] = await Promise.all([
		store.resolveAll(
			all.map((descriptor) => descriptor.key),
			cwd,
			{ secrets },
		),
		store.exists(globalPath),
		store.exists(projectPath),
	]);

	return {
		tabs: settingsTabs(),
		descriptors: all,
		values,
		files: { global: globalPath, project: projectPath, globalExists, projectExists },
	};
}

/**
 * The keys whose value is a map, checked entry by entry.
 *
 * They are written whole rather than one entry at a time, because a key maps onto
 * nested JSON by splitting on dots and a model id contains dots. So the check has to
 * take the whole map and say what is wrong with it, rather than lean on the type of a
 * single value.
 */
const STRUCTURED: Record<string, (key: string, value: object) => unknown> = {
	admission: (key, value) => {
		const parsed = AdmissionSettingsSchema.safeParse(value);
		if (!parsed.success)
			throw new MicaError("invalid_request", `${key} requires valid finite request limits`);
		return parsed.data;
	},
	modelRoles: (key, value) => {
		const roles: Record<string, unknown> = {};
		for (const [role, entry] of Object.entries(value)) {
			if (role.trim().length === 0) {
				throw new MicaError("invalid_request", `${key} has a role with no name`);
			}
			if (role === "default") {
				// The default is base Pi's own `defaultProvider` and `defaultModel`, so a
				// second copy here would be a value the agent never reads.
				throw new MicaError(
					"invalid_request",
					"the default role is `defaultProvider` and `defaultModel`, not a role entry",
				);
			}
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
				throw new MicaError("invalid_request", `${key}.${role} needs a provider and a model`);
			}
			const { provider, modelId, thinkingLevel, ...rest } = entry as Record<string, unknown>;
			if (typeof provider !== "string" || provider.trim().length === 0) {
				throw new MicaError("invalid_request", `${key}.${role} needs a provider`);
			}
			if (typeof modelId !== "string" || modelId.trim().length === 0) {
				throw new MicaError("invalid_request", `${key}.${role} needs a model`);
			}
			const extra = Object.keys(rest);
			if (extra.length > 0) {
				throw new MicaError("invalid_request", `${key}.${role} does not take ${extra.join(", ")}`);
			}
			roles[role] = {
				provider,
				modelId,
				...(thinkingLevel === undefined ? {} : { thinkingLevel: level(key, role, thinkingLevel) }),
			};
		}
		return refuseEmpty(key, roles);
	},

	modelThinkingLevels: (key, value) => {
		const levels: Record<string, unknown> = {};
		for (const [model, entry] of Object.entries(value)) {
			if (model.trim().length === 0) {
				throw new MicaError("invalid_request", `${key} has an entry with no model`);
			}
			levels[model] = level(key, model, entry);
		}
		return refuseEmpty(key, levels);
	},
};

/**
 * A map with nothing in it is refused, rather than treated as a clear.
 *
 * Clearing is `null`, which removes the key so the next scope takes over. An empty
 * object is not something a working client sends, and it is exactly what a `Map`
 * turns into on the way here: `JSON.stringify(new Map([["a", 1]]))` is `{}`. That
 * would compile, send, and quietly delete every role. So it fails loudly instead.
 */
function refuseEmpty(key: string, entries: Record<string, unknown>): Record<string, unknown> {
	if (Object.keys(entries).length === 0) {
		throw new MicaError(
			"invalid_request",
			`${key} arrived with no entries; clear it with null instead`,
		);
	}
	return entries;
}

/** A thinking level this product offers: `off`, `minimal` and `inherit` are not among them. */
function level(key: string, name: string, value: unknown): string {
	const parsed = ThinkingLevelSchema.safeParse(value);
	if (!parsed.success) {
		throw new MicaError(
			"invalid_request",
			`${key}.${name} needs a thinking level, not ${JSON.stringify(value)}`,
		);
	}
	return parsed.data;
}

/**
 * Check a value before it reaches a settings file.
 *
 * The client draws its controls from the same descriptors, so this should rarely fire.
 * A settings file is read by every agent that starts afterwards, though, and a bad
 * value there outlives the mistake that made it. Returns the value to write, which is
 * `null` for a clear.
 */
export function validateSetting(key: string, value: unknown): unknown {
	const descriptor = descriptorFor(key);
	if (!descriptor) {
		// Refusing an unknown key keeps this from becoming a way to write anything at all
		// into a file base Pi reads.
		throw new MicaError("invalid_request", `${key} is not a setting this surface exposes`);
	}
	if (descriptor.secret) {
		throw new MicaError("invalid_request", `${key} holds a credential and cannot be set here`);
	}

	// Clearing is always allowed: it removes the key so the next scope takes over.
	if (value === null) return null;

	// A map has its own rules, and `editable` does not apply to it. That flag says the
	// generic control cannot draw the value, which is true and is not about permission.
	const structured = STRUCTURED[key];
	if (structured) {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			throw typeError(key, "a set of entries", value);
		}
		return structured(key, value);
	}

	if (!descriptor.editable) {
		throw new MicaError(
			"invalid_request",
			`${key} is a ${descriptor.type} and is read-only here; edit it in the settings file`,
		);
	}

	switch (descriptor.type) {
		case "boolean":
			if (typeof value !== "boolean") throw typeError(key, "a true/false value", value);
			return value;

		case "number":
			if (typeof value !== "number" || !Number.isFinite(value)) {
				throw typeError(key, "a number", value);
			}
			return value;

		case "string":
			if (typeof value !== "string") throw typeError(key, "text", value);
			return value;

		case "enum": {
			if (typeof value !== "string") throw typeError(key, "one of its choices", value);
			const allowed = descriptor.options?.map((option) => option.value) ?? [];
			if (allowed.length > 0 && !allowed.includes(value)) {
				throw new MicaError(
					"invalid_request",
					`${key} accepts ${allowed.join(", ")}, not ${JSON.stringify(value)}`,
				);
			}
			return value;
		}

		default:
			throw new MicaError("invalid_request", `${key} cannot be set here`);
	}
}

function typeError(key: string, expected: string, got: unknown): MicaError {
	return new MicaError("invalid_request", `${key} needs ${expected}, got ${typeof got}`);
}

export type { SettingScope };
