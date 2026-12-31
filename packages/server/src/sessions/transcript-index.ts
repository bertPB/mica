import {
	buildContextEntries,
	type FileEntry,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

/*
 * Reading a conversation without parsing all of it.
 *
 * A transcript is read to show what the agent has in context, and after a
 * compaction that is a sliver of the file: 65 messages out of 22,503 lines on
 * the largest conversation this was measured against. Parsing the whole file to
 * find them cost 277 ms and 152 MB, and nine tenths of that was spent on entries
 * nothing would go on to look at.
 *
 * So the file is walked by line, reading only the fields that place an entry in
 * the tree, and only the entries base Pi would put in context are parsed.
 *
 * The selection is not made here. An earlier version of this worked the branch
 * out by hand and disagreed with base Pi on two of fourteen conversations, which
 * is the kind of difference that shows up as history quietly missing. Instead
 * the walk builds stub entries carrying structure and no payload, and
 * `buildContextEntries` picks from those exactly as it would from the real ones.
 */

/**
 * How far into a line the placing fields are looked for.
 *
 * A `message` line carries all three inside 84 bytes and those are 99% of a
 * transcript. `custom_message` can carry its id past 17 kB, so a miss falls
 * through to parsing that one line and the walk stays exact.
 */
const PREFIX_BYTES = 512;
const NEWLINE = 0x0a;
/**
 * Past this share of the file, indexing is not worth it.
 *
 * A conversation that has never compacted has its whole branch in context, so
 * the walk would find almost every line and then parse them one slice at a time.
 * Reading the file once is cheaper, and this is the line where that turns over.
 */
const WHOLE_FILE_SHARE = 0.6;

const decoder = new TextDecoder();

type IndexedLine = {
	offset: number;
	length: number;
	type: string;
	id: string | undefined;
	parentId: string | null;
	firstKeptEntryId?: string | undefined;
};

/**
 * The end of the JSON string starting at `at`, or -1 if the text runs out.
 *
 * Escapes are honoured, so a quote inside a value cannot end it early.
 */
function endOfString(text: string, at: number): number {
	let cursor = at + 1;
	while (cursor < text.length) {
		const char = text[cursor];
		if (char === "\\") {
			cursor += 2;
			continue;
		}
		if (char === '"') return cursor;
		cursor += 1;
	}
	return -1;
}

/**
 * String fields of the outermost object, read without parsing the entry.
 *
 * Top-level, and that word is the whole point. This was an `indexOf('"id":')`
 * over the line, which finds whichever `"id":` comes first — and an entry is
 * free to carry an object that has one of its own. A `custom` entry from the
 * web-search extension is written `{"type":"custom","customType":…,"data":
 * {"id":"mtwp…"},"id":"d1af…"}`: the nested id sits at offset 59 and won.
 *
 * The stub then carried an id no child names as its parent, so the branch broke
 * at that entry and `buildContextEntries` kept only the fragment after it. A
 * conversation that had run for a minute came back as three messages, and the
 * session read as empty.
 *
 * A miss was already handled — the caller parses that one line — but a confident
 * wrong answer never reached the fallback. So depth is tracked, and only a key
 * of the outermost object is a key at all. A value that is a string is passed
 * over on the way: it is not followed by a colon, so it cannot be mistaken for
 * one.
 */
type TopLevelFields = {
	type?: string;
	id?: string;
	parentId?: string | null;
	firstKeptEntryId?: string;
};

const WANTED = new Set(["type", "id", "parentId", "firstKeptEntryId"]);

function topLevelFields(text: string): TopLevelFields {
	const fields: TopLevelFields = {};
	let at = text.indexOf("{");
	if (at < 0) return fields;
	at += 1;
	let depth = 1;
	while (at < text.length && depth > 0) {
		const char = text[at];
		if (char === '"') {
			const end = endOfString(text, at);
			// A truncated string is the end of what this prefix can say.
			if (end < 0) return fields;
			if (depth === 1) {
				const key = text.slice(at + 1, end);
				let cursor = end + 1;
				while (cursor < text.length && text[cursor] === " ") cursor += 1;
				if (text[cursor] === ":" && WANTED.has(key)) {
					cursor += 1;
					while (cursor < text.length && text[cursor] === " ") cursor += 1;
					if (text.startsWith("null", cursor)) {
						if (key === "parentId") fields.parentId = null;
					} else if (text[cursor] === '"') {
						const valueEnd = endOfString(text, cursor);
						if (valueEnd < 0) return fields;
						const value = text.slice(cursor + 1, valueEnd);
						if (key === "type") fields.type = value;
						else if (key === "id") fields.id = value;
						else if (key === "parentId") fields.parentId = value;
						else fields.firstKeptEntryId = value;
					}
				}
			}
			at = end + 1;
			continue;
		}
		if (char === "{" || char === "[") depth += 1;
		else if (char === "}" || char === "]") depth -= 1;
		at += 1;
	}
	return fields;
}

/**
 * Every line, as where it sits in the file and what places it in the tree.
 *
 * A compaction entry also carries the boundary `buildContextEntries` keeps from.
 * Those entries are large — 5.8 MB across nineteen of them on the conversation
 * measured — so the boundary is read as text rather than by parsing them.
 */
export function indexTranscript(bytes: Uint8Array): IndexedLine[] {
	const lines: IndexedLine[] = [];
	let at = 0;
	while (at < bytes.length) {
		let end = bytes.indexOf(NEWLINE, at);
		if (end < 0) end = bytes.length;
		if (end > at) {
			const prefix = decoder.decode(bytes.subarray(at, Math.min(end, at + PREFIX_BYTES)));
			const scanned = topLevelFields(prefix);
			const type = scanned.type;
			if (typeof type === "string") {
				let id = scanned.id;
				let parentId = scanned.parentId;
				let firstKeptEntryId: string | undefined;

				if (type === "compaction") {
					const whole = topLevelFields(decoder.decode(bytes.subarray(at, end)));
					firstKeptEntryId = whole.firstKeptEntryId;
					if (id === undefined) id = whole.id;
					if (parentId === undefined) parentId = whole.parentId ?? null;
				} else if (type !== "session" && (id === undefined || parentId === undefined)) {
					// The prefix did not reach them. Pay for this one line.
					try {
						const whole = JSON.parse(decoder.decode(bytes.subarray(at, end))) as Record<
							string,
							unknown
						>;
						id = typeof whole.id === "string" ? whole.id : undefined;
						parentId = typeof whole.parentId === "string" ? whole.parentId : null;
					} catch {
						// A line that does not parse is skipped by the whole-file read too.
					}
				}
				lines.push({
					offset: at,
					length: end - at,
					type,
					id: id ?? undefined,
					parentId: parentId === undefined ? null : parentId,
					...(firstKeptEntryId !== undefined ? { firstKeptEntryId } : {}),
				});
			}
		}
		at = end + 1;
	}
	return lines;
}

/** Structure and no payload, which is all `buildContextEntries` reads. */
function stubsFrom(lines: readonly IndexedLine[]): SessionEntry[] {
	const stubs: SessionEntry[] = [];
	for (const line of lines) {
		if (line.type === "session" || line.id === undefined) continue;
		const stub: Record<string, unknown> = {
			type: line.type,
			id: line.id,
			parentId: line.parentId,
		};
		if (line.type === "compaction") stub.firstKeptEntryId = line.firstKeptEntryId;
		/*
		 * Pi 0.87 reads `message.role` to drop kept system messages. A stub has no role,
		 * so it keeps them; the caller runs `buildContextEntries` again on the parsed
		 * entries, which drops them there.
		 */
		if (line.type === "message") stub.message = {};
		stubs.push(stub as unknown as SessionEntry);
	}
	return stubs;
}

function parseChosen(bytes: Uint8Array, chosen: readonly IndexedLine[]): FileEntry[] {
	return parseSessionEntries(
		chosen
			.map((line) => decoder.decode(bytes.subarray(line.offset, line.offset + line.length)))
			.join("\n"),
	);
}

/**
 * Whether this transcript can be placed by id at all.
 *
 * A version 1 file has no ids until `migrateV1ToV2` invents them from array
 * order, so there is nothing to index and the migration would answer differently
 * for a subset than for the file. Those are read whole.
 */
function indexableVersion(bytes: Uint8Array): boolean {
	const head = decoder.decode(bytes.subarray(0, 400));
	return Number(/"type":"session"[^\n]*?"version":(\d+)/.exec(head)?.[1] ?? "1") >= 2;
}

/**
 * The entries base Pi would put in context, and the session header.
 *
 * `undefined` when the file is better read whole, which the caller must then do.
 * The header is always included: the version is read from it, and an absent one
 * reads as version 1, which would invite a migration to rewrite every id.
 */
export async function readContextEntries(
	path: string,
	leafId?: string | null,
): Promise<FileEntry[] | undefined> {
	const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
	if (!indexableVersion(bytes)) return undefined;

	const lines = indexTranscript(bytes);
	const contextIds = new Set(
		buildContextEntries(stubsFrom(lines), leafId).map((entry) => entry.id),
	);
	const header = lines.find((line) => line.type === "session");
	const chosen = lines.filter(
		(line) => line === header || (line.id !== undefined && contextIds.has(line.id)),
	);
	if (chosen.length > lines.length * WHOLE_FILE_SHARE) return undefined;

	const entries = parseChosen(bytes, chosen);
	migrateSessionEntries(entries);
	return entries;
}

/**
 * Whether this transcript holds a compaction at all.
 *
 * A byte search for the entry's type, not a parse and not even an index: both
 * writers produce compact JSON, so the token below is how a compaction line begins
 * its type, and a search over the bytes costs a fraction of walking the lines.
 * A false hit — the token quoted inside a message — only sends the caller down the
 * full path, which is correct anyway. Most conversations have never compacted, and
 * for those the archive a reader might ask for is empty by definition; knowing that
 * here saves parsing the file and projecting the branch to find out.
 */
export async function transcriptHasCompaction(path: string): Promise<boolean> {
	const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
	return COMPACTION_TOKENS.some((token) => bytes.indexOf(token) !== -1);
}

const COMPACTION_TOKENS = ['"type":"compaction"', '"type": "compaction"'];
