import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelInfo, ThinkingLevel } from "@mica/protocol";

/*
 * One model, in the shape the protocol speaks.
 *
 * This lives here, beside the host, because base Pi's model object is what it
 * describes. Two copies of this rule used to exist, one here and one in the
 * server's catalog, and the server's copy still read omp's field names after the
 * move to base Pi. It returned an empty effort list for every model, so the
 * composer offered no effort to pick. One producer cannot drift from itself.
 */

/**
 * The effort levels a session will accept, which are also the only ones that may be
 * looked up in base Pi's `thinkingLevelMap`.
 *
 * Base Pi additionally names `off` and `minimal`; neither is offered here, because a
 * session in this product always thinks.
 */
export const SESSION_THINKING_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];

/**
 * The effort levels a model will actually accept.
 *
 * A model that does not reason accepts none. Otherwise `thinkingLevelMap` is a
 * partial table of provider-specific names, in which `null` marks a level this
 * model refuses. A missing key means the level is supported under its own name,
 * so absence must not be read as refusal.
 */
export function thinkingLevelsFor(model: Model<Api>): ThinkingLevel[] {
	if (!model.reasoning) return [];
	return SESSION_THINKING_LEVELS.filter((level) => model.thinkingLevelMap?.[level] !== null);
}

/** Base Pi's model metadata, in the protocol's stable shape. */
export function toModelInfo(model: Model<Api>): ModelInfo {
	return {
		provider: model.provider,
		id: model.id,
		name: model.name,
		contextWindow: model.contextWindow,
		maxOutput: model.maxTokens,
		priceIn: model.cost.input,
		priceOut: model.cost.output,
		thinkingLevels: thinkingLevelsFor(model),
	};
}

const CODEX = "openai-codex";
const CODEX_MODELS_TTL_MS = 10 * 60_000;
/*
 * The endpoint also hides models newer than the client asking. Pi is not a Codex
 * release, so it asks as one that is newer than any: the question here is what the
 * account may use, and every model Pi knows was already filtered by Pi's own catalog.
 */
const CODEX_CLIENT_VERSION = "999.0.0";
let codexModels: { key: string; at: number; ids: Promise<Set<string> | undefined> } | undefined;

/**
 * The models a picker should offer: those with a credential, less the Codex models a
 * ChatGPT account is not entitled to.
 *
 * Pi's Codex catalog is one fixed list for every account, and a model outside the
 * account's plan fails only when a turn is sent ("not supported when using Codex with a
 * ChatGPT account"). The backend says which it allows, the same way the Codex CLI asks.
 * When that cannot be read, nothing is taken away: a list with a dud beats an empty one.
 */
export async function offeredModels(
	runtime: Pick<ModelRuntime, "getAvailable" | "getAuth">,
	signal?: AbortSignal,
): Promise<readonly Model<Api>[]> {
	const available = await (signal
		? runtime.getAvailable(undefined, { signal })
		: runtime.getAvailable());
	const codex = available.find((model) => model.provider === CODEX);
	if (!codex) return available;
	const allowed = await codexEntitlement(runtime, codex.baseUrl);
	if (!allowed) return available;
	return available.filter((model) => model.provider !== CODEX || allowed.has(model.id));
}

async function codexEntitlement(
	runtime: Pick<ModelRuntime, "getAuth">,
	baseUrl: string,
): Promise<Set<string> | undefined> {
	const token = (await runtime.getAuth(CODEX).catch(() => undefined))?.auth.apiKey;
	const account = token ? chatgptAccountId(token) : undefined;
	if (!token || !account) return undefined;
	const now = Date.now();
	if (codexModels?.key === account && now - codexModels.at < CODEX_MODELS_TTL_MS) {
		return codexModels.ids;
	}
	const ids = fetchCodexModels(baseUrl, token, account);
	codexModels = { key: account, at: now, ids };
	const result = await ids;
	// A failed read is not remembered, so the next listing asks again.
	if (!result && codexModels?.ids === ids) codexModels = undefined;
	return result;
}

async function fetchCodexModels(
	baseUrl: string,
	token: string,
	account: string,
): Promise<Set<string> | undefined> {
	try {
		const response = await fetch(
			`${baseUrl.replace(/\/+$/, "")}/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
			{
				headers: { authorization: `Bearer ${token}`, "chatgpt-account-id": account },
				signal: AbortSignal.timeout(5_000),
			},
		);
		if (!response.ok) return undefined;
		const body = (await response.json()) as { models?: { slug?: unknown }[] };
		const slugs = (body.models ?? []).flatMap((model) =>
			typeof model.slug === "string" ? [model.slug] : [],
		);
		return slugs.length > 0 ? new Set(slugs) : undefined;
	} catch {
		return undefined;
	}
}

function chatgptAccountId(token: string): string | undefined {
	try {
		const part = token.split(".")[1] ?? "";
		const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<
			string,
			unknown
		>;
		const claim = payload["https://api.openai.com/auth"] as
			| { chatgpt_account_id?: unknown }
			| undefined;
		return typeof claim?.chatgpt_account_id === "string" ? claim.chatgpt_account_id : undefined;
	} catch {
		return undefined;
	}
}
