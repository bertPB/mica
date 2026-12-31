import { type HistoryAnchor, MicaError } from "@mica/protocol";
import { ReadOnlySessions } from "./read-only-session.ts";
import type { HistoryPageOptions } from "./source-history.ts";
import { SessionStore, type SessionStoreOptions } from "./store.ts";

type ReadMethod =
	| "list"
	| "resolveHistoryAnchor"
	| "readHistory"
	| "readHistoryPage"
	| "readCompactedHistoryPage"
	| "readCompactedHistory"
	| "readBranchPoints"
	| "readPersistedModel"
	| "readModelChanges"
	| "readAgentRuns"
	| "readStats"
	| "readToolResult";

type WorkerRequest =
	| {
			type: "init";
			options: Pick<
				SessionStoreOptions,
				"sessionsRoot" | "extraRoots" | "blobsDir" | "agentDir" | "scanCachePath"
			>;
	  }
	| {
			type: "read";
			id: string;
			method: ReadMethod;
			sessionPath: string;
			leafId?: string | null;
			cwd?: string;
			page?: HistoryPageOptions;
			toolCallId?: string;
			anchor?: HistoryAnchor;
			listOptions?: { cwd?: string; requireComplete?: boolean };
	  };

let store: SessionStore | undefined;
let options: Extract<WorkerRequest, { type: "init" }>["options"] | undefined;
let readOnly: ReadOnlySessions | undefined;
let queue = Promise.resolve();

async function read(request: Extract<WorkerRequest, { type: "read" }>): Promise<void> {
	try {
		if (!store) throw new Error("transcript worker is not initialized");
		let result: unknown;
		switch (request.method) {
			case "list":
				result = await store.list(request.listOptions);
				break;
			case "resolveHistoryAnchor":
				if (!request.anchor) throw new Error("resolveHistoryAnchor needs an anchor");
				result = await store.resolveHistoryAnchor(
					request.sessionPath,
					request.anchor,
					request.page?.limit,
					request.leafId,
				);
				break;
			case "readHistory":
				result = await store.readHistory(request.sessionPath, request.leafId);
				break;
			case "readHistoryPage":
				result = await store.readHistoryPage(
					request.sessionPath,
					request.page ?? {},
					request.leafId,
				);
				break;
			case "readCompactedHistoryPage":
				result = await store.readCompactedHistoryPage(
					request.sessionPath,
					request.page ?? {},
					request.leafId,
				);
				break;
			case "readCompactedHistory":
				result = await store.readCompactedHistory(request.sessionPath, request.leafId);
				break;
			case "readBranchPoints":
				result = await store.readBranchPoints(request.sessionPath, request.leafId);
				break;
			case "readPersistedModel":
				result = await store.readPersistedModel(request.sessionPath);
				break;
			case "readModelChanges":
				result = await store.readModelChanges(request.sessionPath);
				break;
			case "readToolResult":
				if (request.toolCallId === undefined) throw new Error("readToolResult needs a toolCallId");
				result = await store.readToolResult(request.sessionPath, request.toolCallId);
				break;
			case "readAgentRuns":
				result = await store.readAgentRuns(request.sessionPath);
				break;
			case "readStats":
				if (!options?.agentDir || !options.sessionsRoot || request.cwd === undefined)
					throw new Error("transcript worker cannot read stats without an agent directory");
				readOnly ??= new ReadOnlySessions({
					agentDir: options.agentDir,
					sessionsRoot: options.sessionsRoot,
					onWarn: (message, detail) => postMessage({ type: "warn", message, detail }),
				});
				result = await readOnly.readStats(request.sessionPath, request.cwd);
				break;
		}
		postMessage({ id: request.id, result });
	} catch (error) {
		postMessage({
			id: request.id,
			error:
				error instanceof MicaError
					? { code: error.code, message: error.message }
					: { message: error instanceof Error ? error.message : String(error) },
		});
	}
}

self.addEventListener("message", (event: MessageEvent<WorkerRequest>) => {
	const request = event.data;
	if (request.type === "init") {
		options = request.options;
		store = new SessionStore(request.options);
		return;
	}
	queue = queue.then(() => read(request));
});
