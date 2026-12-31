import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import {
	type FileEntry,
	migrateSessionEntries,
	parseSessionEntries,
} from "@earendil-works/pi-coding-agent";

/*
 * Reading a transcript off disk.
 *
 * Base Pi does not export its own `loadEntriesFromFile`, only the two pieces
 * this needs: `parseSessionEntries`, which turns JSONL into entries and skips a
 * line it cannot parse, and `migrateSessionEntries`, which brings an older file
 * up to the current version. Both are the versions the agent itself uses, so a
 * transcript reads here exactly as the host reads it.
 *
 * A torn final line needs no special handling: a transcript is only appended
 * to, and a line that does not parse is skipped. An omp transcript opens with a
 * padded `{"type":"title"}` line, which parses into an entry nothing downstream
 * claims, and is dropped here so it cannot join a branch by accident.
 */

/** An entry with no id cannot sit in the tree, whatever else it says. */
function isPlaceable(entry: FileEntry): boolean {
	if (entry.type === "session") return true;
	return "id" in entry && typeof entry.id === "string" && entry.id.length > 0;
}

export function migrateReadEntries(entries: FileEntry[]): FileEntry[] {
	const legacy =
		(entries.find((entry) => entry.type === "session") as { version?: number } | undefined)
			?.version ?? 1;
	const legacyIds =
		legacy < 2
			? entries
					.filter((entry) => entry.type !== "session")
					.map(
						(entry, ordinal) =>
							`legacy:${ordinal}:${createHash("sha256").update(JSON.stringify(entry)).digest("hex")}`,
					)
			: [];
	migrateSessionEntries(entries);
	if (legacy < 2) {
		// Pi generates random migration IDs. Read-only anchors must survive another read.
		const ids = new Map(
			entries
				.filter((entry) => entry.type !== "session")
				.map((entry, ordinal) => [entry.id, legacyIds[ordinal]]),
		);
		for (const entry of entries) {
			if (entry.type === "session") continue;
			entry.id = ids.get(entry.id) ?? entry.id;
			entry.parentId = entry.parentId === null ? null : (ids.get(entry.parentId) ?? entry.parentId);
			if (entry.type === "compaction")
				entry.firstKeptEntryId = ids.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId;
		}
	}
	return entries.filter(isPlaceable);
}

/**
 * Reads of one file that are already running, so they are only run once.
 *
 * Opening a conversation asks for history, the model it was left on, and the
 * changes along the way, all at the same moment and all off the same file. Each
 * one parsed it again: on a 73 MB transcript that was three parses at once,
 * competing on the loop that serves every other request, and taking far longer
 * together than any of them did alone.
 *
 * A read that is in flight is handed to whoever else asks for the same file
 * meanwhile. Nothing is kept afterwards — the entry leaves as soon as it
 * settles — so this holds one parse where it used to hold three, and holds it no
 * longer than the shortest-lived of them.
 *
 * Keyed by size and modification time as well as path, so an appended transcript
 * is never served a read that started before the append.
 */
const inFlight = new Map<string, Promise<FileEntry[]>>();

/** One transcript's entries, migrated, in file order. */
export async function readEntries(path: string): Promise<FileEntry[]> {
	let key = path;
	try {
		const info = await stat(path);
		key = `${path}:${info.size}:${info.mtimeMs}`;
	} catch {
		// Let the read itself report a file that is not there.
	}
	const running = inFlight.get(key);
	if (running) return running;

	const pending = (async () => {
		return migrateReadEntries(parseSessionEntries(await Bun.file(path).text()));
	})();
	inFlight.set(key, pending);
	try {
		return await pending;
	} finally {
		if (inFlight.get(key) === pending) inFlight.delete(key);
	}
}
