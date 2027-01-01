import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type SessionFolder, SessionFolderSchema, type SessionResult } from "@mica/protocol";
import { writeFileAtomically } from "../settings/store.ts";

type PreferencesFile = {
	hiddenModels?: unknown;
	archivedSessionIds?: unknown;
	sessionFolders?: unknown;
	sessionLeaves?: unknown;
	unseenSessionResults?: unknown;
	gatedSessionIds?: unknown;
};

/** Persistent server-wide display preferences shared by every paired device. */
export class UiPreferencesStore {
	readonly #path: string;
	#hidden: string[];
	#archivedSessionIds: string[];
	#sessionFolders: SessionFolder[];
	#sessionLeaves: Record<string, string>;
	#unseenSessionResults: Record<string, SessionResult>;
	#gatedSessionIds: string[];
	#writeQueue: Promise<void> = Promise.resolve();

	constructor(path: string) {
		this.#path = path;
		const preferences = readPreferences(path);
		this.#hidden = preferences.hiddenModels;
		this.#archivedSessionIds = preferences.archivedSessionIds;
		this.#sessionFolders = preferences.sessionFolders;
		this.#sessionLeaves = preferences.sessionLeaves;
		this.#unseenSessionResults = preferences.unseenSessionResults;
		this.#gatedSessionIds = preferences.gatedSessionIds;
	}

	approvalGate(sessionId: string): boolean {
		return this.#gatedSessionIds.includes(sessionId);
	}

	async setApprovalGate(sessionId: string, enabled: boolean): Promise<void> {
		await this.#enqueue(async () => {
			const next = new Set(this.#gatedSessionIds);
			if (enabled) next.add(sessionId);
			else next.delete(sessionId);
			const gatedSessionIds = normalizeSessionIds([...next]);
			await this.#write(
				this.#hidden,
				this.#archivedSessionIds,
				this.#sessionLeaves,
				this.#unseenSessionResults,
				gatedSessionIds,
			);
			this.#gatedSessionIds = gatedSessionIds;
		});
	}

	hiddenModels(): string[] {
		return [...this.#hidden];
	}

	archivedSessionIds(): string[] {
		return [...this.#archivedSessionIds];
	}

	sessionFolders(): SessionFolder[] {
		return structuredClone(this.#sessionFolders);
	}

	async setSessionFolders(folders: SessionFolder[]): Promise<SessionFolder[]> {
		const next = normalizeSessionFolders(folders);
		await this.#enqueue(async () => {
			await this.#write(
				this.#hidden,
				this.#archivedSessionIds,
				undefined,
				undefined,
				undefined,
				next,
			);
			this.#sessionFolders = next;
		});
		return structuredClone(next);
	}

	unseenSessionResults(): Record<string, SessionResult> {
		return { ...this.#unseenSessionResults };
	}

	async setUnseenSessionResult(sessionId: string, result: SessionResult): Promise<void> {
		await this.#enqueue(async () => {
			if (this.#unseenSessionResults[sessionId] === result) return;
			const next = { ...this.#unseenSessionResults, [sessionId]: result };
			await this.#write(this.#hidden, this.#archivedSessionIds, this.#sessionLeaves, next);
			this.#unseenSessionResults = next;
		});
	}

	async markSessionViewed(sessionId: string): Promise<boolean> {
		let removed = false;
		await this.#enqueue(async () => {
			if (!Object.hasOwn(this.#unseenSessionResults, sessionId)) return;
			const next = { ...this.#unseenSessionResults };
			delete next[sessionId];
			await this.#write(this.#hidden, this.#archivedSessionIds, this.#sessionLeaves, next);
			this.#unseenSessionResults = next;
			removed = true;
		});
		return removed;
	}

	async setHiddenModels(hidden: string[]): Promise<string[]> {
		const nextHidden = normalizeHiddenModels(hidden);
		await this.#enqueue(async () => {
			await this.#write(nextHidden, this.#archivedSessionIds);
			this.#hidden = nextHidden;
		});
		return [...nextHidden];
	}

	async setSessionArchived(sessionId: string, archived: boolean): Promise<boolean> {
		let result = false;
		await this.#enqueue(async () => {
			const next = new Set(this.#archivedSessionIds);
			if (archived) next.add(sessionId);
			else next.delete(sessionId);
			const nextArchivedSessionIds = normalizeSessionIds([...next]);
			await this.#write(this.#hidden, nextArchivedSessionIds);
			this.#archivedSessionIds = nextArchivedSessionIds;
			result = nextArchivedSessionIds.includes(sessionId);
		});
		return result;
	}

	/** Remove a deleted session from the shared archive and result state. */
	async removeSessionArchive(sessionId: string): Promise<SessionFolder[] | undefined> {
		let changedFolders: SessionFolder[] | undefined;
		await this.#enqueue(async () => {
			const hasArchive = this.#archivedSessionIds.includes(sessionId);
			const hasResult = Object.hasOwn(this.#unseenSessionResults, sessionId);
			const inFolder = this.#sessionFolders.some((folder) => folder.sessionIds.includes(sessionId));
			if (!hasArchive && !hasResult && !inFolder && !this.approvalGate(sessionId)) return;
			const folders = inFolder
				? this.#sessionFolders.map((folder) => ({
						...folder,
						sessionIds: folder.sessionIds.filter((id) => id !== sessionId),
					}))
				: this.#sessionFolders;
			const nextArchivedSessionIds = hasArchive
				? this.#archivedSessionIds.filter((id) => id !== sessionId)
				: this.#archivedSessionIds;
			const nextResults = { ...this.#unseenSessionResults };
			delete nextResults[sessionId];
			const gatedSessionIds = this.#gatedSessionIds.filter((id) => id !== sessionId);
			await this.#write(
				this.#hidden,
				nextArchivedSessionIds,
				this.#sessionLeaves,
				nextResults,
				gatedSessionIds,
				folders,
			);
			this.#gatedSessionIds = gatedSessionIds;
			this.#archivedSessionIds = nextArchivedSessionIds;
			this.#unseenSessionResults = nextResults;
			this.#sessionFolders = folders;
			if (inFolder) changedFolders = this.sessionFolders();
		});
		return changedFolders;
	}

	/**
	 * The entry a session is reading from, when that is not the newest one written.
	 *
	 * Moving through the tree appends nothing to the session file, and the branch a
	 * child is on lives only in its memory. Without this, every rewind is undone by the
	 * next restart: the files stay as the revert left them and the conversation comes
	 * back, which is the state the whole design exists to avoid.
	 *
	 * Absent means the newest entry, so a session that never moved stores nothing.
	 */
	sessionLeaf(sessionId: string): string | undefined {
		return this.#sessionLeaves[sessionId];
	}

	/** Remember the branch a session is on, or forget it once the newest entry is live again. */
	async setSessionLeaf(sessionId: string, entryId: string | undefined): Promise<void> {
		if (this.#sessionLeaves[sessionId] === entryId) return;
		const next = { ...this.#sessionLeaves };
		if (entryId === undefined) delete next[sessionId];
		else next[sessionId] = entryId;
		// At once, because a session at its newest entry is read by what is stored here.
		this.#sessionLeaves = next;
		await this.#enqueue(() => this.#write(this.#hidden, this.#archivedSessionIds));
	}

	/** Settles once every change so far is on disk. */
	flush(): Promise<void> {
		return this.#writeQueue;
	}

	#enqueue(operation: () => Promise<void>): Promise<void> {
		const queued = this.#writeQueue.then(operation, operation);
		this.#writeQueue = queued.then(
			() => undefined,
			() => undefined,
		);
		return queued;
	}

	async #write(
		hiddenModels: readonly string[],
		archivedSessionIds: readonly string[],
		sessionLeaves: Readonly<Record<string, string>> = this.#sessionLeaves,
		unseenSessionResults: Readonly<Record<string, SessionResult>> = this.#unseenSessionResults,
		gatedSessionIds: readonly string[] = this.#gatedSessionIds,
		sessionFolders: readonly SessionFolder[] = this.#sessionFolders,
	): Promise<void> {
		await mkdir(dirname(this.#path), { recursive: true });
		await writeFileAtomically(
			this.#path,
			`${JSON.stringify({ hiddenModels, archivedSessionIds, sessionLeaves, unseenSessionResults, gatedSessionIds, sessionFolders }, null, "\t")}\n`,
		);
	}
}

/** Persistent UI preferences live beside the device-auth database. */
export function uiPreferencesPath(agentDir: string): string {
	return join(agentDir, "mica", "ui.json");
}

function readPreferences(path: string): {
	hiddenModels: string[];
	archivedSessionIds: string[];
	sessionFolders: SessionFolder[];
	sessionLeaves: Record<string, string>;
	unseenSessionResults: Record<string, SessionResult>;
	gatedSessionIds: string[];
} {
	const empty = {
		hiddenModels: [],
		archivedSessionIds: [],
		sessionFolders: [],
		sessionLeaves: {},
		unseenSessionResults: {},
		gatedSessionIds: [],
	};
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
	} catch {
		return empty;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return empty;
	}
	const preferences = parsed as PreferencesFile;
	return {
		hiddenModels: normalizeHiddenModels(preferences.hiddenModels),
		archivedSessionIds: normalizeSessionIds(preferences.archivedSessionIds),
		sessionFolders: normalizeSessionFolders(preferences.sessionFolders),
		sessionLeaves: normalizeSessionLeaves(preferences.sessionLeaves),
		unseenSessionResults: normalizeSessionResults(preferences.unseenSessionResults),
		gatedSessionIds: normalizeSessionIds(preferences.gatedSessionIds),
	};
}

function normalizeSessionFolders(value: unknown): SessionFolder[] {
	if (!Array.isArray(value)) return [];
	const folderIds = new Set<string>();
	const sessionIds = new Set<string>();
	return value.flatMap((entry) => {
		const parsed = SessionFolderSchema.safeParse(entry);
		if (!parsed.success) return [];
		const { experience } = parsed.data;
		const id = parsed.data.id.trim();
		const name = parsed.data.name.trim();
		if (!id || !name || folderIds.has(id)) return [];
		folderIds.add(id);
		const members = parsed.data.sessionIds
			.map((id) => id.trim())
			.filter((id) => {
				if (!id || sessionIds.has(id)) return false;
				sessionIds.add(id);
				return true;
			});
		return [{ id, name, experience, sessionIds: members }];
	});
}

/** A map of session id to entry id, dropping anything that is not a pair of strings. */
function normalizeSessionLeaves(value: unknown): Record<string, string> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	const leaves: Record<string, string> = {};
	for (const [sessionId, entryId] of Object.entries(value)) {
		if (typeof entryId !== "string") continue;
		const trimmed = entryId.trim();
		if (sessionId.trim().length > 0 && trimmed.length > 0) leaves[sessionId] = trimmed;
	}
	return leaves;
}

function normalizeStrings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [
		...new Set(
			value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean),
		),
	].sort();
}

function normalizeHiddenModels(value: unknown): string[] {
	return normalizeStrings(value);
}

function normalizeSessionIds(value: unknown): string[] {
	return normalizeStrings(value);
}

function normalizeSessionResults(value: unknown): Record<string, SessionResult> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
	const results: Record<string, SessionResult> = {};
	for (const [rawId, rawResult] of Object.entries(value)) {
		const sessionId = rawId.trim();
		if (!sessionId) continue;
		if (rawResult === "finished" || rawResult === "failed") results[sessionId] = rawResult;
	}
	return results;
}
