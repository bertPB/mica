import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import {
	buildContextEntries,
	type FileEntry,
	parseSessionEntries,
	type SessionEntry,
	SessionManager,
	sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import {
	recordedEntryMessages,
	toChatMessage,
	withCompactionDetails,
} from "@mica/agent-host/messages";
import {
	type ChatMessage,
	compactedMessageId,
	type HistoryAnchor,
	type HistoryCursor,
	MicaError,
	type ResolvedHistoryAnchor,
	startsTurn,
} from "@mica/protocol";
import { migrateReadEntries } from "./entries.ts";
import { pageByTurns, type UnpositionedMessagePage } from "./paging.ts";
export type HistoryPageOptions = {
	before?: number;
	after?: number;
	limit?: number;
	cursor?: HistoryCursor;
};

type Source = {
	offset: number;
	length: number;
	entryId: string;
	projection: number;
	index: number;
	details?: unknown;
};
type View = { messages: ChatMessage[]; sources: Map<number, Source>; total: number };
type Indexed = {
	key: string;
	active: View;
	archive: View;
	leafId: string | null;
	entries: FileEntry[];
	branchIds: Set<string>;
	retainedBytes: number;
};

const decoder = new TextDecoder();

function fileKey(info: Stats): string {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
}

export class SourceHistory {
	#cache = new Map<string, Indexed>();
	constructor(private readonly cacheBudget = 32 * 1024 * 1024) {}
	parsedEntries = 0;

	async index(path: string, leafId?: string | null): Promise<Indexed> {
		const info = await stat(path);
		const key = fileKey(info);
		const cacheKey = `${path}\0${leafId === undefined ? "default" : leafId}`;
		const held = this.#cache.get(cacheKey);
		this.parsedEntries = 0;
		if (held?.key === key) return held;
		if (leafId !== undefined) {
			for (const [cachedPath, cached] of this.#cache) {
				if (cachedPath.startsWith(`${path}\0`) && cached.key === key && cached.leafId === leafId)
					return cached;
			}
		}
		const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
		const rawEntries: FileEntry[] = [];
		const offsets = new Map<FileEntry, { offset: number; length: number }>();
		let offset = 0;
		while (offset < bytes.length) {
			const newline = bytes.indexOf(10, offset);
			const end = newline < 0 ? bytes.length : newline;
			const line = { offset, length: end - offset };
			offset = end + 1;
			if (line.length === 0) continue;
			const entry = parseSessionEntries(
				decoder.decode(bytes.subarray(line.offset, line.offset + line.length)),
			)[0];
			this.parsedEntries += 1;
			if (!entry) continue;
			rawEntries.push(entry);
			offsets.set(entry, { offset: line.offset, length: line.length });
		}
		const entries = migrateReadEntries(rawEntries);
		const locations = new Map(
			entries
				.filter((entry) => entry.type !== "session")
				.map((entry) => [entry.id, offsets.get(entry)]),
		);
		const manager = SessionManager.inMemory("/", undefined, entries);
		if (
			leafId !== undefined &&
			leafId !== null &&
			!entries.some((entry) => entry.type !== "session" && entry.id === leafId)
		)
			throw new MicaError("invalid_request", "history leaf does not exist");
		const branch = leafId === null ? [] : manager.getBranch(leafId);
		const sessionEntries = entries.filter(
			(entry): entry is SessionEntry => entry.type !== "session",
		);
		const context = leafId === null ? [] : buildContextEntries(sessionEntries, leafId);
		const contextIds = new Set(context.map((entry) => entry.id));
		const project = (selected: SessionEntry[], archived: boolean): View => {
			const messages: ChatMessage[] = [];
			const sources = new Map<number, Source>();
			let index = 0;
			for (const [position, entry] of selected.entries()) {
				const raw = archived
					? sessionEntryToContextMessages(entry)
					: recordedEntryMessages(entry, position);
				const detailed =
					entry.type === "compaction"
						? withCompactionDetails(raw, archived ? branch : sessionEntries)
						: raw;
				for (const [projection, message] of detailed.entries()) {
					const mapped = toChatMessage(message, index);
					if (mapped && (!archived || !contextIds.has(entry.id))) {
						messages.push({
							id: archived ? compactedMessageId(index) : mapped.id,
							index,
							timestamp: 0,
							role: mapped.role,
							content: [],
							...(mapped.role === "user"
								? { synthetic: mapped.synthetic, steering: mapped.steering }
								: {}),
						} as ChatMessage);
						const location = locations.get(entry.id);
						if (location)
							sources.set(index, {
								...location,
								entryId: entry.id,
								projection,
								index,
								...(entry.type === "compaction" && mapped.role === "custom"
									? { details: mapped.details }
									: {}),
							});
					}
					index += 1;
				}
			}
			return { messages, sources, total: archived ? messages.length : index };
		};
		const structural = entries.map((entry) =>
			entry.type === "session"
				? entry
				: ({
						type: entry.type,
						id: entry.id,
						parentId: entry.parentId,
						timestamp: entry.timestamp,
					} as SessionEntry),
		);
		const next = {
			key,
			active: project(context, false),
			archive: project(branch, true),
			leafId: branch.at(-1)?.id ?? null,
			entries: structural,
			branchIds: new Set(branch.map((entry) => entry.id)),
			retainedBytes: 0,
		};
		next.retainedBytes = JSON.stringify(next.entries).length * 2 + next.branchIds.size * 64;
		for (const view of [next.active, next.archive])
			next.retainedBytes +=
				view.messages.length * 256 +
				[...view.sources.values()].reduce(
					(sum, source) =>
						sum +
						192 +
						source.entryId.length * 2 +
						JSON.stringify(source.details ?? null).length * 2,
					0,
				);
		this.#cache.delete(cacheKey);
		if (next.retainedBytes <= this.cacheBudget) {
			while (
				this.#cache.size >= 4 ||
				[...this.#cache.values()].reduce(
					(sum, item) => sum + item.retainedBytes,
					next.retainedBytes,
				) > this.cacheBudget
			) {
				const oldest = this.#cache.keys().next().value;
				if (oldest === undefined) break;
				this.#cache.delete(oldest);
			}
			this.#cache.set(cacheKey, next);
		}
		return next;
	}

	async page(
		path: string,
		options: HistoryPageOptions,
		defaultLimit: number,
		archived: boolean,
		leafId?: string | null,
	): Promise<UnpositionedMessagePage> {
		// A rewrite can remove the cursor's leaf, so the version check must come before indexing validates it.
		if (options.cursor && fileKey(await stat(path)) !== options.cursor.version)
			throw new MicaError("stale_cursor", "history cursor names an older file version");
		const indexed = await this.index(path, options.cursor ? options.cursor.leafId : leafId);
		if (options.cursor && indexed.key !== options.cursor.version)
			throw new MicaError("stale_cursor", "history cursor names an older file version");
		return this.readPage(
			path,
			indexed,
			options,
			defaultLimit,
			options.cursor?.compacted ?? archived,
			options.cursor !== undefined,
		);
	}

	async readPage(
		path: string,
		indexed: Indexed,
		options: HistoryPageOptions,
		defaultLimit: number,
		archived: boolean,
		navigation = false,
	) {
		if (fileKey(await stat(path)) !== indexed.key)
			throw new MicaError("stale_cursor", "history changed before reading its source page");
		const view = archived ? indexed.archive : indexed.active;
		let page = pageByTurns(view.messages, view.total, options, defaultLimit);
		if (options.after !== undefined) {
			const newer = view.messages.filter((message) => message.index > (options.after as number));
			const users = newer.filter(startsTurn);
			const end = users[options.limit ?? defaultLimit]?.index;
			page = {
				...page,
				messages: newer.filter((message) => end === undefined || message.index < end),
				hasOlder: view.messages.some((message) => message.index <= (options.after as number)),
			};
		}
		const parsed = new Map<number, SessionEntry>();
		const messages: ChatMessage[] = [];
		for (const stub of page.messages) {
			const source = view.sources.get(stub.index);
			if (!source) continue;
			let entry = parsed.get(source.offset);
			if (!entry) {
				try {
					entry = JSON.parse(
						await Bun.file(path)
							.slice(source.offset, source.offset + source.length)
							.text(),
					) as SessionEntry;
				} catch (error) {
					if (fileKey(await stat(path)) !== indexed.key)
						throw new MicaError("stale_cursor", "history changed while reading its source page");
					throw error;
				}
				if (entry.type === "message" && (entry.message.role as string) === "hookMessage")
					entry.message = { ...entry.message, role: "custom" } as typeof entry.message;
				parsed.set(source.offset, entry);
				this.parsedEntries += 1;
			}
			const raw = withCompactionDetails(sessionEntryToContextMessages(entry), [entry]);
			const mapped = toChatMessage(raw[source.projection], source.index);
			if (mapped)
				messages.push({
					...mapped,
					...(archived ? { id: compactedMessageId(source.index) } : {}),
					...(source.details !== undefined && mapped.role === "custom"
						? { details: source.details }
						: {}),
				});
		}
		if (fileKey(await stat(path)) !== indexed.key)
			throw new MicaError("stale_cursor", "history changed while reading its source page");
		if (!navigation) return { ...page, messages };
		const sessionId = indexed.entries.find((entry) => entry.type === "session")?.id as string;
		return {
			...page,
			messages,
			cursor: { leafId: indexed.leafId, version: indexed.key, compacted: archived },
			anchors: messages.map((message) => {
				const source = view.sources.get(message.index) as Source;
				return {
					messageId: message.id,
					anchor: {
						sessionId,
						entryId: source.entryId,
						projection: source.projection,
						...(indexed.leafId === null ? {} : { leafId: indexed.leafId }),
					},
				};
			}),
		};
	}

	async resolve(
		path: string,
		anchor: HistoryAnchor,
		limit = 5,
		selectedLeafId?: string | null,
	): Promise<ResolvedHistoryAnchor> {
		const selected = await this.index(path, selectedLeafId);
		if (selected.entries.find((entry) => entry.type === "session")?.id !== anchor.sessionId)
			throw new MicaError("invalid_request", "history anchor names a different session");
		const onSelectedBranch = selected.branchIds.has(anchor.entryId);
		let leafId = anchor.leafId ?? (onSelectedBranch ? selected.leafId : undefined);
		if (leafId === undefined) {
			const manager = SessionManager.inMemory("/", undefined, selected.entries);
			const parents = new Set(
				selected.entries.flatMap((entry) =>
					entry.type !== "session" && entry.parentId ? [entry.parentId] : [],
				),
			);
			for (const entry of [...selected.entries].reverse()) {
				if (
					entry.type !== "session" &&
					!parents.has(entry.id) &&
					manager.getBranch(entry.id).some((owner) => owner.id === anchor.entryId)
				) {
					leafId = entry.id;
					break;
				}
			}
		}
		const indexed = await this.index(path, leafId);
		if (indexed.key !== selected.key)
			throw new MicaError("stale_cursor", "history changed while locating its anchor");
		for (const [compacted, view] of [
			[false, indexed.active],
			[true, indexed.archive],
		] as const) {
			const source = [...view.sources.values()].find(
				(candidate) =>
					candidate.entryId === anchor.entryId && candidate.projection === anchor.projection,
			);
			if (!source) continue;
			const nextUser = view.messages.find(
				(message) => message.index > source.index && startsTurn(message),
			);
			const page = await this.readPage(
				path,
				indexed,
				{ before: nextUser?.index, limit },
				limit,
				compacted,
				true,
			);
			return {
				anchor,
				leafId: indexed.leafId,
				onSelectedBranch,
				compacted,
				messageIds: [compacted ? compactedMessageId(source.index) : `msg:${source.index}`],
				page: page as ResolvedHistoryAnchor["page"],
			};
		}
		throw new MicaError(
			"invalid_request",
			"history anchor does not map to a display message on that branch",
		);
	}
}
