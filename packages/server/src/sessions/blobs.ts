import { join } from "node:path";
import type { ChatMessage, ContentPart } from "@mica/protocol";

/*
 * Images omp stored outside the transcript.
 *
 * Above about a kilobyte omp wrote the bytes into a shared directory named by
 * their SHA-256 and left `blob:sha256:<hash>` in the entry. 139 of the 1705
 * transcripts on one real machine hold one. Base Pi has no such concept: it
 * inlines image bytes, and it has no resolver, so a reference reaching the
 * browser would be handed to an `img` tag as though it were data.
 *
 * Resolved on read and never rewritten. Rewriting would mean editing gigabytes
 * of somebody's conversations to delete a few lines of reader code.
 */

const BLOB_PREFIX = "blob:sha256:";
/** Exactly 64 lowercase hex characters, matching what omp would have written. */
const BLOB_HASH = /^[a-f0-9]{64}$/;

/** The hash a blob reference names, or null when this is not one. */
export function blobHash(data: string): string | null {
	if (!data.startsWith(BLOB_PREFIX)) return null;
	const hash = data.slice(BLOB_PREFIX.length);
	return BLOB_HASH.test(hash) ? hash : null;
}

async function inlinePart(part: ContentPart, blobsDir: string): Promise<ContentPart> {
	if (part.type !== "image") return part;
	const hash = blobHash(part.data);
	if (!hash) return part;
	try {
		const bytes = await Bun.file(join(blobsDir, hash)).bytes();
		return { ...part, data: Buffer.from(bytes).toString("base64") };
	} catch {
		/*
		 * The blob is gone, or was never ours. Keep the reference rather than
		 * dropping the part, so a missing image reads as one unresolved image
		 * instead of a message that quietly lost content.
		 */
		return part;
	}
}

/**
 * The same messages, with any blob reference replaced by the image bytes.
 *
 * Only messages holding a reference are copied. A transcript without one is
 * returned untouched, which is the common case by a wide margin.
 */
export async function inlineBlobImages(
	messages: ChatMessage[],
	blobsDir: string,
): Promise<ChatMessage[]> {
	let changed = false;
	const resolved = await Promise.all(
		messages.map(async (message) => {
			if (!Array.isArray(message.content)) return message;
			if (!message.content.some((part) => part.type === "image" && blobHash(part.data) !== null)) {
				return message;
			}
			changed = true;
			const content = await Promise.all(message.content.map((part) => inlinePart(part, blobsDir)));
			return { ...message, content };
		}),
	);
	return changed ? resolved : messages;
}
