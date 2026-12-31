/**
 * How many messages a session actually holds.
 *
 * omp reports a `messageCount` on every listed session and it is not one. Measured
 * against a real store of 63 sessions it said 0, 1, 2 or 3 for conversations holding
 * 19 to 374 messages — a session with 182 messages was listed as `0 msg`. Its listing
 * runs in 41ms across 146 MB, so it is reading a slice of each file rather than the
 * whole thing, and counting whatever falls inside it.
 *
 * The sidebar has to say something true, so the count is taken here instead.
 *
 * **A prefix check on raw bytes, not a parse.** Every line omp writes is a JSON object
 * whose first key is `type` — verified across all 22,641 entries in that store, where
 * the prefix test and a full `JSON.parse` of every line agreed exactly, 14,561 messages
 * either way. Parsing takes about a second, decoding to text a quarter of that, and
 * this 144ms. A plain substring search would be wrong whatever it ran on:
 * `"type":"message"` also appears *inside* message content, and counting those
 * overstated the total by 483.
 */

import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type ExecutionTarget, ExecutionTargetSchema } from "@mica/protocol";

const MESSAGE_LINE = new TextEncoder().encode('{"type":"message"');
const SESSION_INFO_LINE = new TextEncoder().encode('{"type":"session_info"');
const SESSION_LINE = new TextEncoder().encode('{"type":"session"');
/**
 * omp's title slot, the fixed-width first line of a conversation it wrote.
 *
 * Base Pi has no such line and records a name by appending a `session_info`
 * entry instead. Both are read, because a conversation from before the move
 * keeps its title here and nowhere else.
 */
const TITLE_LINE = new TextEncoder().encode('{"type":"title"');
const NEWLINE = 0x0a;

/** What the session header says about a conversation. */
export type SessionHeader = {
	id: string;
	cwd: string;
	/** Milliseconds, from the header's own timestamp rather than the file's. */
	created: number;
	/** Set when this conversation was forked from another. */
	parentSessionPath?: string;
};

/** What one pass over a session file can tell us without parsing all of it. */
export type SessionScan = {
	experience?: "code" | "chat";
	/** The paired PC the session's tools run on. */
	target?: ExecutionTarget;
	/** Messages the conversation holds. */
	messages: number;
	/**
	 * The name the newest `session_info` entry gives.
	 *
	 * This is how base Pi records a rename: it appends an entry rather than
	 * rewriting omp's fixed-width first line. The last one written wins, so the
	 * scan keeps overwriting as it goes.
	 */
	name?: string;
	/**
	 * Named before it held a message.
	 *
	 * A person renames a conversation they have read, so a name that arrives first
	 * came from a machine. With a parent in the header this is how a helper's own
	 * transcript is told from a conversation somebody forked on purpose: base Pi
	 * writes a parent for both, and only the helper is named at birth.
	 */
	namedAtBirth?: boolean;
	/**
	 * The header, absent when the file is not a transcript at all.
	 *
	 * Not always the first line: a conversation written by omp begins with its
	 * fixed-width title slot, so the header is the line after it.
	 */
	header?: SessionHeader;
	/** The first thing the user said, which the sidebar shows as a preview. */
	firstMessage?: string;
};

/** Messages in one session file's contents. */
export function countMessagesIn(file: Uint8Array): number {
	return scanSession(file).messages;
}

/**
 * One walk over a session file: the count, the name, the header, the preview.
 *
 * Everything a listing needs comes from here, because the walk is paid for
 * anyway. It used to come from omp's own listing, which read every file a
 * second time and reported a message count that was wrong.
 *
 * Message lines are matched on raw bytes and never parsed, because there are
 * tens of thousands of them and parsing every one costs about a second on a
 * large store where this costs 144 ms.
 *
 * Four lines are parsed, at most, however long the conversation is: the header,
 * the first message, each rare `session_info`, and the final line. The final
 * line is parsed because a transcript is only ever appended to, so it is the one
 * line a reader can catch half written, and a prefix check alone would count an
 * entry that is not there yet.
 *
 * `session_info` lines are parsed rather than pattern-matched because a name can
 * contain anything, including the message marker itself.
 */
export function scanSession(file: Uint8Array): SessionScan {
	let messages = 0;
	let name: string | undefined;
	let title: string | undefined;
	let header: SessionHeader | undefined;
	let firstMessage: string | undefined;
	let namedAtBirth = false;
	let experience: "code" | "chat" | undefined;
	let target: ExecutionTarget | undefined;
	const customLine = new TextEncoder().encode('{"type":"custom",');
	let at = 0;

	// Walked by line boundary rather than split, so a 35 MB session is not copied into
	// an array of every line just to count some of them.
	while (at < file.length) {
		const newline = file.indexOf(NEWLINE, at);
		const end = newline < 0 ? file.length : newline;
		const terminated = newline >= 0;

		if (
			startsWith(file, at, MESSAGE_LINE) &&
			(terminated || isWholeEntry(file.subarray(at, end)))
		) {
			messages += 1;
			// Only the first is read. The rest are counted and left alone.
			if (firstMessage === undefined) {
				firstMessage = readFirstUserText(file.subarray(at, end));
			}
		}
		if (startsWith(file, at, SESSION_INFO_LINE)) {
			const named = readName(file.subarray(at, end));
			// A whole entry sets the name, and one naming nothing clears it. An entry
			// that says nothing about the name leaves what is known standing.
			if (named) {
				name = named.name;
				/*
				 * Named before it had said anything. A person renames a conversation they
				 * have read, so this is a machine naming one at birth, which is what the
				 * subagents extension does to every helper it starts.
				 */
				if (messages === 0 && named.name !== undefined) namedAtBirth = true;
			}
		}
		if (header === undefined && startsWith(file, at, SESSION_LINE)) {
			// Cannot also be a `session_info` line: one has a quote after `session`, the
			// other an underscore, so the two prefixes never both match.
			header = readHeader(file.subarray(at, end));
		}
		if (title === undefined && startsWith(file, at, TITLE_LINE)) {
			title = readTitle(file.subarray(at, end));
		}
		if (startsWith(file, at, customLine)) {
			try {
				const entry = JSON.parse(new TextDecoder().decode(file.subarray(at, end)));
				if (
					entry.customType === "mica-experience" &&
					(entry.data?.experience === "chat" || entry.data?.experience === "code")
				) {
					experience = entry.data.experience;
				}
				if (entry.customType === "mica-target") {
					const parsed = ExecutionTargetSchema.safeParse(entry.data);
					if (parsed.success) target = parsed.data;
				}
			} catch {}
		}

		if (!terminated) break;
		at = newline + 1;
	}

	/*
	 * A `session_info` name wins over omp's title slot. Base Pi records a rename by
	 * appending that entry, so where both exist the entry is the later action.
	 */
	const chosen = name ?? title;

	return {
		messages,
		...(experience === undefined ? {} : { experience }),
		...(target === undefined ? {} : { target }),
		...(chosen === undefined ? {} : { name: chosen }),
		...(header === undefined ? {} : { header }),
		...(firstMessage === undefined ? {} : { firstMessage }),
		...(namedAtBirth ? { namedAtBirth: true } : {}),
	};
}

/** The title from omp's first-line slot. */
function readTitle(line: Uint8Array): string | undefined {
	try {
		const entry: unknown = JSON.parse(new TextDecoder().decode(line));
		if (entry === null || typeof entry !== "object" || !("title" in entry)) return undefined;
		const { title } = entry;
		return typeof title === "string" && title.trim().length > 0 ? title : undefined;
	} catch {
		return undefined;
	}
}

/** The header entry, or nothing when this line is not one we understand. */
function readHeader(line: Uint8Array): SessionHeader | undefined {
	let entry: unknown;
	try {
		entry = JSON.parse(new TextDecoder().decode(line));
	} catch {
		return undefined;
	}
	if (entry === null || typeof entry !== "object") return undefined;
	const { id, cwd, timestamp, parentSession } = entry as Record<string, unknown>;
	if (typeof id !== "string" || typeof cwd !== "string") return undefined;
	const created = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
	return {
		id,
		cwd,
		// A header with an unreadable timestamp still names a conversation. The file's
		// own time stands in, which is what the caller passes for `modified` anyway.
		created: Number.isFinite(created) ? created : 0,
		...(typeof parentSession === "string" && parentSession.length > 0
			? { parentSessionPath: parentSession }
			: {}),
	};
}

/** The text of a message entry, when it is the user speaking. */
function readFirstUserText(line: Uint8Array): string | undefined {
	let entry: unknown;
	try {
		entry = JSON.parse(new TextDecoder().decode(line));
	} catch {
		return undefined;
	}
	const message = (entry as { message?: unknown }).message;
	if (message === null || typeof message !== "object") return undefined;
	const { role, content } = message as { role?: unknown; content?: unknown };
	if (role !== "user" || !Array.isArray(content)) return undefined;
	for (const part of content) {
		if (part !== null && typeof part === "object") {
			const { type, text } = part as { type?: unknown; text?: unknown };
			if (type === "text" && typeof text === "string" && text.trim().length > 0) return text;
		}
	}
	return undefined;
}

/** Whether this line is a complete JSON object rather than a torn tail. */
function isWholeEntry(line: Uint8Array): boolean {
	try {
		const entry: unknown = JSON.parse(new TextDecoder().decode(line));
		return entry !== null && typeof entry === "object";
	} catch {
		return false;
	}
}

/**
 * The name a `session_info` line carries.
 *
 * `undefined` means the line said nothing usable, either because it is torn or
 * because it carries no `name` at all. `{ name: undefined }` is different: the
 * entry is whole and names nothing, which is how a rename to nothing is
 * recorded, and it has to be able to clear an earlier name.
 */
function readName(line: Uint8Array): { name: string | undefined } | undefined {
	let entry: unknown;
	try {
		entry = JSON.parse(new TextDecoder().decode(line));
	} catch {
		// A torn final line is normal on a session being written right now.
		return undefined;
	}
	if (entry === null || typeof entry !== "object" || !("name" in entry)) return undefined;
	const { name } = entry;
	if (typeof name !== "string") return { name: undefined };
	return { name: name.trim().length > 0 ? name : undefined };
}

function startsWith(file: Uint8Array, at: number, marker: Uint8Array): boolean {
	if (at + marker.length > file.length) return false;
	for (let offset = 0; offset < marker.length; offset += 1) {
		if (file[at + offset] !== marker[offset]) return false;
	}
	return true;
}

type Held = { size: number; modifiedAt: number; scan: SessionScan };

/**
 * The file's shape. Versioned so an older one is discarded rather than misread.
 *
 * Version 2 added the header and the preview, so that a listing comes from this
 * scan rather than from a second read of every file. Version 3 added whether the
 * conversation was named before it held a message, which is how a helper's own
 * transcript is kept out of the sidebar.
 */
const CACHE_VERSION = 4;

type StoredEntry = {
	experience?: "code" | "chat";
	target?: ExecutionTarget;
	size: number;
	modifiedAt: number;
	messages: number;
	name?: string;
	header?: SessionHeader;
	firstMessage?: string;
	namedAtBirth?: boolean;
};

function sessionHeader(value: unknown): SessionHeader | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const { id, cwd, created, parentSessionPath } = value as Record<string, unknown>;
	if (typeof id !== "string" || typeof cwd !== "string" || typeof created !== "number") {
		return undefined;
	}
	return {
		id,
		cwd,
		created,
		...(typeof parentSessionPath === "string" ? { parentSessionPath } : {}),
	};
}

function storedEntry(value: unknown): StoredEntry | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const {
		size,
		modifiedAt,
		messages,
		name,
		header,
		firstMessage,
		namedAtBirth,
		experience,
		target,
	} = value as Record<string, unknown>;
	if (typeof size !== "number" || typeof modifiedAt !== "number" || typeof messages !== "number") {
		return undefined;
	}
	const parsed = sessionHeader(header);
	return {
		size,
		modifiedAt,
		messages,
		...(experience === "chat" || experience === "code" ? { experience } : {}),
		...(ExecutionTargetSchema.safeParse(target).success
			? { target: target as ExecutionTarget }
			: {}),
		...(typeof name === "string" && name.length > 0 ? { name } : {}),
		...(parsed ? { header: parsed } : {}),
		...(typeof firstMessage === "string" && firstMessage.length > 0 ? { firstMessage } : {}),
		...(namedAtBirth === true ? { namedAtBirth: true } : {}),
	};
}

export type SessionScansOptions = {
	/** Injectable file read, for tests. */
	read?: (path: string) => Promise<Uint8Array>;
	/**
	 * Where to keep what has been scanned, so a restart does not re-read
	 * everything. Left unset, the cache lives only for this process.
	 */
	cachePath?: string;
};

/**
 * Remembers what one scan found until the file it came from changes.
 *
 * A session file is append-only, so its size and modification time together are enough
 * to know the result still stands. Without this the sidebar re-read every session on
 * every refresh: 340ms across that same store, on a list that refreshes whenever a
 * title lands.
 *
 * Bounded by the number of sessions on disk, which is the same set the sidebar is
 * already holding — so no eviction. Nothing here is a copy of file contents, only two
 * numbers and a short name per session.
 *
 * Held in memory alone, the first listing after every start read every transcript:
 * 1128 MB across 254 conversations on one real machine, which took 7.6 seconds cold
 * and 0.5 seconds once the operating system had the files cached. So it is written to
 * disk as well, and a start now reads a few kilobytes instead.
 */
export class SessionScans {
	#cache = new Map<string, Held>();
	#read: (path: string) => Promise<Uint8Array>;
	#cachePath: string | undefined;
	#loaded: Promise<void> | undefined;
	#dirty = false;

	constructor(options: SessionScansOptions = {}) {
		this.#read =
			options.read ?? (async (path) => new Uint8Array(await Bun.file(path).arrayBuffer()));
		this.#cachePath = options.cachePath;
	}

	/**
	 * What a session holds, reading it only if the file has changed.
	 *
	 * `undefined` means the file could not be read and nothing was remembered
	 * about it, so a caller listing conversations should leave it out rather than
	 * invent one. That happens when a file is deleted or renamed mid-listing.
	 */
	async of(
		path: string,
		size: number,
		modifiedAt: number,
		requireComplete = false,
	): Promise<SessionScan | undefined> {
		await this.#load();
		const held = this.#cache.get(path);
		if (held && held.size === size && held.modifiedAt === modifiedAt) return held.scan;

		let scan: SessionScan;
		try {
			scan = scanSession(await this.#read(path));
		} catch (error) {
			if (requireComplete && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			// Deleted, unreadable, or renamed under us. Keep what we had rather than
			// reporting a conversation as empty because one read failed.
			return held?.scan;
		}

		this.#cache.set(path, { size, modifiedAt, scan });
		this.#dirty = true;
		return scan;
	}

	/**
	 * Write the cache out, keeping only the conversations named.
	 *
	 * Called with the paths a listing just walked, so a conversation that has been
	 * deleted leaves the file rather than accumulating forever. Does nothing when
	 * no path was configured, and nothing when nothing changed.
	 */
	async persist(keep: Iterable<string>): Promise<void> {
		if (this.#cachePath === undefined) return;
		const wanted = new Set(keep);
		let pruned = false;
		for (const path of [...this.#cache.keys()]) {
			if (!wanted.has(path)) {
				this.#cache.delete(path);
				pruned = true;
			}
		}
		if (!this.#dirty && !pruned) return;

		const entries: Record<string, StoredEntry> = {};
		for (const [path, held] of this.#cache) {
			entries[path] = {
				size: held.size,
				modifiedAt: held.modifiedAt,
				messages: held.scan.messages,
				...(held.scan.experience === undefined ? {} : { experience: held.scan.experience }),
				...(held.scan.target === undefined ? {} : { target: held.scan.target }),
				...(held.scan.name !== undefined ? { name: held.scan.name } : {}),
				...(held.scan.header !== undefined ? { header: held.scan.header } : {}),
				...(held.scan.firstMessage !== undefined
					? // Only what a preview shows is kept, so the cache stays small.
						{ firstMessage: held.scan.firstMessage.slice(0, 200) }
					: {}),
				...(held.scan.namedAtBirth === true ? { namedAtBirth: true } : {}),
			};
		}

		/*
		 * Written beside and renamed over, so a start that races a write reads one
		 * whole file or the previous one, never half of either. A cache is not worth
		 * failing a listing over, so a write that cannot happen is dropped quietly.
		 */
		try {
			await mkdir(dirname(this.#cachePath), { recursive: true });
			const staging = `${this.#cachePath}.writing`;
			await writeFile(staging, JSON.stringify({ version: CACHE_VERSION, entries }));
			await rename(staging, this.#cachePath);
			this.#dirty = false;
		} catch {
			// Read-only disk, or a directory that vanished. The in-memory cache stands.
		}
	}

	#load(): Promise<void> {
		if (this.#loaded) return this.#loaded;
		this.#loaded = (async () => {
			if (this.#cachePath === undefined) return;
			let parsed: unknown;
			try {
				parsed = JSON.parse(await Bun.file(this.#cachePath).text());
			} catch {
				// Absent on a first run, and unreadable is the same as absent here.
				return;
			}
			if (parsed === null || typeof parsed !== "object") return;
			const { version, entries } = parsed as Record<string, unknown>;
			if (version !== CACHE_VERSION || entries === null || typeof entries !== "object") return;
			for (const [path, value] of Object.entries(entries)) {
				const entry = storedEntry(value);
				if (!entry) continue;
				/*
				 * Everything that was stored comes back. Restoring only the count and the
				 * name meant a warm start had scans with no header, and a listing drops a
				 * conversation whose header it cannot see.
				 */
				this.#cache.set(path, {
					size: entry.size,
					modifiedAt: entry.modifiedAt,
					scan: {
						messages: entry.messages,
						...(entry.experience === undefined ? {} : { experience: entry.experience }),
						...(entry.target === undefined ? {} : { target: entry.target }),
						...(entry.name !== undefined ? { name: entry.name } : {}),
						...(entry.header !== undefined ? { header: entry.header } : {}),
						...(entry.firstMessage !== undefined ? { firstMessage: entry.firstMessage } : {}),
						...(entry.namedAtBirth === true ? { namedAtBirth: true } : {}),
					},
				});
			}
		})();
		return this.#loaded;
	}

	/** Sessions currently remembered. For tests, and for anyone wondering what this holds. */
	get size(): number {
		return this.#cache.size;
	}
}
