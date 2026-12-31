import { MicaError } from "@mica/protocol";
import type { SearchSession, SearchWorkerRequest, SearchWorkerResponse } from "./search.ts";
import { TranscriptSearchIndex } from "./search-index.ts";

let sessions: SearchSession[] = [];
let index: TranscriptSearchIndex | undefined;

self.addEventListener("message", async (event: MessageEvent<SearchWorkerRequest>) => {
	const request = event.data;
	index ??= new TranscriptSearchIndex(request.path, async () => sessions);
	const current = index;
	const report = (response: Partial<SearchWorkerResponse> = {}) =>
		postMessage({
			state: current.state,
			parsedEntries: current.parsedEntries,
			...response,
		} satisfies SearchWorkerResponse);
	let progress: ReturnType<typeof setInterval> | undefined;
	try {
		switch (request.method) {
			case "refresh":
				sessions = request.sessions ?? [];
				progress = setInterval(() => report(), 25);
				await current.refresh();
				break;
			case "query":
				if (!request.query) throw new Error("Search query is missing");
				report({ id: request.id, result: await current.query(request.query) });
				return;
			case "removeSession":
				if (!request.sessionId) throw new Error("Search session is missing");
				await current.removeSession(request.sessionId);
				break;
			case "close":
				await current.close();
				break;
		}
		report({ id: request.id });
	} catch (error) {
		report({
			id: request.id,
			error: {
				...(error instanceof MicaError ? { code: error.code } : {}),
				message: error instanceof Error ? error.message : String(error),
			},
		});
	} finally {
		if (progress !== undefined) clearInterval(progress);
	}
});
