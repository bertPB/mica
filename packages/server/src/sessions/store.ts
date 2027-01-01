/**
 * Session storage without attaching an agent.
 *
 * Listing and reading history never spawns an agent. That is the whole point: a
 * sidebar showing fifty conversations must not start fifty processes.
 *
 * The listing is ours. It used to be omp's `listSessionsReadOnly`, which read
 * every transcript to build its answer and then reported a message count we had
 * to throw away and recompute. Now one pass over each file, cached by size and
 * modification time, produces everything a listing needs. See `message-count.ts`.
 */

import type { Dirent } from "node:fs";
import {
	link,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
	buildContextEntries,
	type FileEntry,
	type SessionEntry,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { recordedMessages, withCompactionDetails } from "@mica/agent-host/messages";
import {
	type AgentRun,
	agentRunsFromEntries,
	type BranchNavigation,
	type BranchPoint,
	type ChatMessage,
	compactedMessageId,
	type DirectoryListing,
	type ErrorCode,
	type GitHubRef,
	GitHubRefSchema,
	gitHubRefUrl,
	type HistoryAnchor,
	MicaError,
	type ModelChange,
	type ModelRef,
	type ResolvedHistoryAnchor,
	type SessionStats,
	type SessionSummary,
	type ThinkingLevel,
	ThinkingLevelSchema,
	type TranscriptSearchQuery,
	type TranscriptSearchResult,
} from "@mica/protocol";
import { type ListedSession, toChatMessages, toSessionSummary } from "../agent/mapper.ts";
import { ompAgentDir, ompBlobsDir } from "../omp-dirs.ts";
import { inlineBlobImages } from "./blobs.ts";
import { readEntries } from "./entries.ts";
import { errorStringField } from "./git-exec.ts";
import { importedPathFor, importForContinuation } from "./import.ts";
import { type SessionScan, SessionScans } from "./message-count.ts";
import {
	DEFAULT_COMPACTED_PAGE_LIMIT,
	DEFAULT_PAGE_LIMIT,
	pageByTurns,
	type UnpositionedMessagePage,
} from "./paging.ts";
import { RepoLookup } from "./repo.ts";
import { TranscriptSearch } from "./search.ts";
import { type HistoryPageOptions, SourceHistory } from "./source-history.ts";
import { readContextEntries, transcriptHasCompaction } from "./transcript-index.ts";
import {
	type ActiveWorkspace,
	consumeCreatedWorktree,
	inspectActiveWorkspace,
	isSameRepository,
	type OwnedWorkspace,
	prepareBranchWorkspace,
	validateWorktreeTarget,
} from "./workspace.ts";

export type SessionStoreOptions = {
	/**
	 * Root holding one directory per project, each with `*.jsonl` sessions.
	 *
	 * Defaults to omp's own location. Note that omp's `listAllSessions` helper
	 * hardcodes that path and ignores a custom session dir, so it is unusable for
	 * a server that may be pointed elsewhere (tests especially) — we walk the root
	 * ourselves instead.
	 */
	sessionsRoot?: string;
	/** Blob storage paired with the session files. Defaults to omp's own blob directory. */
	blobsDir?: string;
	/**
	 * Further session roots to list.
	 *
	 * The agent host only writes to `sessionsRoot`; an explicit delete may remove a
	 * listed session from any root configured here. This keeps old conversations visible
	 * and removable while keeping them out of the host's write path.
	 */
	extraRoots?: readonly string[];
	/**
	 * Where to keep what has already been scanned.
	 *
	 * Without it the first listing after every start reads every transcript,
	 * which was 1128 MB and 7.6 seconds on one real store. Left unset, the cache
	 * lives only for this process, which is what tests want.
	 */
	scanCachePath?: string;
	readInWorker?: boolean;
	/** Base Pi's directory, which the worker needs to read a detached session's stats. */
	agentDir?: string;
	workerIdleTimeoutMs?: number;
	onWorkerWarn?: (message: string, detail?: Record<string, string>) => void;
	searchIndexPath?: string;
};

const EXECUTION_PLAN_FILE = "PLAN.md";
const MAX_GITHUB_LINKS = 20;

/** Browser file-link namespace, not an agent-readable filesystem path. */
export const EXECUTION_PLAN_LOCAL_PATH = `local://${EXECUTION_PLAN_FILE}`;

/** Where the approved plan is persisted for the session that executes it. */
export function executionPlanPath(sessionPath: string): string {
	return join(sessionPath.replace(/\.jsonl$/, ""), "local", EXECUTION_PLAN_FILE);
}

function modelRefFromSelector(selector: string): ModelRef | null {
	const separator = selector.indexOf("/");
	if (separator <= 0 || separator === selector.length - 1) return null;
	return {
		provider: selector.slice(0, separator),
		id: selector.slice(separator + 1),
	};
}

/**
 * The model a `model_change` entry names, whichever shape wrote it.
 *
 * omp puts one `provider/id` selector in `model`. Base Pi puts `provider` and
 * `modelId` in separate fields. The agent host writes base Pi's shape, and older
 * omp transcripts on disk carry the other one, so a reader has to know both.
 *
 * Narrowed with `in` rather than cast, because the declared type comes from omp
 * and would quietly claim base Pi's fields do not exist.
 */
function modelRefFromModelChange(entry: SessionEntry): ModelRef | null {
	if ("model" in entry && typeof entry.model === "string") {
		return modelRefFromSelector(entry.model);
	}
	if ("provider" in entry && "modelId" in entry) {
		const { provider, modelId } = entry;
		if (
			typeof provider === "string" &&
			provider.length > 0 &&
			typeof modelId === "string" &&
			modelId.length > 0
		) {
			return { provider, id: modelId };
		}
	}
	return null;
}

/**
 * The role an omp `model_change` carried, if any.
 *
 * omp distinguished a default route from a fallback one. Base Pi records
 * neither, so a change it wrote is a deliberate choice by definition. Narrowed
 * with `in`, because the declared type is base Pi's and does not admit a field
 * only omp ever wrote.
 */
function modelChangeRole(entry: SessionEntry): string | undefined {
	if (!("role" in entry)) return undefined;
	const { role } = entry;
	return typeof role === "string" ? role : undefined;
}

/** Everything but the header, which is the only entry with no place in the tree. */
function sessionEntriesOf(entries: FileEntry[]): SessionEntry[] {
	return entries.filter((entry): entry is SessionEntry => entry.type !== "session");
}

function branchPath(entries: FileEntry[], leafId?: string | null): SessionEntry[] {
	const sessionEntries = entries.filter((entry): entry is SessionEntry => entry.type !== "session");
	const byId = new Map(sessionEntries.map((entry) => [entry.id, entry]));
	const path: SessionEntry[] = [];
	const seen = new Set<string>();
	let current =
		leafId === undefined
			? sessionEntries[sessionEntries.length - 1]
			: leafId === null
				? undefined
				: byId.get(leafId);

	while (current && !seen.has(current.id)) {
		seen.add(current.id);
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}

	return path.reverse();
}

function currentBranch(entries: FileEntry[]): SessionEntry[] {
	return branchPath(entries);
}

function userMessageText(entry: SessionEntry): string | null {
	if (entry.type !== "message" || entry.message.role !== "user") return null;
	if (typeof entry.message.content === "string") return entry.message.content;
	return entry.message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("");
}

/**
 * For every entry, the newest entry anywhere below it. Sibling navigation jumps to
 * that, so choosing a branch lands on its latest turn rather than its first.
 *
 * One post-order walk: a node's answer is the newest of itself and its children's
 * answers, so each entry is visited once. An earlier version restarted the walk from
 * every entry, which on a linear conversation of n turns visits n²/2 nodes — 47 s of
 * blocked event loop for a 22,000-entry transcript, paid on every open.
 */
function branchTargetIds(entries: SessionEntry[]): Map<string, string> {
	const children = new Map<string | null, SessionEntry[]>();
	const order = new Map(entries.map((entry, index) => [entry.id, index]));
	for (const entry of entries) {
		const siblings = children.get(entry.parentId);
		if (siblings) siblings.push(entry);
		else children.set(entry.parentId, [entry]);
	}

	const targets = new Map<string, string>();
	const onStack = new Set<string>();
	for (const start of entries) {
		if (targets.has(start.id)) continue;
		const stack: { entry: SessionEntry; expanded: boolean }[] = [{ entry: start, expanded: false }];
		onStack.add(start.id);
		while (stack.length > 0) {
			const frame = stack[stack.length - 1];
			if (!frame) break;
			const own = children.get(frame.entry.id) ?? [];
			if (!frame.expanded) {
				frame.expanded = true;
				for (const child of own) {
					// A malformed file can repeat an id or close a cycle; neither may loop.
					if (targets.has(child.id) || onStack.has(child.id)) continue;
					onStack.add(child.id);
					stack.push({ entry: child, expanded: false });
				}
				continue;
			}
			stack.pop();
			onStack.delete(frame.entry.id);
			let target = frame.entry.id;
			let targetOrder = order.get(target) ?? -1;
			for (const child of own) {
				const childTarget = targets.get(child.id) ?? child.id;
				const childOrder = order.get(childTarget) ?? -1;
				if (childOrder > targetOrder) {
					target = childTarget;
					targetOrder = childOrder;
				}
			}
			targets.set(frame.entry.id, target);
		}
	}
	return targets;
}

function branchPointNavigation(
	entry: SessionEntry,
	userSiblings: readonly SessionEntry[],
	targets: ReadonlyMap<string, string>,
): BranchNavigation | undefined {
	if (userSiblings.length < 2) return undefined;
	const position = userSiblings.findIndex((sibling) => sibling.id === entry.id);
	if (position < 0) return undefined;
	const previous = userSiblings[position - 1];
	const next = userSiblings[position + 1];
	return {
		position: position + 1,
		total: userSiblings.length,
		...(previous ? { previousEntryId: targets.get(previous.id) ?? previous.id } : {}),
		...(next ? { nextEntryId: targets.get(next.id) ?? next.id } : {}),
	};
}

function branchPointsFor(entries: FileEntry[], leafId?: string | null): BranchPoint[] {
	const sessionEntries = entries.filter((entry): entry is SessionEntry => entry.type !== "session");
	const active = branchPath(entries, leafId);
	const siblingsByParent = new Map<string | null, SessionEntry[]>();
	const targets = branchTargetIds(sessionEntries);
	for (const entry of sessionEntries) {
		if (userMessageText(entry) === null) continue;
		const siblings = siblingsByParent.get(entry.parentId);
		if (siblings) siblings.push(entry);
		else siblingsByParent.set(entry.parentId, [entry]);
	}

	return active.flatMap((entry) => {
		const text = userMessageText(entry);
		if (text === null || text.length === 0) return [];
		const branch = branchPointNavigation(
			entry,
			siblingsByParent.get(entry.parentId) ?? [],
			targets,
		);
		return [{ entryId: entry.id, text, ...(branch ? { branch } : {}) }];
	});
}

function persistedDefaultModel(entries: FileEntry[]): ModelRef | null {
	let model: ModelRef | null = null;
	let hasExplicitDefault = false;

	for (const entry of currentBranch(entries)) {
		if (entry.type === "model_change") {
			if ((modelChangeRole(entry) ?? "default") === "default") {
				hasExplicitDefault = true;
				model = modelRefFromModelChange(entry);
			}
			continue;
		}

		// Sessions written before model_change existed can still expose the last
		// concrete assistant route without pretending it is a current live state.
		if (!hasExplicitDefault && entry.type === "message" && entry.message.role === "assistant") {
			const message = entry.message as unknown as Record<string, unknown>;
			const provider = message.provider;
			const id = message.model;
			if (
				typeof provider === "string" &&
				provider.length > 0 &&
				typeof id === "string" &&
				id.length > 0
			) {
				model = { provider, id };
			}
		}
	}

	return model;
}

/**
 * Extract model switches from the active branch.
 *
 * Session entries use ISO timestamps and `provider/model` selectors, while the wire
 * contract uses Unix milliseconds and a structured model reference. Invalid or
 * incomplete entries are ignored rather than making an otherwise readable transcript
 * fail.
 */
function persistedModelChanges(entries: FileEntry[]): ModelChange[] {
	const branch = currentBranch(entries);
	const changes: ModelChange[] = [];
	let previous: ModelRef | undefined;
	let pendingThinkingIndex: number | undefined;
	// Pi writes `thinking_level_change` only when the level moves, so a `model_change`
	// that re-applies a model (a reopen does) inherits the level already in effect.
	let thinkingLevel: ThinkingLevel | undefined;
	const userTurns = branch.filter(
		(entry) => entry.type === "message" && entry.message.role === "user",
	).length;

	for (let index = 0; index < branch.length; index += 1) {
		const entry = branch[index];
		if (!entry) continue;
		if (entry.type === "message") {
			pendingThinkingIndex = undefined;
			continue;
		}
		if (entry.type === "thinking_level_change") {
			const level = ThinkingLevelSchema.safeParse(entry.thinkingLevel);
			if (!level.success) continue;
			thinkingLevel = level.data;
			const current =
				pendingThinkingIndex === undefined ? undefined : changes[pendingThinkingIndex];
			if (pendingThinkingIndex !== undefined && current)
				changes[pendingThinkingIndex] = { ...current, thinkingLevel };
			continue;
		}
		if (entry.type !== "model_change") continue;
		const to = modelRefFromModelChange(entry);
		const timestamp = Date.parse(entry.timestamp);
		if (!to || !Number.isFinite(timestamp)) continue;
		const raw = entry as unknown as Record<string, unknown>;
		const level = ThinkingLevelSchema.safeParse(raw.thinkingLevel ?? raw.effort ?? raw.configured);
		if (level.success) thinkingLevel = level.data;
		const userTurnsAfter = branch
			.slice(index + 1)
			.filter((next) => next.type === "message" && next.message.role === "user").length;
		const actor = modelChangeRole(entry) === "fallback" ? "auto" : "you";
		changes.push({
			id: entry.id,
			timestamp,
			...(previous ? { from: previous } : {}),
			to,
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			actor,
			...(userTurns > 0 ? { turnsAgo: userTurnsAfter } : {}),
		});
		pendingThinkingIndex = changes.length - 1;
		previous = to;
	}

	return changes.filter((change, index) => {
		if (!change.from) return false;
		const prior = changes[index - 1];
		return (
			!prior ||
			prior.to.provider !== change.to.provider ||
			prior.to.id !== change.to.id ||
			prior.thinkingLevel !== change.thinkingLevel
		);
	});
}
/**
 * One conversation, as a listing describes it.
 *
 * Everything except the two file facts comes from the scan. A transcript with no
 * header cannot be listed, because it has no id and no working directory, and a
 * conversation without those is not one a client can open.
 *
 * A helper's own transcript is not a conversation either. The subagents extension
 * gives every helper a session of its own, in the same store, and listing those put
 * work nobody started in the sidebar. Base Pi writes a parent for a fork as well, so
 * the parent alone does not say which is which: a helper is also named before it
 * holds a message, because the extension names it at birth and a person renames a
 * conversation they have read.
 */
function listedFrom(
	path: string,
	size: number,
	modifiedAt: number,
	scan: SessionScan,
): ListedSession | undefined {
	const header = scan.header;
	if (header === undefined) return undefined;
	if (header.parentSessionPath !== undefined && scan.namedAtBirth === true) return undefined;
	return {
		id: header.id,
		path,
		cwd: header.cwd,
		...(scan.experience === undefined ? {} : { experience: scan.experience }),
		...(scan.target === undefined ? {} : { target: scan.target }),
		created: new Date(header.created === 0 ? modifiedAt : header.created),
		modified: new Date(modifiedAt),
		messageCount: scan.messages,
		size,
		...(scan.name ? { title: scan.name } : {}),
		...(header.parentSessionPath ? { parentSessionPath: header.parentSessionPath } : {}),
		...(scan.firstMessage ? { firstMessage: scan.firstMessage } : {}),
	};
}

/**
 * The name the subagents extension gives a helper: `<agent type>#<id>`.
 *
 * Taken from what the extension really writes, `general-purpose#428b8802`. It is the
 * one part of a helper's header that a person renaming their own conversation does
 * not reproduce, so it is what separates a helper from a fork.
 */
function isHelperName(name: string | undefined): boolean {
	return name !== undefined && /^[^#]+#[0-9A-Za-z]+$/u.test(name);
}

/** Transcripts whose model metadata is kept parsed; the oldest goes when one more arrives. */
const METADATA_CACHE_LIMIT = 256;
/** Transcripts whose archive is kept built. Few, because an archive can be large. */
const ARCHIVE_CACHE_LIMIT = 4;

type TranscriptMetadata = {
	key: string;
	model: ModelRef | null;
	changes: ModelChange[];
	runs: Record<string, AgentRun>;
};

type TranscriptWorkerMethod =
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

type TranscriptWorkerMessage = {
	type: "read";
	id: string;
	method: TranscriptWorkerMethod;
	sessionPath: string;
	leafId?: string | null;
	cwd?: string;
	page?: HistoryPageOptions;
	toolCallId?: string;
	anchor?: HistoryAnchor;
	listOptions?: { cwd?: string; requireComplete?: boolean };
};

type TranscriptWorkerInit = {
	type: "init";
	options: {
		sessionsRoot: string;
		extraRoots: readonly string[];
		blobsDir: string;
		agentDir?: string;
		scanCachePath?: string;
	};
};

type TranscriptWorkerResponse =
	| { id: string; result?: unknown; error?: { code?: ErrorCode; message: string } }
	| { type: "warn"; message: string; detail?: Record<string, string> };

type PendingTranscriptRead = {
	resolve: (value: unknown) => void;
	reject: (error: unknown) => void;
};

type RefableWorker = Worker & { ref: () => void; unref: () => void };

// ponytail: one worker serializes reads to cap peak memory; add a pool only if queueing becomes the bottleneck.

export class SessionStore {
	#sessionsRoot: string;
	#extraRoots: readonly string[];
	#blobsDir: string;
	#readInWorker: boolean;
	#agentDir: string | undefined;
	#workerIdleTimeoutMs: number;
	#workerIdleTimer: ReturnType<typeof setTimeout> | undefined;
	#onWorkerWarn: SessionStoreOptions["onWorkerWarn"];
	#transcriptWorker: RefableWorker | undefined;
	#pendingTranscriptReads = new Map<string, PendingTranscriptRead>();
	#nextTranscriptReadId = 0;
	#closed = false;
	#metadata = new Map<string, TranscriptMetadata>();
	#sourceHistory = new SourceHistory();
	#activeHistory?: { key: string; mapped: ReturnType<typeof toChatMessages> };
	#search?: TranscriptSearch;
	#searchIndexPath: string;
	/**
	 * The archive of the few transcripts most recently paged through, by file version.
	 *
	 * A reader scrolls the archive five turns at a time and each page used to rebuild
	 * all of it. A handful is enough: the pages of one conversation come in a burst.
	 * Messages rather than stubs, because that is the part that costs to build; kept
	 * small because an archive can be large.
	 */
	#archives = new Map<string, { key: string; messages: ChatMessage[] }>();
	#scans: SessionScans;
	#repos = new RepoLookup();
	#scanCachePath: string | undefined;
	#listing = new Map<
		string | undefined,
		Promise<{ sessions: SessionSummary[]; skippedProjects: number }>
	>();
	#githubWrites = new Map<string, Promise<unknown>>();

	constructor(options: SessionStoreOptions = {}) {
		this.#sessionsRoot = options.sessionsRoot ?? join(ompAgentDir(), "sessions");
		this.#extraRoots = options.extraRoots ?? [];
		this.#blobsDir = options.blobsDir ?? ompBlobsDir();
		this.#readInWorker = options.readInWorker ?? false;
		this.#agentDir = options.agentDir;
		this.#onWorkerWarn = options.onWorkerWarn;
		this.#workerIdleTimeoutMs = options.workerIdleTimeoutMs ?? 30_000;
		this.#scanCachePath = options.scanCachePath;
		this.#searchIndexPath = options.searchIndexPath ?? ":memory:";
		this.#scans = new SessionScans(
			options.scanCachePath !== undefined ? { cachePath: options.scanCachePath } : {},
		);
	}

	async searchTranscripts(query: TranscriptSearchQuery): Promise<TranscriptSearchResult> {
		this.#search ??= new TranscriptSearch(this.#searchIndexPath, async () => {
			const listed = await this.list();
			if (listed.skippedProjects > 0)
				throw new Error(`Could not index ${listed.skippedProjects} session directories.`);
			return listed.sessions;
		});
		if (!query.cursor) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					this.#search.refresh(),
					new Promise<void>((resolve) => {
						timer = setTimeout(resolve, 1500);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		}
		return this.#search.query(query);
	}

	async removeSearchSession(sessionId: string): Promise<void> {
		await this.#search?.removeSession(sessionId);
	}

	#ensureTranscriptWorker(): RefableWorker {
		if (this.#closed) throw new Error("session store is closed");
		if (this.#transcriptWorker) return this.#transcriptWorker;
		const worker = new Worker(
			new URL("./transcript-worker.ts", import.meta.url).href,
		) as RefableWorker;
		this.#transcriptWorker = worker;
		worker.addEventListener("message", (event: MessageEvent<TranscriptWorkerResponse>) => {
			const response = event.data;
			if (response && "type" in response && response.type === "warn") {
				this.#onWorkerWarn?.(response.message, response.detail);
				return;
			}
			if (!response || !("id" in response) || typeof response.id !== "string") {
				this.#failTranscriptWorker(worker, new Error("transcript worker returned invalid data"));
				return;
			}
			const pending = this.#pendingTranscriptReads.get(response.id);
			if (!pending) return;
			this.#pendingTranscriptReads.delete(response.id);
			this.#syncTranscriptWorkerRef(worker);
			if (response.error) {
				pending.reject(
					response.error.code
						? new MicaError(response.error.code, response.error.message)
						: new Error(response.error.message),
				);
				return;
			}
			pending.resolve(response.result);
		});
		worker.addEventListener("error", (event: ErrorEvent) => {
			this.#failTranscriptWorker(worker, event.error ?? new Error(event.message));
		});
		worker.addEventListener("messageerror", () => {
			this.#failTranscriptWorker(
				worker,
				new Error("transcript worker message could not be cloned"),
			);
		});
		worker.addEventListener("close", () => {
			this.#failTranscriptWorker(worker, new Error("transcript worker exited"));
		});
		worker.unref();
		try {
			worker.postMessage({
				type: "init",
				options: {
					sessionsRoot: this.#sessionsRoot,
					extraRoots: this.#extraRoots,
					blobsDir: this.#blobsDir,
					...(this.#scanCachePath !== undefined ? { scanCachePath: this.#scanCachePath } : {}),
					...(this.#agentDir !== undefined ? { agentDir: this.#agentDir } : {}),
				},
			} satisfies TranscriptWorkerInit);
		} catch (error) {
			this.#failTranscriptWorker(worker, error);
			throw error;
		}
		return worker;
	}

	#syncTranscriptWorkerRef(worker: RefableWorker): void {
		try {
			if (this.#pendingTranscriptReads.size > 0) {
				this.#clearTranscriptWorkerIdleTimer();
				worker.ref();
			} else {
				worker.unref();
				this.#scheduleTranscriptWorkerTermination(worker);
			}
		} catch (error) {
			this.#failTranscriptWorker(worker, error);
		}
	}

	#clearTranscriptWorkerIdleTimer(): void {
		if (this.#workerIdleTimer === undefined) return;
		clearTimeout(this.#workerIdleTimer);
		this.#workerIdleTimer = undefined;
	}

	#scheduleTranscriptWorkerTermination(worker: RefableWorker): void {
		this.#clearTranscriptWorkerIdleTimer();
		this.#workerIdleTimer = setTimeout(() => {
			this.#workerIdleTimer = undefined;
			if (this.#transcriptWorker !== worker || this.#pendingTranscriptReads.size > 0) return;
			this.#transcriptWorker = undefined;
			worker.terminate();
		}, this.#workerIdleTimeoutMs);
		this.#workerIdleTimer.unref?.();
	}

	#failTranscriptWorker(worker: RefableWorker, error: unknown): void {
		if (this.#transcriptWorker !== worker) return;
		this.#clearTranscriptWorkerIdleTimer();
		this.#transcriptWorker = undefined;
		for (const pending of this.#pendingTranscriptReads.values()) pending.reject(error);
		this.#pendingTranscriptReads.clear();
		try {
			worker.terminate();
		} catch {
			// The worker may have exited while the failure was being handled.
		}
	}

	#readOnWorker<T>(
		method: TranscriptWorkerMethod,
		sessionPath: string,
		leafId?: string | null,
		cwd?: string,
		page?: HistoryPageOptions,
		toolCallId?: string,
		anchor?: HistoryAnchor,
		listOptions?: { cwd?: string; requireComplete?: boolean },
	): Promise<T> {
		return new Promise((resolve, reject) => {
			let worker: RefableWorker;
			try {
				worker = this.#ensureTranscriptWorker();
			} catch (error) {
				reject(error);
				return;
			}
			const id = String(++this.#nextTranscriptReadId);
			this.#pendingTranscriptReads.set(id, { resolve: (value) => resolve(value as T), reject });
			this.#syncTranscriptWorkerRef(worker);
			try {
				worker.postMessage({
					type: "read",
					id,
					method,
					sessionPath,
					...(leafId !== undefined ? { leafId } : {}),
					...(cwd !== undefined ? { cwd } : {}),
					...(page !== undefined ? { page } : {}),
					...(toolCallId !== undefined ? { toolCallId } : {}),
					...(anchor !== undefined ? { anchor } : {}),
					...(listOptions !== undefined ? { listOptions } : {}),
				} satisfies TranscriptWorkerMessage);
			} catch (error) {
				this.#failTranscriptWorker(worker, error);
			}
		});
	}

	/**
	 * A detached session's figures, computed in the worker. Base Pi builds a whole
	 * session over the parsed file to count them, which held the loop for seconds on
	 * a long transcript.
	 */
	readStats(sessionPath: string, cwd: string): Promise<SessionStats> {
		return this.#readOnWorker("readStats", sessionPath, undefined, cwd);
	}

	close(): void {
		this.#closed = true;
		void this.#search?.close();
		this.#clearTranscriptWorkerIdleTimer();
		const worker = this.#transcriptWorker;
		if (!worker) return;
		this.#transcriptWorker = undefined;
		for (const pending of this.#pendingTranscriptReads.values()) {
			pending.reject(new Error("session store closed during transcript read"));
		}
		this.#pendingTranscriptReads.clear();
		worker.terminate();
	}

	get sessionsRoot(): string {
		return this.#sessionsRoot;
	}

	/** Every configured root whose listed sessions an explicit delete may remove. */
	get deletionRoots(): readonly string[] {
		return [this.#sessionsRoot, ...this.#extraRoots];
	}

	/**
	 * Whether this session's file is one the host may write to.
	 *
	 * False for a conversation in an extra root, which is listed and read but must be
	 * imported before the agent host can open it.
	 */
	isWritable(sessionPath: string): boolean {
		const target = resolve(sessionPath);
		const root = resolve(this.#sessionsRoot);
		return target === root || target.startsWith(root + sep);
	}

	/**
	 * Copy a conversation from a read-only root so the host can open it.
	 *
	 * Returns the writable path. Already-copied conversations are returned as
	 * they are, so continuing one twice does not rewrite it, and a path that is
	 * already writable is returned untouched.
	 */
	async importForContinuation(sessionPath: string): Promise<string> {
		if (this.isWritable(sessionPath)) return sessionPath;
		return importForContinuation({
			sessionPath,
			sessionsRoot: this.#sessionsRoot,
			blobsDir: this.#blobsDir,
		});
	}

	/**
	 * Which of two files carrying one session id is the conversation.
	 *
	 * A total order, so the answer never depends on the order a directory
	 * happened to be read in:
	 *
	 * 1. A file we may write to wins. Only that one can be the live conversation,
	 *    and the read-only original never changes again.
	 * 2. Then the one modified most recently, which is the one in use.
	 * 3. Then the lexicographically smaller path. Arbitrary, but the same every
	 *    time, which is the whole point.
	 */
	#preferred(left: SessionSummary, right: SessionSummary): SessionSummary {
		const leftWritable = this.isWritable(left.path);
		const rightWritable = this.isWritable(right.path);
		if (leftWritable !== rightWritable) return leftWritable ? left : right;
		if (left.modifiedAt !== right.modifiedAt) {
			return left.modifiedAt > right.modifiedAt ? left : right;
		}
		return left.path <= right.path ? left : right;
	}

	/**
	 * List sessions, newest first.
	 *
	 * A project directory that fails to scan is skipped and does not abort the
	 * whole listing: one corrupt project must not hide every other session. The
	 * count of skipped directories is returned so a caller can say so rather than
	 * presenting a short list as complete.
	 */
	list(
		options: { cwd?: string; requireComplete?: boolean } = {},
	): Promise<{ sessions: SessionSummary[]; skippedProjects: number }> {
		if (options.requireComplete) return this.#list(options);
		// Sidebar workspace requests arrive together. Share their scan, never a settled result.
		const key = options.cwd;
		const pending = this.#listing.get(key);
		if (pending) return pending;
		const listing = this.#list(options).finally(() => {
			if (this.#listing.get(key) === listing) this.#listing.delete(key);
		});
		this.#listing.set(key, listing);
		return listing;
	}

	async #list(options: {
		cwd?: string;
		requireComplete?: boolean;
	}): Promise<{ sessions: SessionSummary[]; skippedProjects: number }> {
		// Even one cold scan can parse large message entries, so keep it off the server loop.
		if (this.#readInWorker)
			return this.#readOnWorker(
				"list",
				"",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				options,
			);
		const projectDirs: string[] = [];
		for (const root of this.deletionRoots) {
			try {
				const entries = await readdir(root, { withFileTypes: true });
				for (const entry of entries) {
					if (entry.isDirectory()) projectDirs.push(join(root, entry.name));
				}
			} catch (error) {
				// A missing root is legitimately empty (fresh install, or no omp history
				// on this machine). Anything else is a real failure and must not
				// masquerade as "no sessions".
				if ((error as { code?: string }).code === "ENOENT") continue;
				throw new MicaError("internal", `could not read the sessions root: ${String(error)}`, {
					cause: error,
				});
			}
		}
		if (projectDirs.length === 0) return { sessions: [], skippedProjects: 0 };

		const summaries: SessionSummary[] = [];
		let skippedProjects = 0;
		/*
		 * Every transcript this pass read, listed or not.
		 *
		 * A helper's transcript and a file with no header are both scanned and then
		 * left out of the listing. Keeping only the listed paths threw their scans
		 * away, so the next listing read them again, and a store holding gigabytes of
		 * helper transcripts paid that on every refresh.
		 */
		const scanned: string[] = [];

		const results = await Promise.allSettled(
			projectDirs.map((dir) => this.#listProject(dir, options.requireComplete)),
		);
		for (const result of results) {
			if (result.status === "rejected") {
				skippedProjects += 1;
				continue;
			}
			for (const path of result.value.scanned) scanned.push(path);
			for (const info of result.value.listed) {
				const summary = toSessionSummary(info);
				if (info.workspace) {
					summary.workspaceOriginCwd = info.workspace.originalCwd;
					summary.repoRoot = info.workspace.repoRoot;
				}
				summaries.push(summary);
			}
		}

		/*
		 * One conversation, once.
		 *
		 * Continuing a conversation from before the move copies it into the writable
		 * root under the same id, so both files exist and both list. The writable
		 * one is the live conversation and the original never changes again, so the
		 * copy wins and the original is hidden rather than shown as a duplicate.
		 */
		const byId = new Map<string, SessionSummary>();
		for (const session of summaries) {
			const held = byId.get(session.id);
			if (held === undefined || this.#preferred(held, session) === session) {
				byId.set(session.id, session);
			}
		}
		const deduped = [...byId.values()];

		const filtered =
			options.cwd === undefined
				? deduped
				: deduped.filter((session) => session.cwd === options.cwd);
		/*
		 * Only a full listing knows every conversation still on disk, so only a full
		 * listing may prune. A `cwd` query sees a slice and would drop the rest.
		 */
		const prunable = options.cwd === undefined;

		/*
		 * Which repository each session's directory is in, so worktrees of one repo
		 * group together rather than appearing as separate projects. Cached per directory.
		 *
		 * The message count and the title used to be repaired here, against omp's
		 * listing. They now arrive correct from the scan.
		 */
		await Promise.all(
			filtered.map(async (session) => {
				if (session.experience !== "chat") {
					const links = await this.githubLinksForPath(session.path);
					if (links.length > 0) session.githubLinks = links;
				}
				const repo = await this.#repos.of(session.cwd);
				if (repo && (!session.repoRoot || session.repoRoot === repo.root)) {
					session.repoRoot = repo.root;
					if (repo.worktree) session.worktree = repo.worktree;
				}
			}),
		);

		filtered.sort((a, b) => b.modifiedAt - a.modifiedAt);
		/*
		 * Kept for the next start. Awaited rather than left running, so a caller
		 * that lists and exits still gets the benefit, and a failed write is
		 * swallowed inside `persist` because a cache is not worth a failed listing.
		 *
		 * Named with everything scanned, so pruning still drops a file that has left
		 * the disk without dropping the transcripts this listing deliberately hides.
		 */
		if (prunable) await this.#scans.persist(scanned);
		return { sessions: filtered, skippedProjects };
	}

	/**
	 * Every conversation in one project directory.
	 *
	 * Throws when the directory cannot be read, so `list` can count it as skipped
	 * rather than presenting a short list as complete.
	 *
	 * A file with no session header is not a transcript and is left out. That
	 * covers the cache file, an editor's swap file, and a transcript truncated
	 * before its header was ever written.
	 */
	async #listProject(
		dir: string,
		requireComplete = false,
	): Promise<{
		listed: (ListedSession & { workspace?: ActiveWorkspace & { originalCwd: string } })[];
		scanned: string[];
	}> {
		const names = await readdir(dir);
		const companions = new Set(names);
		const found = await Promise.all(
			names
				.filter((name) => name.endsWith(".jsonl"))
				.map(async (name) => {
					const path = join(dir, name);
					const read = await this.#scanFile(path, requireComplete);
					if (read === undefined) return undefined;
					const listed = listedFrom(path, read.size, read.modifiedAt, read.scan);
					if (listed && companions.has(name.slice(0, -6))) {
						const workspace = await this.#readActiveWorkspace(path, requireComplete);
						if (workspace)
							return {
								path,
								listed: {
									...listed,
									cwd: workspace.cwd,
									workspace: { ...workspace, originalCwd: listed.cwd },
								},
							};
					}
					return { path, listed };
				}),
		);
		const listed: (ListedSession & { workspace?: ActiveWorkspace & { originalCwd: string } })[] =
			[];
		const scanned: string[] = [];
		for (const entry of found) {
			if (entry === undefined) continue;
			scanned.push(entry.path);
			if (entry.listed !== undefined) listed.push(entry.listed);
		}
		return { listed, scanned };
	}

	/**
	 * One transcript, as the cache sees it.
	 *
	 * A file that vanished between the listing and now is one conversation gone, not
	 * a broken project, so it reads as absent rather than throwing.
	 */
	async #scanFile(
		path: string,
		requireComplete = false,
	): Promise<{ size: number; modifiedAt: number; scan: SessionScan } | undefined> {
		let size: number;
		let modifiedAt: number;
		try {
			const info = await stat(path);
			if (!info.isFile()) return undefined;
			size = info.size;
			modifiedAt = info.mtimeMs;
		} catch (error) {
			if (requireComplete && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return undefined;
		}
		const scan = await this.#scans.of(path, size, modifiedAt, requireComplete);
		return scan === undefined ? undefined : { size, modifiedAt, scan };
	}

	/**
	 * The transcripts of the helpers one conversation started.
	 *
	 * A helper writes a session file of its own and is kept out of every listing, so it
	 * outlives the conversation that started it unless a delete takes it too.
	 *
	 * Claiming one is destructive, so it asks for more than the listing does. A listing
	 * only has to decide what to show, and hiding a fork by mistake costs a row. Deleting
	 * one costs the conversation. Base Pi writes a parent for a fork as well, and a fork
	 * of a conversation that had said nothing yet can be renamed before its own first
	 * message, which is everything the listing rule asks for. So this also asks for the
	 * name the extension gives a helper, `<agent type>#<id>`, which a person renaming a
	 * conversation does not write.
	 *
	 * A helper whose root is no longer configured is left on disk. That is the safe way
	 * round: files nobody can reach, rather than somebody's conversation deleted with
	 * another.
	 *
	 * Every configured root is searched, so a helper in a legacy root is found and can
	 * be removed along with the conversation.
	 */
	async helperTranscriptsOf(sessionPath: string): Promise<string[]> {
		const found: string[] = [];
		for (const root of this.deletionRoots) {
			let projects: string[];
			try {
				const entries = await readdir(root, { withFileTypes: true });
				projects = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
			} catch {
				continue;
			}
			for (const project of projects) {
				const dir = join(root, project);
				let names: string[];
				try {
					names = await readdir(dir);
				} catch {
					continue;
				}
				for (const name of names) {
					if (!name.endsWith(".jsonl")) continue;
					const path = join(dir, name);
					const read = await this.#scanFile(path);
					if (read === undefined) continue;
					if (read.scan.header?.parentSessionPath !== sessionPath) continue;
					if (read.scan.namedAtBirth !== true) continue;
					if (!isHelperName(read.scan.name)) continue;
					found.push(path);
				}
			}
		}
		return found;
	}

	/** Find one session by id, or null. */
	async find(sessionId: string): Promise<SessionSummary | null> {
		const { sessions } = await this.list();
		return sessions.find((session) => session.id === sessionId) ?? null;
	}

	async githubLinks(sessionId: string): Promise<GitHubRef[]> {
		return (await this.find(sessionId))?.githubLinks ?? [];
	}

	async githubLinksForPath(sessionPath: string): Promise<GitHubRef[]> {
		return this.#readGitHubLinks(this.#githubLinksPath(sessionPath)).catch(() => []);
	}

	async removeGitHubLinksForPath(sessionPath: string): Promise<void> {
		const path = this.#githubLinksPath(sessionPath);
		await this.#writeGitHubLinks(path, () => rm(path, { force: true }));
	}

	async setGitHubLink(
		sessionId: string,
		ref: GitHubRef,
		linked: boolean,
		live?: Pick<SessionSummary, "id" | "path" | "experience">,
	): Promise<GitHubRef[]> {
		const parsed = GitHubRefSchema.safeParse({
			...ref,
			owner: ref.owner.toLowerCase(),
			repo: ref.repo.toLowerCase(),
		});
		if (!parsed.success) throw new MicaError("invalid_request", "Invalid GitHub reference");
		const persisted = await this.find(sessionId);
		const session =
			persisted ??
			(live?.id === sessionId && live.path.endsWith(".jsonl") && this.isWritable(live.path)
				? live
				: null);
		if (!session) throw new MicaError("session_not_found", "Session not found");
		if (session.experience === "chat") {
			throw new MicaError("invalid_state", "GitHub links are only available in Code sessions");
		}
		const path = this.#githubLinksPath(session.path);
		return this.#writeGitHubLinks(path, async () => {
			const links = await this.#readGitHubLinks(path);
			const key = gitHubRefUrl(parsed.data);
			const exists = links.some((link) => gitHubRefUrl(link) === key);
			if (exists === linked) return links;
			if (linked && links.length >= MAX_GITHUB_LINKS) {
				throw new MicaError(
					"invalid_state",
					`Code sessions can have up to ${MAX_GITHUB_LINKS} GitHub links`,
				);
			}
			const next = linked
				? [...links, parsed.data]
				: links.filter((link) => gitHubRefUrl(link) !== key);
			const temporary = `${path}.${crypto.randomUUID()}.tmp`;
			try {
				if (next.length === 0) {
					if (persisted) await stat(persisted.path);
					await rm(path, { force: true });
					return next;
				}
				await mkdir(dirname(path), { recursive: true });
				await writeFile(temporary, JSON.stringify(next), { flag: "wx" });
				// Deletion removes the transcript before its companions.
				if (persisted) await stat(persisted.path);
				await rename(temporary, path);
			} catch (error) {
				await rm(temporary, { force: true });
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					throw new MicaError("session_not_found", "Session not found", { cause: error });
				}
				throw error;
			}
			return next;
		});
	}

	async #writeGitHubLinks<T>(path: string, update: () => Promise<T>): Promise<T> {
		const previous = this.#githubWrites.get(path);
		const write = (async () => {
			await previous?.catch(() => {});
			const result = await update();
			this.#listing.clear();
			return result;
		})();
		this.#githubWrites.set(path, write);
		try {
			return await write;
		} finally {
			if (this.#githubWrites.get(path) === write) this.#githubWrites.delete(path);
		}
	}

	#githubLinksPath(sessionPath: string): string {
		const writablePath = this.isWritable(sessionPath)
			? sessionPath
			: importedPathFor(sessionPath, this.#sessionsRoot);
		return resolve(this.#sessionScratchDir(writablePath), "github-links.json");
	}

	async #readGitHubLinks(path: string): Promise<GitHubRef[]> {
		let raw: string;
		try {
			raw = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const refs = GitHubRefSchema.array().parse(JSON.parse(raw));
		return [...new Map(refs.map((ref) => [gitHubRefUrl(ref), ref])).values()];
	}

	async sessionLocalDir(sessionId: string, sessionPath?: string): Promise<string> {
		if (sessionPath !== undefined) return join(this.#sessionScratchDir(sessionPath), "local");
		const session = await this.find(sessionId);
		if (!session) throw new MicaError("session_not_found", "Session not found");
		return join(this.#sessionScratchDir(session.path), "local");
	}

	/** Find one session by its canonical JSONL path, or null. */
	async findByPath(sessionPath: string): Promise<SessionSummary | null> {
		const { sessions } = await this.list();
		return sessions.find((session) => session.path === sessionPath) ?? null;
	}

	async validateActiveCwd(summary: SessionSummary, target: string): Promise<ActiveWorkspace> {
		const workspace = await this.#readActiveWorkspace(summary.path);
		const candidate = await validateWorktreeTarget(workspace?.repoRoot ?? summary.cwd, target);
		if (workspace && !isSameRepository(candidate.repositoryId, workspace.repositoryId))
			throw new MicaError("invalid_request", "the session repository has changed");
		return candidate;
	}

	async validateWorkspaceAttachment(
		summary: SessionSummary,
		cwd: string,
	): Promise<ActiveWorkspace> {
		const workspace = await this.#readActiveWorkspace(summary.path);
		if (workspace?.cwd !== cwd || !workspace.checkoutRoot) {
			return this.validateActiveCwd(summary, cwd);
		}
		const candidate = await inspectActiveWorkspace(cwd);
		if (
			candidate?.checkoutRoot !== workspace.checkoutRoot ||
			!isSameRepository(candidate.repositoryId, workspace.repositoryId)
		) {
			throw new MicaError("invalid_request", "the session repository has changed");
		}
		return candidate;
	}

	async prepareActiveCwd(
		summary: SessionSummary,
		branch: string,
		baseBranch?: string,
	): Promise<ActiveWorkspace> {
		const workspace = await this.#readActiveWorkspace(summary.path);
		const prepared = await prepareBranchWorkspace(
			workspace?.repoRoot ?? summary.cwd,
			branch,
			baseBranch,
			workspace?.repositoryId,
		);
		return {
			cwd: prepared.cwd,
			repoRoot: prepared.repoRoot,
			repositoryId: prepared.repositoryId,
			...(prepared.created && (await consumeCreatedWorktree(prepared.cwd)) ? { owned: true } : {}),
		};
	}

	async readOwnedWorkspace(sessionPath: string): Promise<OwnedWorkspace | undefined> {
		const workspace = await this.#readActiveWorkspace(sessionPath);
		if (workspace?.owned !== true) return undefined;
		const { mtimeMs } = await stat(this.#activeWorkspacePath(sessionPath));
		return { ...workspace, claimedAt: mtimeMs };
	}

	async rememberActiveWorkspace(
		sessionPath: string,
		cwd: string,
		ownsCheckout = false,
	): Promise<void> {
		if (
			!this.isWritable(sessionPath) ||
			!sessionPath.endsWith(".jsonl") ||
			(await this.#readActiveWorkspace(sessionPath))
		)
			return;
		const workspace = await inspectActiveWorkspace(cwd);
		if (workspace) {
			const owned =
				ownsCheckout &&
				(await realpath(cwd)) === workspace.checkoutRoot &&
				workspace.checkoutRoot !== workspace.repoRoot &&
				(await consumeCreatedWorktree(workspace.checkoutRoot));
			await this.#writeActiveWorkspace(
				sessionPath,
				{ ...workspace, ...(owned ? { cwd: workspace.checkoutRoot, owned: true } : {}) },
				false,
			);
		}
	}

	/** Note the repository of each conversation in a checkout about to go, so it can reopen in another. */
	async rememberWorkspacesIn(inside: (cwd: string) => boolean): Promise<void> {
		const { sessions } = await this.list();
		await Promise.all(
			sessions
				.filter(({ target, experience, cwd }) => !target && experience !== "chat" && inside(cwd))
				.map(({ path, cwd }) => this.rememberActiveWorkspace(path, cwd)),
		);
	}

	async setActiveCwd(sessionPath: string, workspace: ActiveWorkspace): Promise<void> {
		if (!this.isWritable(sessionPath) || !sessionPath.endsWith(".jsonl")) {
			throw new MicaError("invalid_state", "session transcript is not writable");
		}
		await this.#writeActiveWorkspace(sessionPath, workspace, true);
	}

	async #writeActiveWorkspace(
		sessionPath: string,
		workspace: ActiveWorkspace,
		replace: boolean,
	): Promise<void> {
		const path = this.#activeWorkspacePath(sessionPath);
		const temporary = `${path}.${crypto.randomUUID()}.tmp`;
		await mkdir(dirname(path), { recursive: true });
		try {
			await writeFile(temporary, JSON.stringify(workspace), { flag: "wx" });
			if (replace) {
				await stat(sessionPath);
				await rename(temporary, path);
			} else {
				await link(temporary, path).catch((error: unknown) => {
					if (errorStringField(error, "code") !== "EEXIST") throw error;
				});
			}
		} finally {
			await rm(temporary, { force: true }).catch(() => undefined);
		}
		this.#listing.clear();
	}

	#activeWorkspacePath(sessionPath: string): string {
		return join(this.#sessionScratchDir(sessionPath), "active-workspace.json");
	}

	async #readActiveWorkspace(
		sessionPath: string,
		requireReadable = false,
	): Promise<(ActiveWorkspace & { checkoutRoot?: string }) | undefined> {
		try {
			const value = JSON.parse(await readFile(this.#activeWorkspacePath(sessionPath), "utf8"));
			if (
				typeof value?.cwd === "string" &&
				typeof value.repoRoot === "string" &&
				typeof value.repositoryId === "string" &&
				(value.owned === undefined || value.owned === true) &&
				isAbsolute(value.cwd) &&
				isAbsolute(value.repoRoot) &&
				(value.checkoutRoot === undefined ||
					(typeof value.checkoutRoot === "string" && isAbsolute(value.checkoutRoot)))
			)
				return value;
			if (requireReadable) throw new Error(`malformed workspace record of ${sessionPath}`);
		} catch (error) {
			// Legacy sessions have no workspace companion.
			if (requireReadable && errorStringField(error, "code") !== "ENOENT") throw error;
		}
		return undefined;
	}

	/**
	 * List the subdirectories of a path, for choosing a working directory. Without one,
	 * the workspace docker-compose.yml mounts, or else the home directory. In the container
	 * the home directory is not on a volume, so work in it is lost when that is recreated.
	 *
	 * Directories only — file contents are never exposed. Hidden entries are skipped
	 * apart from nothing special-cased, since a dotfile directory is rarely a
	 * project root and listing them all makes the picker unusable.
	 *
	 * This is not a new privilege: the server can already start an agent with
	 * filesystem access in any directory. It is still loopback-only by default, and
	 * paths must be absolute so a relative path cannot be resolved against whatever
	 * the server's cwd happens to be.
	 */
	async listDirectories(path?: string): Promise<DirectoryListing> {
		const workspace = process.env.MICA_WORKSPACE_MOUNT;
		if (!path && workspace) {
			try {
				return await this.listDirectories(workspace);
			} catch {
				// Missing or unreadable: a new session still needs somewhere to start.
			}
		}
		const target = path || homedir();
		if (!isAbsolute(target)) {
			throw new MicaError("invalid_request", "directory path must be absolute");
		}

		const normalized = resolve(target);

		let stats: Awaited<ReturnType<typeof stat>>;
		try {
			stats = await stat(normalized);
		} catch {
			throw new MicaError("session_not_found", `no such directory: ${normalized}`);
		}
		if (!stats.isDirectory()) {
			throw new MicaError("invalid_request", `not a directory: ${normalized}`);
		}

		// `encoding` is explicit because readdir's overloads otherwise resolve to the
		// Buffer-named variant, giving Dirent<NonSharedBuffer> instead of strings.
		let raw: Dirent<string>[];
		try {
			raw = await readdir(normalized, { withFileTypes: true, encoding: "utf8" });
		} catch (error) {
			throw new MicaError("internal", `could not read ${normalized}`, { cause: error });
		}

		const entries: DirectoryListing["entries"] = [];
		let skipped = 0;

		for (const entry of raw) {
			if (entry.name.startsWith(".")) continue;
			if (!entry.isDirectory()) {
				// A symlink to a directory still counts; anything else is not a
				// candidate working directory.
				if (!entry.isSymbolicLink()) continue;
				try {
					const linked = await stat(join(normalized, entry.name));
					if (!linked.isDirectory()) continue;
				} catch {
					skipped += 1;
					continue;
				}
			}
			const full = join(normalized, entry.name);
			let isRepo = false;
			try {
				isRepo = (await stat(join(full, ".git"))).isDirectory();
			} catch {
				// Not a repo, or unreadable. Either way it is not an error.
			}
			entries.push({ name: entry.name, path: full, ...(isRepo ? { isRepo: true } : {}) });
		}

		entries.sort((a, b) => a.name.localeCompare(b.name));
		const parent = dirname(normalized);

		return {
			path: normalized,
			// At the filesystem root dirname() returns the same path; omitting parent
			// tells the client it cannot go up.
			...(parent !== normalized ? { parent } : {}),
			entries,
			skipped,
		};
	}

	/**
	 * The scratch directory beside a session's own file.
	 *
	 * `…/proj/<session>.jsonl` has `…/proj/<session>/`, which is where an approved plan
	 * is written as `local/PLAN.md`. omp also kept every helper's transcript here. Base
	 * Pi does not: the subagents extension writes a helper's conversation to its own
	 * file under the temporary directory, so the plan is all this holds now.
	 */
	#sessionScratchDir(sessionPath: string): string {
		return sessionPath.replace(/\.jsonl$/, "");
	}

	/**
	 * Recover the approved plan carried into an execution session.
	 *
	 * A plain read, because the file is one mica wrote itself when the plan was
	 * approved. Nothing is inferred from the transcript and no path comes from
	 * model-visible text, so there is nothing to validate here.
	 *
	 * A missing file means no plan was approved into this session. Not an error: most
	 * sessions never plan.
	 */
	async readExecutionPlan(
		sessionPath: string,
	): Promise<{ planFilePath: string; content: string } | null> {
		const planPath = resolve(join(this.#sessionScratchDir(sessionPath), "local"), "PLAN.md");
		try {
			return { planFilePath: "local://PLAN.md", content: await readFile(planPath, "utf8") };
		} catch {
			return null;
		}
	}

	/**
	 * Recover the last persisted default-model selector without attaching an omp child.
	 *
	 * This is intentionally separate from live `SessionState.model`: settings,
	 * credentials, extensions, and fallback resolution can change the model on the
	 * next attach, so callers must treat the result as provisional.
	 */
	async readPersistedModel(sessionPath: string): Promise<ModelRef | null> {
		if (this.#readInWorker) {
			try {
				return await this.#readOnWorker("readPersistedModel", sessionPath);
			} catch {
				return null;
			}
		}
		try {
			return (await this.#metadataFor(sessionPath)).model;
		} catch {
			// Metadata must never make an otherwise readable history fail.
			return null;
		}
	}

	/**
	 * The model metadata of one transcript, parsed once per version of the file.
	 *
	 * Both readers above want a handful of entries out of a file that can be tens
	 * of megabytes, and both run on every history page a live session serves. The
	 * whole file was parsed twice per page for them. Kept by path until the file's
	 * size or mtime moves, which any write does.
	 */
	async #metadataFor(sessionPath: string): Promise<TranscriptMetadata> {
		const info = await stat(sessionPath);
		const key = `${info.size}:${info.mtimeMs}`;
		const held = this.#metadata.get(sessionPath);
		if (held !== undefined && held.key === key) return held;
		const entries = await readEntries(sessionPath);
		const next = {
			key,
			model: persistedDefaultModel(entries),
			changes: persistedModelChanges(entries),
			runs: agentRunsFromEntries(entries),
		};
		if (this.#metadata.size >= METADATA_CACHE_LIMIT) {
			const oldest = this.#metadata.keys().next().value;
			if (oldest !== undefined) this.#metadata.delete(oldest);
		}
		this.#metadata.delete(sessionPath);
		this.#metadata.set(sessionPath, next);
		return next;
	}

	/**
	 * Read the user messages on one active tree path and attach sibling targets.
	 *
	 * `leafId` is optional for the persisted path. A live tree move supplies its
	 * target because omp keeps that leaf in memory until the next write.
	 */
	async readBranchPoints(sessionPath: string, leafId?: string | null): Promise<BranchPoint[]> {
		if (this.#readInWorker) {
			try {
				return await this.#readOnWorker("readBranchPoints", sessionPath, leafId);
			} catch {
				return [];
			}
		}
		try {
			return branchPointsFor(await readEntries(sessionPath), leafId);
		} catch {
			return [];
		}
	}

	/**
	 * Every settled helper the transcript records, for a session with no host to keep
	 * the table. Read with the model metadata, from the same parse of the file.
	 */
	async readAgentRuns(sessionPath: string): Promise<Record<string, AgentRun>> {
		if (this.#readInWorker) {
			try {
				return await this.#readOnWorker("readAgentRuns", sessionPath);
			} catch {
				return {};
			}
		}
		try {
			return (await this.#metadataFor(sessionPath)).runs;
		} catch {
			// Metadata must never make an otherwise readable history fail.
			return {};
		}
	}

	/** Read model switches persisted on the current branch without attaching a child. */
	async readModelChanges(sessionPath: string): Promise<ModelChange[]> {
		if (this.#readInWorker) {
			try {
				return await this.#readOnWorker("readModelChanges", sessionPath);
			} catch {
				return [];
			}
		}
		try {
			return (await this.#metadataFor(sessionPath)).changes;
		} catch {
			// Metadata must never make an otherwise readable history fail.
			return [];
		}
	}

	async readHistoryPage(
		sessionPath: string,
		options: { before?: number; limit?: number },
		leafId?: string | null,
	): Promise<UnpositionedMessagePage> {
		if (this.#readInWorker) {
			return this.#readOnWorker("readHistoryPage", sessionPath, leafId, undefined, options);
		}
		const { messages, skipped } = await this.#mappedHistory(sessionPath, leafId);
		const page = pageByTurns(messages, messages.length + skipped, options, DEFAULT_PAGE_LIMIT);
		return { ...page, messages: await inlineBlobImages(page.messages, this.#blobsDir) };
	}

	async readCompactedHistoryPage(
		sessionPath: string,
		options: HistoryPageOptions,
		leafId?: string | null,
	): Promise<UnpositionedMessagePage> {
		if (this.#readInWorker) {
			return this.#readOnWorker(
				"readCompactedHistoryPage",
				sessionPath,
				leafId,
				undefined,
				options,
			);
		}
		const page = await this.#sourceHistory.page(
			sessionPath,
			options,
			DEFAULT_COMPACTED_PAGE_LIMIT,
			true,
			leafId,
		);
		return { ...page, messages: await inlineBlobImages(page.messages, this.#blobsDir) };
	}

	async resolveHistoryAnchor(
		sessionPath: string,
		anchor: HistoryAnchor,
		limit = 5,
		leafId?: string | null,
	): Promise<ResolvedHistoryAnchor> {
		if (this.#readInWorker)
			return this.#readOnWorker(
				"resolveHistoryAnchor",
				sessionPath,
				leafId,
				undefined,
				{ limit },
				undefined,
				anchor,
			);
		const resolved = await this.#sourceHistory.resolve(sessionPath, anchor, limit, leafId);
		return {
			...resolved,
			page: {
				...resolved.page,
				messages: await inlineBlobImages(resolved.page.messages, this.#blobsDir),
			},
		};
	}

	/**
	 * Read a session's full history off disk.
	 *
	 * Used for sessions with no attached child. Base Pi's own context builder
	 * collapses compacted history and handles branch summaries, so the indices
	 * here match what a live session reports: it is the same code the agent runs.
	 *
	 * `leafId` names the branch to read. A session is a tree and the file is
	 * append-only, so branching leaves the abandoned messages in it. Without a leaf
	 * this walks back from the last entry written, which straight after a branch is
	 * the branch that was left, and the reader is shown work the conversation no
	 * longer contains.
	 */
	async readHistory(
		sessionPath: string,
		leafId?: string | null,
	): Promise<{ messages: ChatMessage[]; skipped: number }> {
		if (this.#readInWorker) {
			return this.#readOnWorker<{ messages: ChatMessage[]; skipped: number }>(
				"readHistory",
				sessionPath,
				leafId,
			);
		}
		const mapped = await this.#mappedHistory(sessionPath, leafId);
		return { ...mapped, messages: await inlineBlobImages(mapped.messages, this.#blobsDir) };
	}

	async #mappedHistory(sessionPath: string, leafId?: string | null) {
		try {
			const file = await stat(sessionPath);
			const key = JSON.stringify([
				sessionPath,
				leafId === undefined,
				leafId,
				file.dev,
				file.ino,
				file.size,
				file.mtimeMs,
				file.ctimeMs,
			]);
			if (this.#activeHistory?.key === key) return this.#activeHistory.mapped;
			/*
			 * Only the entries that will be shown are parsed, which after a compaction
			 * is a small part of the file. A transcript that cannot be placed by id, or
			 * one whose context is most of it anyway, comes back undefined and is read
			 * whole. Either way `buildContextEntries` sees the same entries and answers
			 * the same.
			 */
			const entries =
				(await readContextEntries(sessionPath, leafId)) ?? (await readEntries(sessionPath));
			const sessionEntries = sessionEntriesOf(entries);
			const mapped = toChatMessages(
				withCompactionDetails(
					recordedMessages(buildContextEntries(sessionEntries, leafId)),
					sessionEntries,
				) as Parameters<typeof toChatMessages>[0],
			);
			this.#activeHistory = { key, mapped };
			return mapped;
		} catch (error) {
			throw new MicaError("session_not_found", `could not read session at ${sessionPath}`, {
				cause: error,
			});
		}
	}

	/**
	 * Read messages omitted from omp's active transcript.
	 *
	 * The active transcript must be an exact visible suffix of the full transcript.
	 * Refuse an uncertain split rather than duplicate or reorder messages in the UI.
	 */
	async readCompactedHistory(sessionPath: string, leafId?: string | null): Promise<ChatMessage[]> {
		if (this.#readInWorker) {
			return this.#readOnWorker<ChatMessage[]>("readCompactedHistory", sessionPath, leafId);
		}
		try {
			const info = await stat(sessionPath);
			const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}:${leafId}`;
			const held = this.#archives.get(sessionPath);
			if (held !== undefined && held.key === key) return held.messages;
			const messages = await this.#readArchive(sessionPath, leafId);
			if (this.#archives.size >= ARCHIVE_CACHE_LIMIT) {
				const oldest = this.#archives.keys().next().value;
				if (oldest !== undefined) this.#archives.delete(oldest);
			}
			this.#archives.delete(sessionPath);
			this.#archives.set(sessionPath, { key, messages });
			return messages;
		} catch (error) {
			throw new MicaError("session_not_found", `could not read session at ${sessionPath}`, {
				cause: error,
			});
		}
	}

	/**
	 * One tool result, looked up where the transcript is parsed. Asking the worker
	 * for the whole history to search it here clones every message across, which
	 * blocks the loop on a long session.
	 */
	async readToolResult(sessionPath: string, toolCallId: string): Promise<ChatMessage | null> {
		if (this.#readInWorker) {
			return this.#readOnWorker(
				"readToolResult",
				sessionPath,
				undefined,
				undefined,
				undefined,
				toolCallId,
			);
		}
		const matches = (message: ChatMessage) =>
			message.role === "toolResult" && message.toolCallId === toolCallId;
		const { messages } = await this.readHistory(sessionPath);
		return (
			messages.find(matches) ?? (await this.readCompactedHistory(sessionPath)).find(matches) ?? null
		);
	}

	async #readArchive(sessionPath: string, leafId?: string | null): Promise<ChatMessage[]> {
		/*
		 * Most conversations have never compacted, and for those the archive is empty
		 * by definition. A search of the bytes says so without parsing a line.
		 */
		if (!(await transcriptHasCompaction(sessionPath))) return [];
		const entries = await readEntries(sessionPath);
		const sessionEntries = sessionEntriesOf(entries);
		/*
		 * Two views of one branch. The whole branch is every entry on the path, and
		 * the active one is what base Pi would send to a model, which omits everything
		 * an earlier compaction summarised. The archive is the difference, and since
		 * both views are sets of the same entries it is a difference of ids: no
		 * message needs to be compared with another to find it.
		 */
		const branch = branchPath(entries, leafId);
		const branchIds = new Set(branch.map((entry) => entry.id));
		const contextIds = new Set(
			buildContextEntries(sessionEntries, leafId).map((entry) => entry.id),
		);
		// Context that is not on the branch means the two views disagree; claim nothing.
		for (const id of contextIds) if (!branchIds.has(id)) return [];
		if (contextIds.size === branchIds.size) return [];

		/*
		 * Projected once, as the whole branch, so an archived message keeps the index
		 * it would have had in the full conversation; the ids the reader dedupes by
		 * are built from that. Each projected message remembers the entry it came
		 * from, which is what says whether it is archived.
		 */
		const owners: SessionEntry[] = [];
		const raw: ReturnType<typeof sessionEntryToContextMessages> = [];
		for (const entry of branch) {
			for (const message of sessionEntryToContextMessages(entry)) {
				owners.push(entry);
				raw.push(message);
			}
		}
		const archived = toChatMessages(withCompactionDetails(raw, branch) as typeof raw)
			.messages.filter((message) => {
				const owner = owners[message.index];
				return owner !== undefined && !contextIds.has(owner.id);
			})
			.map((message) => ({ ...message, id: compactedMessageId(message.index) }));
		return await inlineBlobImages(archived, this.#blobsDir);
	}
}
