/** Reading a model catalog: names, effort levels, and the model a session is actually on. */
import type { ModelChange, ModelInfo, ModelRef, ThinkingLevel } from "@mica/protocol";

export const THINKING_LEVELS: ThinkingLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** Model and effort selection sent by the composer. */
export type ModelPickOptions = { thinkingLevel?: ThinkingLevel };

/** The distinct effort levels in the order the model advertises. */
export function effortLevels(model: Pick<ModelInfo, "thinkingLevels">): ThinkingLevel[] {
	return [...new Set(model.thinkingLevels ?? [])];
}

export function modelLabel(model: ModelInfo): string {
	return model.name?.trim() || `${model.provider}/${model.id}`;
}

/**
 * The name a transcript prints for a model it only knows by id.
 *
 * The catalog's own name when it is loaded, which is what the picker and the admin
 * panel show. A session that has never opened the picker has no catalog, so the id is
 * read back as words rather than printed raw.
 */
export function modelDisplayName(
	models: readonly ModelInfo[] | undefined,
	id: string,
	provider?: string,
): string {
	const match = models?.find(
		(model) => model.id === id && (provider === undefined || model.provider === provider),
	);
	const name = match?.name?.trim();
	if (name) return name;
	return (
		id
			// `4-5` is a version, but a size (`3-8b`) and a date (`05-20`) are not.
			.replace(/(?<!\d|\d-)([1-9]\d?)-(\d)(?![\da-z])/gi, "$1.$2")
			.replace(/[-_]/g, " ")
			.replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
			.replace(/\bGpt\b/g, "GPT")
	);
}

/* Pi's provider ids are words joined by hyphens: `openai-codex` reads "OpenAI Codex". */
const PROVIDER_WORDS: Record<string, string> = {
	openai: "OpenAI",
	openrouter: "OpenRouter",
	xai: "xAI",
	deepseek: "DeepSeek",
};

export function providerName(provider: string): string {
	return provider
		.split("-")
		.map((word) => PROVIDER_WORDS[word] ?? word.replace(/^./, (letter) => letter.toUpperCase()))
		.join(" ");
}

/**
 * The provider that has to be signed in before a message can go out: `null` for any at all,
 * and undefined when none is missing or nobody can tell. `known` is what the server can sign
 * in to. A provider that a Pi extension registers is not in it, and its models are listed
 * only once the agent runs.
 */
export function missingProvider(
	models: readonly ModelInfo[],
	current: string | undefined,
	known: readonly { id: string }[],
): string | null | undefined {
	if (current === undefined) return models.length === 0 ? null : undefined;
	if (models.some((model) => model.provider === current)) return undefined;
	return known.some(({ id }) => id === current) ? current : undefined;
}

/** A stable key for remembering effort choices by provider and model id. */
export function modelKey(model: Pick<ModelRef, "provider" | "id">): string {
	return `${model.provider}/${model.id}`;
}

/** Whether a picker offers this model. The one in use stays listed after it is hidden. */
export function isModelVisible(
	model: ModelInfo,
	hidden: ReadonlySet<string>,
	inUse: Pick<ModelRef, "provider" | "id"> | undefined,
): boolean {
	const key = modelKey(model);
	return !hidden.has(key) || (inUse !== undefined && modelKey(inUse) === key);
}

/** The model in the newest recorded route change. */
export function latestModelForChanges(changes: readonly ModelChange[]): ModelRef | undefined {
	let latest: ModelChange | undefined;
	for (const change of changes) {
		if (latest === undefined || change.timestamp >= latest.timestamp) latest = change;
	}
	return latest?.to;
}

/** The latest effort (including an explicit clear) recorded for each model. */
export function effortHistoryByModel(
	changes: readonly ModelChange[],
): Map<string, ThinkingLevel | undefined> {
	const history = new Map<string, ThinkingLevel | undefined>();
	for (const change of [...changes].sort((a, b) => a.timestamp - b.timestamp)) {
		history.set(modelKey(change.to), change.thinkingLevel);
	}
	return history;
}

/** The effort recorded by the latest history change for the selected model. */
export function thinkingLevelForModel(
	model: ModelRef | undefined,
	changes: readonly ModelChange[],
): ThinkingLevel | undefined {
	if (!model) return undefined;
	return effortHistoryByModel(changes).get(modelKey(model));
}

/**
 * Resolve the effort shown for a model. A valid draft takes precedence over
 * authoritative history, while a history entry (even a cleared one) takes
 * precedence over the current session effort.
 */
export function resolveModelEffort(
	model: ModelRef | undefined,
	allowed: readonly ThinkingLevel[],
	current: ThinkingLevel | undefined,
	draft: ThinkingLevel | undefined,
	history: ReadonlyMap<string, ThinkingLevel | undefined>,
): ThinkingLevel | undefined {
	if (allowed.length === 0) return undefined;
	if (draft !== undefined && allowed.includes(draft)) return draft;
	if (model !== undefined && history.has(modelKey(model))) {
		const historical = history.get(modelKey(model));
		return historical !== undefined && allowed.includes(historical) ? historical : allowed[0];
	}
	if (model === undefined) return current;
	return current !== undefined && allowed.includes(current) ? current : allowed[0];
}

export function formatCount(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return String(value);
}

/**
 * The model the session is on, even when the catalog does not list it.
 *
 * A session can be running a model the current catalog no longer advertises. Dropping
 * it from the list would leave the picker with no row for what is actually in use.
 */
export function currentModelInfo(
	models: ModelInfo[],
	current: ModelRef | undefined,
	level: ThinkingLevel | undefined,
): ModelInfo | undefined {
	if (!current) return undefined;
	return (
		models.find((model) => model.provider === current.provider && model.id === current.id) ?? {
			provider: current.provider,
			id: current.id,
			thinkingLevels: level ? [level] : [],
		}
	);
}

/**
 * Why a model cannot be chosen, or nothing when it can.
 *
 * A switch carries the context across unchanged, so a model whose window is smaller
 * than the conversation cannot take it.
 */
export function tooSmallReason(
	model: ModelInfo,
	contextTokens: number | undefined,
): string | undefined {
	if (contextTokens === undefined || model.contextWindow === undefined) return undefined;
	if (contextTokens <= model.contextWindow) return undefined;
	return "Context too small";
}
