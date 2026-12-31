/**
 * Read provider quota for this machine.
 *
 * The credentials are base Pi's, and so is the hard part. `ModelRuntime.getAuth`
 * returns the bearer a request would use and refreshes it first when it has expired,
 * writing the new credential back under its own lock. Nothing here mints, refreshes,
 * or stores a token: this asks for the same bearer a turn would use and spends it on
 * the provider's quota endpoint.
 *
 * Only OAuth subscriptions are asked. These endpoints report what a plan has left,
 * which is a question an API key has no answer to.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { ModelRuntime, readStoredCredential } from "@earendil-works/pi-coding-agent";
import type { UsageReport } from "@mica/protocol";
import { mapAnthropicUsage, mapCodexUsage } from "./providers.ts";

/**
 * The part of `ModelRuntime` this needs, so a test can supply one without a store.
 *
 * Deliberately not `isUsingOAuth`. That answer is built while the runtime refreshes
 * its catalog on creation, and this runtime is made with `refreshOnCreate: false`, so
 * it reports false for a provider that is signed in and working. Whether a credential
 * is OAuth is read from the credential itself instead.
 */
export type ProviderAuthRuntime = {
	getAuth: (
		providerId: string,
		overrides?: { signal?: AbortSignal },
	) => Promise<{ auth: unknown } | undefined>;
};

/**
 * What one provider gave back.
 *
 * A provider that was never asked and a provider that was asked and failed both
 * end up with no report, and the difference decides whether the answer is worth
 * keeping. Without it a provider that is briefly unreachable is indistinguishable
 * from one you have not signed in to.
 */
type ProviderOutcome =
	| { kind: "report"; report: UsageReport }
	| { kind: "skipped" }
	| { kind: "failed" };

type ProviderSpec = {
	id: string;
	url: string;
	/** Extra request headers, given the stored credential for identity fields. */
	headers: (credential: Record<string, unknown> | undefined) => Record<string, string>;
	map: (payload: unknown, fetchedAt: number) => UsageReport | undefined;
};

const PROVIDERS: readonly ProviderSpec[] = [
	{
		id: "anthropic",
		url: "https://api.anthropic.com/api/oauth/usage",
		headers: () => ({ "anthropic-beta": "oauth-2025-04-20" }),
		map: mapAnthropicUsage,
	},
	{
		id: "openai-codex",
		url: "https://chatgpt.com/backend-api/wham/usage",
		/*
		 * Without the account header the response still arrives, but with `account_id`
		 * blank. The stored credential is the only place that id exists before the
		 * call, so it is read from there rather than left out.
		 */
		headers: (credential): Record<string, string> => {
			const accountId = credential?.accountId;
			if (typeof accountId !== "string" || accountId.length === 0) return {};
			return { "ChatGPT-Account-Id": accountId };
		},
		map: mapCodexUsage,
	},
];

const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CACHE_MS = 60_000;

export type ProviderQuotaOptions = {
	/** Base Pi's agent directory, holding `auth.json`. */
	agentDir: string;
	/** Injected for tests; the real one is created from `agentDir` on first read. */
	runtime?: ProviderAuthRuntime;
	fetch?: typeof globalThis.fetch;
	now?: () => number;
	/** How long a report stays fresh. A panel that reopens should not refetch. */
	cacheMs?: number;
	/** How long one provider has to hand over a bearer and answer. */
	timeoutMs?: number;
	/** Reports a provider that could not be read. One failure never fails the rest. */
	onWarn?: (message: string, detail: Record<string, unknown>) => void;
	/** Injected for tests, so no file has to exist. */
	readCredential?: (providerId: string) => Record<string, unknown> | undefined;
	onReports?: (reports: UsageReport[]) => void;
};

/**
 * Reads every configured provider once and holds the answer briefly.
 *
 * Concurrent callers share one in-flight read. Without that, opening the panel while
 * it is already loading would start a second set of provider calls, and a refresh is
 * a network round trip to each provider.
 */
export class ProviderQuota {
	readonly #options: ProviderQuotaOptions;
	readonly #fetch: typeof globalThis.fetch;
	readonly #now: () => number;
	readonly #cacheMs: number;
	readonly #timeoutMs: number;
	#runtime: ProviderAuthRuntime | Promise<ProviderAuthRuntime> | undefined;
	#cached: { at: number; reports: UsageReport[] } | undefined;
	#inFlight: Promise<UsageReport[]> | undefined;

	constructor(options: ProviderQuotaOptions) {
		this.#options = options;
		this.#fetch = options.fetch ?? globalThis.fetch;
		this.#now = options.now ?? Date.now;
		this.#cacheMs = options.cacheMs ?? DEFAULT_CACHE_MS;
		this.#timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
		this.#runtime = options.runtime;
	}

	/** Discard the held answer, so the next read goes back to the providers. */
	invalidate(): void {
		this.#cached = undefined;
	}

	async read(signal?: AbortSignal): Promise<UsageReport[]> {
		const cached = this.#cached;
		if (cached !== undefined && this.#now() - cached.at < this.#cacheMs) return cached.reports;
		if (this.#inFlight !== undefined) return this.#inFlight;

		const run = this.#readAll(signal).finally(() => {
			this.#inFlight = undefined;
		});
		this.#inFlight = run;
		return run;
	}

	async #readAll(signal?: AbortSignal): Promise<UsageReport[]> {
		const runtime = await this.#resolveRuntime();
		if (runtime === undefined) return [];

		const settled = await Promise.all(
			PROVIDERS.map((provider) => this.#readProvider(provider, runtime, signal)),
		);
		const reports = settled.flatMap((outcome) =>
			outcome.kind === "report" ? [outcome.report] : [],
		);
		/*
		 * Only a complete answer is held. Caching a short one would drop a provider
		 * from the panel for the whole cache window, with nothing on screen to say a
		 * request had failed, and the next read would be served from the same hole.
		 */
		if (!settled.some((outcome) => outcome.kind === "failed")) {
			this.#cached = { at: this.#now(), reports };
		}
		this.#options.onReports?.(reports);
		return reports;
	}

	async #resolveRuntime(): Promise<ProviderAuthRuntime | undefined> {
		if (this.#runtime === undefined) {
			this.#runtime = ModelRuntime.create({
				authPath: join(this.#options.agentDir, "auth.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			}).then((runtime) => runtime as ProviderAuthRuntime);
		}
		try {
			this.#runtime = await this.#runtime;
			return this.#runtime;
		} catch (error) {
			this.#warn("provider quota runtime unavailable", { error: String(error) });
			// Left unset so a later read can try again rather than failing forever.
			this.#runtime = undefined;
			return undefined;
		}
	}

	async #readProvider(
		provider: ProviderSpec,
		runtime: ProviderAuthRuntime,
		signal?: AbortSignal,
	): Promise<ProviderOutcome> {
		/*
		 * The deadline is built before anything is awaited, so it covers the bearer as
		 * well as the request. `getAuth` refreshes an expired token over the network,
		 * and base Pi imposes no deadline of its own when it is given no signal, so a
		 * refresh that never answers would otherwise leave this read pending for the
		 * life of the process and every later read waiting behind it.
		 */
		const timeout = AbortSignal.timeout(this.#timeoutMs);
		const deadline = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
		try {
			const credential = this.#options.readCredential
				? this.#options.readCredential(provider.id)
				: (readStoredCredential(provider.id, join(this.#options.agentDir, "auth.json")) as
						| Record<string, unknown>
						| undefined);
			/*
			 * These endpoints report what a subscription has left, which is a question an
			 * API key has no answer to. Asking anyway would spend a request to be refused.
			 */
			if (credential?.type !== "oauth") return { kind: "skipped" };

			const bearer = await this.#bearerFor(provider.id, runtime, deadline);
			if (bearer === undefined) return { kind: "skipped" };

			const response = await this.#fetch(provider.url, {
				headers: {
					authorization: `Bearer ${bearer}`,
					...provider.headers(credential),
				},
				signal: deadline,
			});
			if (!response.ok) {
				this.#warn("provider quota request failed", {
					provider: provider.id,
					status: response.status,
				});
				return { kind: "failed" };
			}
			const report = provider.map(await response.json(), this.#now());
			if (report) {
				const identity =
					typeof credential.accountId === "string" && credential.accountId
						? `oauth:${credential.accountId}`
						: `profile:${join(this.#options.agentDir, "auth.json")}:oauth`;
				report.metadata = {
					...report.metadata,
					credentialFingerprint: createHash("sha256")
						.update(JSON.stringify([provider.id, identity]))
						.digest("hex"),
				};
			}
			// A payload that maps to nothing is a read that did not work, not an empty plan.
			return report === undefined ? { kind: "failed" } : { kind: "report", report };
		} catch (error) {
			this.#warn("provider quota request errored", {
				provider: provider.id,
				error: String(error),
			});
			return { kind: "failed" };
		}
	}

	/**
	 * OAuth bearers arrive on the `apiKey` field.
	 *
	 * Base Pi hands back whatever a request would send, and for a subscription that
	 * is the access token rather than a key. The name is base Pi's, not a mistake.
	 */
	async #bearerFor(
		providerId: string,
		runtime: ProviderAuthRuntime,
		signal: AbortSignal,
	): Promise<string | undefined> {
		const result = await runtime.getAuth(providerId, { signal });
		const auth = result?.auth;
		if (auth === null || typeof auth !== "object") return undefined;
		const apiKey = (auth as { apiKey?: unknown }).apiKey;
		return typeof apiKey === "string" && apiKey.length > 0 ? apiKey : undefined;
	}

	#warn(message: string, detail: Record<string, unknown>): void {
		this.#options.onWarn?.(message, detail);
	}
}
