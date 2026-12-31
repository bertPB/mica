import {
	MicaError,
	type TranscriptSearchQuery,
	type TranscriptSearchResult,
	type TranscriptSearchState,
} from "@mica/protocol";
import type { SearchSession } from "./search-index.ts";

export type { SearchSession } from "./search-index.ts";
export { escapeSearchQuery } from "./search-index.ts";
export type SearchWorkerRequest = {
	id: number;
	path: string;
	method: "refresh" | "query" | "removeSession" | "close";
	sessions?: SearchSession[];
	query?: TranscriptSearchQuery;
	sessionId?: string;
};
export type SearchWorkerResponse = {
	id?: number;
	state: TranscriptSearchState;
	parsedEntries: number;
	result?: TranscriptSearchResult;
	error?: { code?: string; message: string };
};

export class TranscriptSearch {
	#worker?: Worker;
	#state: TranscriptSearchState = { status: "idle" };
	#requestId = 0;
	#requests = new Map<
		number,
		{
			resolve: (result: TranscriptSearchResult | undefined) => void;
			reject: (error: Error) => void;
		}
	>();
	#pending?: Promise<void>;
	#closed = false;
	parsedEntries = 0;

	constructor(
		readonly path: string,
		private readonly sessions: () => Promise<SearchSession[]>,
	) {}

	get state(): TranscriptSearchState {
		return this.#pending && this.#state.status === "idle"
			? { status: "indexing", completed: 0, total: 0 }
			: { ...this.#state };
	}

	#send(
		method: SearchWorkerRequest["method"],
		args: Partial<SearchWorkerRequest> = {},
	): Promise<TranscriptSearchResult | undefined> {
		if (!this.#worker) {
			const worker = new Worker(new URL("./search-worker.ts", import.meta.url).href);
			worker.onmessage = (event: MessageEvent<SearchWorkerResponse>) => {
				const response = event.data;
				this.#state = response.state;
				this.parsedEntries = response.parsedEntries;
				if (response.id === undefined) return;
				const pending = this.#requests.get(response.id);
				this.#requests.delete(response.id);
				if (response.error)
					pending?.reject(
						response.error.code
							? new MicaError(
									response.error.code as ConstructorParameters<typeof MicaError>[0],
									response.error.message,
								)
							: new Error(response.error.message),
					);
				else pending?.resolve(response.result);
			};
			worker.onerror = (event) => {
				const error = new Error(event.message);
				this.#state = { status: "error", message: error.message };
				for (const pending of this.#requests.values()) pending.reject(error);
				this.#requests.clear();
				worker.terminate();
				this.#worker = undefined;
			};
			this.#worker = worker;
		}
		const id = ++this.#requestId;
		return new Promise((resolve, reject) => {
			this.#requests.set(id, { resolve, reject });
			this.#worker?.postMessage({
				...args,
				id,
				path: this.path,
				method,
			} satisfies SearchWorkerRequest);
		});
	}

	refresh(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		if (this.#pending) return this.#pending;
		this.#state = { status: "indexing", completed: 0, total: 0 };
		this.#pending = this.sessions()
			.then(async (sessions) => {
				await this.#send("refresh", { sessions });
			})
			.catch((error: unknown) => {
				this.#state = {
					status: "error",
					message: error instanceof Error ? error.message : String(error),
				};
			})
			.finally(() => {
				this.#pending = undefined;
			});
		return this.#pending;
	}

	async query(query: TranscriptSearchQuery): Promise<TranscriptSearchResult> {
		if (this.state.status !== "idle" && query.cursor)
			throw new MicaError("stale_cursor", "Search index is updating. Repeat the query.");
		if (this.#state.status === "error") return { state: this.state, hits: [], cursor: null };
		const result = (await this.#send("query", { query })) as TranscriptSearchResult;
		const state = this.state;
		return { ...result, state: state.status === "idle" ? result.state : state };
	}

	async removeSession(sessionId: string): Promise<void> {
		await this.#pending;
		await this.#send("removeSession", { sessionId });
	}

	async close(): Promise<void> {
		this.#closed = true;
		await this.#pending;
		if (this.#worker) {
			await this.#send("close");
			this.#worker.terminate();
			this.#worker = undefined;
		}
	}
}
