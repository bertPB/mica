/**
 * Reading files a session can reach.
 *
 * Separate from `DirectoryListingSchema` in `sessions.ts`, which exists to pick a
 * working directory and is directories-only by design. This one carries files, sizes
 * and contents, because it backs a viewer rather than a picker.
 */
import { z } from "zod";

/** The largest file one upload request may store. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** One entry in a directory. */
export const FileEntrySchema = z.object({
	name: z.string(),
	path: z.string(),
	/**
	 * `other` is a socket, pipe, or device node — it exists and is worth showing, but
	 * it cannot be read. A directory like `/tmp` is full of them.
	 */
	kind: z.enum(["file", "directory", "other"]),
	size: z.int().nonnegative(),
	modifiedAt: z.number(),
	ignored: z.boolean().optional(),
});
export type FileEntry = z.infer<typeof FileEntrySchema>;

/** One level of a directory. Absent `parent` means this is the top of the filesystem. */
export const FileListingSchema = z.object({
	path: z.string(),
	parent: z.string().optional(),
	entries: z.array(FileEntrySchema),
	/**
	 * Entries skipped because they could not be read. Reported rather than hidden, so
	 * a partial listing is never presented as complete.
	 */
	skipped: z.int().nonnegative(),
});
export type FileListing = z.infer<typeof FileListingSchema>;

export const SearchFilesResultSchema = z.object({ paths: z.array(z.string()) });
export type SearchFilesResult = z.infer<typeof SearchFilesResultSchema>;

/**
 * What a file holds.
 *
 * Discriminated because not everything is text. An image cannot travel in a `content`
 * string, and a binary should not be decoded into mojibake to pretend it can.
 */
export const FileContentSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("text"),
		path: z.string(),
		content: z.string(),
		/** Set when the file was longer than this and only the head was sent. */
		truncatedAtLines: z.int().nonnegative().optional(),
		size: z.int().nonnegative(),
		modifiedAt: z.number(),
	}),
	z.object({
		kind: z.literal("image"),
		path: z.string(),
		mimeType: z.string(),
		base64: z.string(),
		size: z.int().nonnegative(),
		modifiedAt: z.number(),
	}),
	z.object({
		kind: z.literal("binary"),
		path: z.string(),
		size: z.int().nonnegative(),
		modifiedAt: z.number(),
	}),
]);
export type FileContent = z.infer<typeof FileContentSchema>;

/** Size and mtime, for noticing a file changed without reading it. */
export const FileStatSchema = z.object({
	path: z.string(),
	size: z.int().nonnegative(),
	modifiedAt: z.number(),
});
export type FileStat = z.infer<typeof FileStatSchema>;
