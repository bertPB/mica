import { randomUUID } from "node:crypto";
import { link, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { blobHash } from "./blobs.ts";

/*
 * Making a conversation from before the move continuable.
 *
 * The agent host runs base Pi, which refuses a transcript whose first line is
 * omp's fixed-width title slot. Everything after that line it reads happily,
 * including omp's extra entry types. Measured on five real conversations from
 * 39 MB to 82 MB: after removing that one line all five opened, and the
 * assistant, tool result, and user counts matched our own reader exactly. Base
 * Pi additionally surfaces compaction summaries and custom entries as messages,
 * which the omp reader hides, so nothing is lost by the copy.
 *
 * The original is never touched. The copy keeps the same session id, so no
 * client has to learn a new one and the sidebar shows one conversation rather
 * than two.
 */

const TITLE_PREFIX = '{"type":"title"';
const MESSAGE_PREFIX = '{"type":"message"';

/** Where a conversation is copied to, keeping its project directory and name. */
export function importedPathFor(sessionPath: string, sessionsRoot: string): string {
	return join(sessionsRoot, basename(dirname(sessionPath)), basename(sessionPath));
}

function nameFromTitleLine(line: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(line);
		if (parsed === null || typeof parsed !== "object" || !("title" in parsed)) return undefined;
		const { title } = parsed;
		return typeof title === "string" && title.trim().length > 0 ? title : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Replace any blob reference in one entry with the image bytes.
 *
 * Only called for lines that contain the marker, so the common line is never
 * parsed. A reference the host cannot resolve would reach the model as a string
 * of hex where a picture should be.
 */
async function inlineBlobs(line: string, blobsDir: string): Promise<string> {
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return line;
	}
	if (entry === null || typeof entry !== "object" || !("message" in entry)) return line;
	const { message } = entry;
	if (message === null || typeof message !== "object" || !("content" in message)) return line;
	const { content } = message;
	if (!Array.isArray(content)) return line;

	let changed = false;
	const resolved = await Promise.all(
		content.map(async (part: unknown) => {
			if (part === null || typeof part !== "object") return part;
			if (!("type" in part) || part.type !== "image" || !("data" in part)) return part;
			const { data } = part;
			if (typeof data !== "string") return part;
			const hash = blobHash(data);
			if (!hash) return part;
			try {
				const bytes = await Bun.file(join(blobsDir, hash)).bytes();
				changed = true;
				return { ...part, data: Buffer.from(bytes).toString("base64") };
			} catch {
				// Keep the reference rather than dropping the image entirely.
				return part;
			}
		}),
	);
	if (!changed) return line;
	return JSON.stringify({ ...entry, message: { ...message, content: resolved } });
}

/**
 * Copy a conversation into the writable root so the host can open it.
 *
 * Safe to call twice, and safe for two servers to call at once. The copy is
 * built under a name of this call's own and published with `link`, which creates
 * the destination only when nothing is there. So a copy already in use is never
 * replaced, and a copy interrupted half way is never published at all.
 */
export async function importForContinuation(options: {
	sessionPath: string;
	sessionsRoot: string;
	blobsDir: string;
}): Promise<string> {
	const destination = importedPathFor(options.sessionPath, options.sessionsRoot);
	if (await Bun.file(destination).exists()) return destination;

	const raw = await Bun.file(options.sessionPath).text();
	const lines = raw.split("\n");
	const first = lines[0] ?? "";
	const title = first.startsWith(TITLE_PREFIX) ? nameFromTitleLine(first) : undefined;
	const body = first.startsWith(TITLE_PREFIX) ? lines.slice(1) : lines;

	const kept: string[] = [];
	let named = false;
	for (const line of body) {
		if (line.trim().length === 0) continue;
		kept.push(line.includes("blob:sha256:") ? await inlineBlobs(line, options.blobsDir) : line);
		/*
		 * The title lived in the line just removed, and base Pi records a name as a
		 * `session_info` entry instead, so one is written here for the name to survive
		 * the copy. The sidebar then prefers it over the original.
		 *
		 * After the first message, not straight after the header, because a name that
		 * lands before any message is how a helper's transcript is told apart from a
		 * conversation: the subagents extension names one at birth, and a person renames
		 * a conversation they have read. A fork carries a parent, so a name written at
		 * birth would make the copy match both halves of that test and drop out of every
		 * listing. Writing it here is also the truthful shape, since this name was given
		 * to a conversation somebody had already had.
		 */
		if (!named && title !== undefined && line.startsWith(MESSAGE_PREFIX)) {
			named = true;
			kept.push(
				JSON.stringify({
					type: "session_info",
					id: "imported",
					parentId: null,
					timestamp: new Date().toISOString(),
					name: title,
				}),
			);
		}
	}

	await mkdir(dirname(destination), { recursive: true });
	/*
	 * A name of this call's own, because two servers can be copying the same
	 * conversation at the same moment. Sharing one staging name would have each
	 * writing into the other's file, and either could then publish an inode the
	 * other was still filling in.
	 */
	const staging = `${destination}.importing.${process.pid}.${randomUUID().slice(0, 8)}`;
	try {
		await writeFile(staging, `${kept.join("\n")}\n`);
		/*
		 * `link` rather than `rename`, because rename replaces. A copy that exists
		 * may be open and being appended to by a host, and replacing it would leave
		 * that host writing to a file no longer reachable by name, losing its work.
		 * `link` refuses instead, which is the answer we want: somebody else got
		 * there first and their copy is as good as ours.
		 */
		await link(staging, destination);
	} catch (error) {
		if (!(await Bun.file(destination).exists())) throw error;
	} finally {
		await rm(staging, { force: true });
	}
	return destination;
}
