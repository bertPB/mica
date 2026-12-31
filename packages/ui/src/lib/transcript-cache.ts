import {
	type MessagePage,
	MessagePageSchema,
	type Project,
	ProjectSchema,
	type SessionFolder,
	SessionFolderSchema,
	type SessionSummary,
	SessionSummarySchema,
} from "@mica/protocol";

export type CachedTranscript = Omit<MessagePage, "revision" | "sequence"> & {
	profileId: string;
	sessionId: string;
	savedAt: number;
	modifiedAt?: number;
	messageCount?: number;
};
export type CachedSessionList = {
	profileId: string;
	sessions: SessionSummary[];
	archivedSessionIds: string[];
	sessionFolders: SessionFolder[];
	projects: Project[];
};
type Meta = { profileId: string; sessionId: string; savedAt: number; bytes: number };
type Parsed<T> = { success: true; data: T } | { success: false };

const MAX_MESSAGES = 200;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_TRANSCRIPTS = 20;
const MAX_TOTAL_BYTES = 15 * 1024 * 1024;
const TranscriptPageSchema = MessagePageSchema.omit({ revision: true, sequence: true });

function parseTranscript(raw: unknown): Parsed<CachedTranscript> {
	const entry = raw as CachedTranscript | undefined;
	const page = TranscriptPageSchema.safeParse(raw);
	return page.success &&
		typeof entry?.profileId === "string" &&
		typeof entry.sessionId === "string" &&
		typeof entry.savedAt === "number"
		? { success: true, data: { ...entry, ...page.data } }
		: { success: false };
}
function parseList(raw: unknown): Parsed<CachedSessionList> {
	const entry = raw as CachedSessionList | undefined;
	const sessions = SessionSummarySchema.array().safeParse(entry?.sessions);
	const folders = SessionFolderSchema.array().safeParse(entry?.sessionFolders ?? []);
	const projects = ProjectSchema.array().safeParse(entry?.projects ?? []);
	return sessions.success &&
		typeof entry?.profileId === "string" &&
		Array.isArray(entry.archivedSessionIds) &&
		entry.archivedSessionIds.every((id) => typeof id === "string")
		? {
				success: true,
				data: {
					...entry,
					sessions: sessions.data,
					sessionFolders: folders.success ? folders.data : [],
					projects: projects.success ? projects.data : [],
				},
			}
		: { success: false };
}

let opening: Promise<IDBDatabase> | undefined;
function database(): Promise<IDBDatabase> {
	opening ??= new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open("mica-cache", 1);
		request.onupgradeneeded = () => {
			const db = request.result;
			db.createObjectStore("transcripts", { keyPath: ["profileId", "sessionId"] });
			db.createObjectStore("transcriptMeta", { keyPath: ["profileId", "sessionId"] });
			db.createObjectStore("sessionLists", { keyPath: "profileId" });
		};
		request.onsuccess = () => {
			const db = request.result;
			db.onversionchange = () => {
				db.close();
				opening = undefined;
			};
			resolve(db);
		};
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error("cache blocked"));
	}).catch((error: unknown) => {
		opening = undefined;
		throw error;
	});
	return opening;
}

/** Runs one transaction; any storage failure reads as "nothing there". */
async function transact<T>(
	stores: string[],
	mode: IDBTransactionMode,
	action: (tx: IDBTransaction) => IDBRequest<T> | undefined,
): Promise<T | undefined> {
	if (typeof indexedDB === "undefined") return undefined;
	try {
		const db = await database();
		return await new Promise<T | undefined>((resolve, reject) => {
			const tx = db.transaction(stores, mode);
			const request = action(tx);
			tx.oncomplete = () => resolve(request?.result);
			tx.onerror = () => reject(tx.error);
			tx.onabort = () => reject(tx.error);
		});
	} catch {
		return undefined;
	}
}
const remove = (keys: IDBValidKey[]): Promise<unknown> =>
	keys.length === 0
		? Promise.resolve()
		: transact(["transcripts", "transcriptMeta"], "readwrite", (tx) => {
				for (const key of keys) {
					tx.objectStore("transcripts").delete(key);
					tx.objectStore("transcriptMeta").delete(key);
				}
				return undefined;
			});
async function read<T>(
	store: string,
	key: IDBValidKey,
	parse: (raw: unknown) => Parsed<T>,
): Promise<T | undefined> {
	const raw = await transact([store], "readonly", (tx) => tx.objectStore(store).get(key));
	const result = parse(raw);
	if (result.success) return result.data;
	if (raw !== undefined)
		await (store === "transcripts"
			? remove([key])
			: transact([store], "readwrite", (tx) => tx.objectStore(store).delete(key)));
	return undefined;
}

export const transcriptCache = {
	readTranscript: (profileId: string, sessionId: string) =>
		read("transcripts", [profileId, sessionId], parseTranscript),
	async saveTranscript(entry: CachedTranscript): Promise<void> {
		const trimmed = {
			...entry,
			messages: entry.messages.slice(-MAX_MESSAGES),
			hasOlder: entry.hasOlder || entry.messages.length > MAX_MESSAGES,
		};
		let bytes: number;
		try {
			bytes = new Blob([JSON.stringify(trimmed)]).size;
		} catch {
			return;
		}
		if (bytes > MAX_ENTRY_BYTES) return;
		const meta: Meta = {
			profileId: entry.profileId,
			sessionId: entry.sessionId,
			savedAt: entry.savedAt,
			bytes,
		};
		await transact(["transcripts", "transcriptMeta"], "readwrite", (tx) => {
			tx.objectStore("transcripts").put(trimmed);
			return tx.objectStore("transcriptMeta").put(meta);
		});
		// Eviction reads only the small metadata rows, never the transcripts themselves.
		const all = await transact<Meta[]>(["transcriptMeta"], "readonly", (tx) =>
			tx.objectStore("transcriptMeta").getAll(),
		);
		if (!all) return;
		all.sort((a, b) => b.savedAt - a.savedAt);
		let total = 0;
		const evict: IDBValidKey[] = [];
		for (const [index, row] of all.entries()) {
			total += row.bytes;
			if (index >= MAX_TRANSCRIPTS || total > MAX_TOTAL_BYTES)
				evict.push([row.profileId, row.sessionId]);
		}
		await remove(evict);
	},
	readSessionList: (profileId: string) => read("sessionLists", profileId, parseList),
	async saveSessionList(
		profileId: string,
		sessions: SessionSummary[],
		archivedSessionIds: string[],
		sessionFolders: SessionFolder[] = [],
		projects: Project[] = [],
	): Promise<void> {
		await transact(["sessionLists"], "readwrite", (tx) =>
			tx
				.objectStore("sessionLists")
				.put({ profileId, sessions, archivedSessionIds, sessionFolders, projects }),
		);
	},
	async hasSessionList(profileId: string): Promise<boolean> {
		return (await this.readSessionList(profileId)) !== undefined;
	},
	async prune(profileId: string, liveIds: string[]): Promise<void> {
		const keys = await transact(["transcriptMeta"], "readonly", (tx) =>
			tx.objectStore("transcriptMeta").getAllKeys(),
		);
		const live = new Set(liveIds);
		await remove(
			(keys ?? []).filter(
				(key) => Array.isArray(key) && key[0] === profileId && !live.has(String(key[1])),
			),
		);
	},
	async forgetProfile(profileId: string): Promise<void> {
		await this.prune(profileId, []);
		await transact(["sessionLists"], "readwrite", (tx) =>
			tx.objectStore("sessionLists").delete(profileId),
		);
	},
};
