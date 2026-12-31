import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { offeredModels, toModelInfo } from "@mica/agent-host/models";
import type { ModelCatalogResult, ModelCatalogStatus, ModelInfo } from "@mica/protocol";

export type ModelCatalogRuntime = {
	/*
	 * Base Pi's own model objects, not a looser shape. The mapper reads real
	 * fields off them, and a fake that is not the real shape is how the catalog
	 * came to report no effort levels at all.
	 */
	/** Read models that have working provider authentication. */
	getAvailable: (signal?: AbortSignal) => Promise<readonly Model<Api>[]>;
	/** Refresh Pi's model catalog and provider availability. */
	refresh: (signal?: AbortSignal) => ReturnType<ModelRuntime["refresh"]> | Promise<void>;
	/** Optional teardown for injected runtimes. Base Pi's runtime needs no close call. */
	close?: () => void;
};

export type ModelCatalogFactory = () => Promise<ModelCatalogRuntime>;
export type ModelCatalogUpdate = (sessionIds: string[], result: ModelCatalogResult) => void;

type CatalogEntry = {
	runtime: ModelCatalogRuntime;
	models: ModelInfo[];
	status: ModelCatalogStatus;
	sessions: Set<string>;
	refreshPromise: Promise<void> | null;
	refreshController: AbortController | null;
	nextRefreshAt: number | null;
};

const DEFAULT_AGENT_DIR = getAgentDir();
const REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const INCOMPLETE_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 5000;

async function defaultFactory(agentDir = DEFAULT_AGENT_DIR): Promise<ModelCatalogRuntime> {
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
		allowModelNetwork: false,
	});
	let retryIncomplete = false;
	return {
		getAvailable: (signal) => offeredModels(runtime, signal),
		refresh: async (signal) => {
			const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
			const result = await runtime.refresh({
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
				// Pi can mark a cached catalog as checked even when the request fails.
				force: retryIncomplete,
			});
			retryIncomplete = result.aborted || result.errors.size > 0;
			return result;
		},
	};
}

/**
 * The models this server can offer, which is one list for the whole server.
 *
 * ModelRuntime owns base Pi's credential store and model catalog, and both live in the
 * agent directory: `auth.json` and `models.json`. Neither depends on where a session
 * runs. This used to be a catalog per working directory, which meant one runtime, one
 * refresh and one snapshot for every project a person opened, all of them producing the
 * same list. It also left the new-session surface with a snapshot nothing would tell it
 * had been superseded, so a picker could sit on a stale list.
 *
 * What a project does decide is which model is *chosen* by default. That is a settings
 * read and stays with the caller, as does everything genuinely per-directory: agents,
 * skills and commands are still resolved against the session's own directory.
 *
 * The first available snapshot is read before the refresh starts, so a caller that does
 * not wait still gets a useful authenticated list.
 */
export class ModelCatalog {
	#entry: CatalogEntry | Promise<CatalogEntry> | undefined;
	#pending = new Set<Promise<CatalogEntry>>();
	#generation = 0;
	#closed = false;
	readonly #factory: ModelCatalogFactory;
	readonly #onUpdate?: ModelCatalogUpdate;

	constructor(
		options: {
			factory?: ModelCatalogFactory;
			onUpdate?: ModelCatalogUpdate;
			agentDir?: string;
		} = {},
	) {
		this.#factory =
			options.factory ?? (() => defaultFactory(options.agentDir ?? DEFAULT_AGENT_DIR));
		this.#onUpdate = options.onUpdate;
	}

	/** The catalog, remembering this session so a finished refresh reaches it. */
	async list(sessionId: string): Promise<ModelCatalogResult> {
		if (this.#closed) throw new Error("model catalog is closed");
		const entry = await this.#entryFor();
		if (this.#entry !== entry) return this.list(sessionId);
		entry.sessions.add(sessionId);

		this.#ensureRefresh(entry);
		return { models: entry.models, status: entry.status, hidden: [] };
	}

	/**
	 * The catalog for a surface that has no session to remember it by.
	 *
	 * A finished refresh is still announced, with no session ids on it, so the
	 * new-session surface can read the list again rather than keeping a snapshot
	 * it has no way to know is stale.
	 */
	async listDetached(options: { waitForRefresh?: boolean } = {}): Promise<ModelCatalogResult> {
		if (this.#closed) throw new Error("model catalog is closed");
		const entry = await this.#entryFor();
		if (this.#entry !== entry) return this.listDetached(options);

		this.#ensureRefresh(entry);
		if (options.waitForRefresh !== false && entry.refreshPromise) {
			await entry.refreshPromise;
			if (this.#entry !== entry) return this.listDetached(options);
		}
		return { models: entry.models, status: entry.status, hidden: [] };
	}

	/** Drop all context snapshots after a settings write. */
	invalidate(): void {
		this.#generation += 1;
		const held = this.#entry;
		if (held && !(held instanceof Promise)) {
			held.refreshController?.abort();
			held.runtime.close?.();
		}
		this.#entry = undefined;
	}

	async close(): Promise<void> {
		this.#closed = true;
		const pending = [...this.#pending];
		const held = this.#entry;
		const refreshes =
			held && !(held instanceof Promise) && held.refreshPromise ? [held.refreshPromise] : [];
		this.invalidate();
		await Promise.allSettled([...pending, ...refreshes]);
	}

	async #entryFor(): Promise<CatalogEntry> {
		const existing = this.#entry;
		if (existing) return existing instanceof Promise ? existing : existing;

		const generation = this.#generation;
		const pending = (async () => {
			let runtime: ModelCatalogRuntime | undefined;
			try {
				runtime = await this.#factory();
				const available = await runtime.getAvailable();
				const entry: CatalogEntry = {
					runtime,
					models: available.map(toModelInfo),
					status: "refreshing",
					sessions: new Set(),
					refreshPromise: null,
					refreshController: null,
					nextRefreshAt: null,
				};
				if (this.#closed || generation !== this.#generation) {
					throw new Error("model catalog was invalidated during bootstrap");
				}
				this.#entry = entry;
				return entry;
			} catch (error) {
				runtime?.close?.();
				throw error;
			}
		})();
		this.#entry = pending;
		this.#pending.add(pending);
		pending
			.finally(() => this.#pending.delete(pending))
			.catch(() => {
				if (this.#entry === pending) this.#entry = undefined;
			});
		return pending;
	}

	#ensureRefresh(entry: CatalogEntry): void {
		if (entry.refreshPromise || this.#closed) return;
		if (
			entry.status === "ready" &&
			entry.nextRefreshAt !== null &&
			Date.now() < entry.nextRefreshAt
		)
			return;
		entry.status = "refreshing";
		const generation = this.#generation;
		const controller = new AbortController();
		entry.refreshController = controller;
		entry.refreshPromise = (async () => {
			try {
				const outcome = await entry.runtime.refresh(controller.signal);
				const available = await entry.runtime.getAvailable(controller.signal);
				entry.models = available.map(toModelInfo);
				entry.status = "ready";
				entry.nextRefreshAt =
					Date.now() +
					(outcome && (outcome.aborted || outcome.errors.size > 0)
						? INCOMPLETE_REFRESH_INTERVAL_MS
						: REFRESH_INTERVAL_MS);
			} catch {
				if (!controller.signal.aborted) entry.status = "failed";
			}

			/*
			 * Not a `finally`, even though it always runs. The catch above takes every
			 * error, so nothing can be in flight here, and returning early from a
			 * `finally` is the shape that silently discards one.
			 */
			entry.refreshPromise = null;
			entry.refreshController = null;
			if (generation !== this.#generation || this.#closed || controller.signal.aborted) return;
			const result: ModelCatalogResult = {
				models: entry.models,
				status: entry.status,
				hidden: [],
			};
			/*
			 * Announced even with no sessions listening. The new-session surface has no
			 * session to be remembered by, and it is exactly the surface holding a
			 * snapshot taken before this refresh.
			 */
			this.#onUpdate?.([...entry.sessions], result);
		})();
	}
}

export function modelCatalogAgentDir(): string {
	return DEFAULT_AGENT_DIR;
}
