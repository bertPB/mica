/**
 * Reading one file, within limits that keep a viewer from becoming a memory problem.
 *
 * Two ceilings, because either alone leaves a hole. A line count catches a long log; a
 * byte count catches a 3 MB minified bundle that is one line and would sail past it.
 */

import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { type FileContent, type FileStat, MicaError } from "@mica/protocol";
import { resolveReadable } from "./roots.ts";

/** OpenChamber's number, taken as-is — it is a viewer, not an editor. */
export const MAX_FILE_LINES = 5_000;

/** Checked before reading, so an oversized file is never held in memory. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".avif": "image/avif",
};

/**
 * The first `limit` lines, and whether anything was left behind.
 *
 * Stops counting at the limit rather than scanning the whole string, so a 2 MB file
 * costs the head and nothing more.
 */
export function headLines(
	text: string,
	limit: number,
): { text: string; truncatedAtLines?: number } {
	let seen = 0;
	let at = 0;

	while (seen < limit) {
		const newline = text.indexOf("\n", at);
		if (newline < 0) return { text };
		at = newline + 1;
		seen += 1;
	}

	// Nothing after the cut means the file simply ended there.
	if (at >= text.length) return { text };
	return { text: text.slice(0, at - 1), truncatedAtLines: limit };
}

/**
 * Whether these bytes are text.
 *
 * A NUL byte is the signal every tool uses, because no text encoding this viewer can
 * render produces one. Only the head is examined — a file that starts as text and turns
 * binary a megabyte in is not worth the whole scan.
 */
function looksBinary(bytes: Uint8Array): boolean {
	const limit = Math.min(bytes.length, 8_000);
	for (let index = 0; index < limit; index += 1) {
		if (bytes[index] === 0) return true;
	}
	return false;
}

export async function readFileContent(requested: string): Promise<FileContent> {
	const path = await resolveReadable(requested);

	const info = await stat(path);
	if (info.isDirectory()) {
		throw new MicaError("invalid_request", `not a file: ${requested}`);
	}
	/*
	 * Checked positively, rather than by ruling out directories.
	 *
	 * A socket, pipe or device node stats without complaint and then fails to open —
	 * `ENXIO: no such device or address` — which reaches the panel as an errno where a
	 * sentence belongs. `/tmp` is full of them.
	 */
	if (!info.isFile()) {
		throw new MicaError(
			"invalid_request",
			`not a regular file — a socket, pipe or device: ${requested}`,
		);
	}

	const base = { path, size: info.size, modifiedAt: info.mtimeMs };
	const mimeType = IMAGE_TYPES[extname(path).toLowerCase()];

	/*
	 * The ceiling is applied before reading, not after.
	 *
	 * Reading first and rejecting afterwards still pulls the whole file into memory,
	 * which is the cost the ceiling exists to avoid. It applies to images before
	 * encoding too, since base64 adds a third again on top.
	 */
	if (info.size > MAX_FILE_BYTES) {
		return { kind: "binary", ...base };
	}

	const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());

	if (mimeType) {
		return { kind: "image", mimeType, base64: Buffer.from(bytes).toString("base64"), ...base };
	}

	// Not decoded into mojibake to pretend it is readable.
	if (looksBinary(bytes)) return { kind: "binary", ...base };

	const { text, truncatedAtLines } = headLines(new TextDecoder().decode(bytes), MAX_FILE_LINES);
	return {
		kind: "text",
		content: text,
		...(truncatedAtLines !== undefined ? { truncatedAtLines } : {}),
		...base,
	};
}

/**
 * Size and mtime only.
 *
 * Its own function because the freshness poll runs every two seconds on the open file
 * and must never read contents to find out whether they changed.
 */
export async function statFileAt(requested: string): Promise<FileStat> {
	const path = await resolveReadable(requested);
	const info = await stat(path);
	return { path, size: info.size, modifiedAt: info.mtimeMs };
}
