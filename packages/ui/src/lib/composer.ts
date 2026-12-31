/**
 * The composer's attachments, and the rules that decide what can be sent.
 *
 * The wire carries a user turn as text, up to four images, and up to four PDFs
 * (`PromptSchema` in `@mica/protocol`). An image rides as an image, while a
 * text file is folded into the message text as a named block. A PDF
 * is sent to the server for conversion before the agent receives the turn, and a data
 * file such as a CSV is sent to be saved on disk so only a preview enters the context.
 * That is the whole reason this file exists. The chip and the agent use different
 * shapes. This mapping stays here so tests can cover it without a browser.
 */

import type { ImagePart, PromptFile } from "@mica/protocol";
import { MAX_PROMPT_FILE_BYTES, MAX_PROMPT_IMAGE_BYTES, MAX_PROMPT_IMAGES } from "@mica/protocol";

/** What the chip is. One shape on screen, three payloads underneath. */
export type AttachmentKind = "image" | "file";

export type Attachment = {
	id: string;
	kind: AttachmentKind;
	name: string;
	/** A `data:` URL for the 20px thumbnail on an image chip. */
	thumb?: string;
	/** 0 to 1 while the bytes are still being read. Absent once it is done. */
	progress?: number;
	/** Why it cannot be sent. Present means the action is inert. */
	error?: string;
	/** The image, ready for the wire. */
	image?: ImagePart;
	/** The text, folded into the message on send. */
	text?: string;
	/** A PDF, ready for server-side conversion. */
	file?: PromptFile;
};

/** The image types omp accepts on a prompt. */
export const PROMPT_IMAGE_TYPES: Record<string, true> = {
	"image/png": true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif": true,
	"image/avif": true,
};

/** A text file this large is a mistake, not an attachment. */
export const MAX_TEXT_FILE_BYTES = 256 * 1024;

const TEXT_MIME_TYPES: Record<string, true> = {
	"application/json": true,
	"application/xml": true,
	"application/javascript": true,
	"application/typescript": true,
	"application/x-yaml": true,
	"application/yaml": true,
	"application/sql": true,
	"application/toml": true,
};

/** Extensions the browser leaves untyped but omp reads happily as text. */
const TEXT_EXTENSIONS: Record<string, true> = Object.fromEntries(
	(
		"c cc cfg conf cpp cs css csv diff env go gradle h hpp htm html ini java js json jsonc jsx kt less lock log " +
		"lua md mdx mjs patch php pl properties proto py rb rs sass scala scss sh sql svelte swift toml ts tsv tsx " +
		"txt vue xml yaml yml zsh"
	)
		.split(" ")
		.map((extension) => [extension, true]),
);

/**
 * Whether a dropped file can be read as text.
 *
 * The browser leaves `type` empty for most source files, so the extension decides
 * when the mime type says nothing.
 */
export function isTextFile(name: string, mimeType: string): boolean {
	const type = mimeType.toLowerCase();
	if (type.startsWith("text/")) return true;
	if (TEXT_MIME_TYPES[type]) return true;
	if (type !== "" && !type.startsWith("application/")) return false;
	const at = name.lastIndexOf(".");
	return at > 0 && TEXT_EXTENSIONS[name.slice(at + 1).toLowerCase()] === true;
}

/** Whether a dropped file is a PDF that the server can convert. */
export function isPdfFile(name: string, mimeType: string): boolean {
	const type = mimeType.toLowerCase();
	if (type === "application/pdf" || type === "application/x-pdf") return true;
	if (type !== "" && type !== "application/octet-stream") return false;
	const at = name.lastIndexOf(".");
	return at > 0 && name.slice(at + 1).toLowerCase() === "pdf";
}

const DATA_EXTENSIONS: Record<string, true> = {
	csv: true,
	tsv: true,
	json: true,
	jsonl: true,
	ndjson: true,
	log: true,
	xml: true,
};

/** Whether a dropped file is bulk data the agent should read from disk, not from its context. */
export function isDataFile(name: string): boolean {
	const at = name.lastIndexOf(".");
	return at > 0 && DATA_EXTENSIONS[name.slice(at + 1).toLowerCase()] === true;
}

/** Image slots left on this turn. omp takes four per message. */
export function imageSlotsLeft(attachments: readonly Attachment[]): number {
	const held = attachments.filter(
		(entry) => entry.kind === "image" && entry.error === undefined,
	).length;
	return Math.max(0, MAX_PROMPT_IMAGES - held);
}

/**
 * Why this file cannot be attached, or nothing when it can.
 *
 * Reasons are short because they are printed on the chip beside the name.
 */
export function rejectReason(
	file: { name: string; type: string; size: number },
	slotsLeft: number,
): string | undefined {
	const type = file.type.toLowerCase();
	if (PROMPT_IMAGE_TYPES[type]) {
		if (slotsLeft <= 0) return "too many";
		if (file.size > MAX_PROMPT_IMAGE_BYTES) return "too large";
		return undefined;
	}
	if (type.startsWith("image/")) return "unsupported image";
	if (isPdfFile(file.name, file.type) || isDataFile(file.name)) {
		if (file.size > MAX_PROMPT_FILE_BYTES) return "too large";
		return undefined;
	}
	if (!isTextFile(file.name, file.type)) return "not text";
	if (file.size > MAX_TEXT_FILE_BYTES) return "too large";
	return undefined;
}

/** A fence long enough to hold content that carries fences of its own. */
export function fenceFor(content: string): string {
	const longest = [...content.matchAll(/`{3,}/gu)].reduce(
		(held, match) => Math.max(held, match[0].length),
		2,
	);
	return "`".repeat(longest + 1);
}

/**
 * The message as the agent will receive it.
 *
 * Text attachments are appended in arrival order, each under its own name, because
 * the agent reads them as a set and nothing else tells it what they were called.
 */
export function composePrompt(
	text: string,
	attachments: readonly Attachment[],
): { text: string; images: ImagePart[]; files: PromptFile[] } {
	const sendable = attachments.filter(
		(entry) => entry.error === undefined && entry.progress === undefined,
	);
	const blocks = sendable.flatMap((entry) => {
		if (entry.text === undefined) return [];
		const fence = fenceFor(entry.text);
		return [`${entry.name}:\n${fence}\n${entry.text}\n${fence}`];
	});
	const images = sendable.flatMap((entry) => (entry.image ? [entry.image] : []));
	const files = sendable.flatMap((entry) => (entry.file ? [entry.file] : []));
	return { text: [text.trim(), ...blocks].filter(Boolean).join("\n\n"), images, files };
}

/** What a message that was taken back carried, as chips again. */
export function attachmentsOf(message: {
	images: readonly ImagePart[];
	files: readonly PromptFile[];
}): Attachment[] {
	return [
		...message.images.map((image, index) => ({
			id: crypto.randomUUID(),
			kind: "image" as const,
			name: `Image ${index + 1}`,
			thumb: `data:${image.mimeType};base64,${image.data}`,
			image,
		})),
		...message.files.map((file) => ({
			id: crypto.randomUUID(),
			kind: "file" as const,
			name: file.name,
			file,
		})),
	];
}

/** Serialize a selected skill only at send time; the composer keeps its token separate. */
export function formatSkillPrompt(name: string, args: string): string {
	return `/${name}${args.length > 0 ? ` ${args}` : ""}`;
}

/** Whether there is anything to send at all. */
export function hasContent(text: string, attachments: readonly Attachment[]): boolean {
	if (text.trim().length > 0) return true;
	return attachments.some((entry) => entry.error === undefined && entry.progress === undefined);
}

/**
 * Whether the action must stay inert.
 *
 * A half-read or rejected attachment holds the send, because half a message is
 * worse than a delayed one.
 */
export function sendBlocked(attachments: readonly Attachment[]): boolean {
	return attachments.some((entry) => entry.error !== undefined || entry.progress !== undefined);
}

const NAME_FILLER = new Set(
	"i want we our in the a an to please can you make add let us me my it is of for and so that this be should".split(
		" ",
	),
);

/** A branch name taken from free text, so the new-worktree row can offer one. */
export function suggestedWorktreeName(text: string): string {
	const words = text
		.toLowerCase()
		.split(/[^a-z0-9]+/u)
		.filter((word) => word.length > 0 && !NAME_FILLER.has(word))
		.slice(0, 3);
	return `feature/${words.join("-") || "session"}`;
}

/**
 * A branch name from what was typed into the branch filter. A typed prefix such as
 * `fix/` is kept; otherwise the name gets the same `feature/` prefix as a suggestion.
 */
export function worktreeNameFromFilter(query: string): string {
	const name = query
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9/._-]+/gu, "-")
		.replace(/^[-/.]+|[-/.]+$/gu, "");
	if (!name) return "";
	return name.includes("/") ? name : `feature/${name}`;
}

/**
 * A folder row can be matched by its absolute path or its displayed name.
 */
export type FolderQueryTarget = {
	path: string;
	label?: string;
};

/**
 * Whether two folder paths differ only by trailing separators or spaces.
 */
export function folderPathsEqual(left: string, right: string): boolean {
	const normalize = (path: string): string => {
		const trimmed = path.trim();
		return trimmed.replace(/[\\/]+$/, "") || trimmed;
	};
	return normalize(left) === normalize(right);
}

export type FolderPathQuery = {
	directory: string;
	query: string;
};

/**
 * Split a typed path into the directory to list and the child prefix to filter.
 */
export function splitFolderPath(path: string, currentDirectory: string): FolderPathQuery {
	const draft = path.trim();
	const current = currentDirectory.trim();
	if (draft === "" || folderPathsEqual(draft, current)) {
		return { directory: current, query: "" };
	}
	const at = Math.max(draft.lastIndexOf("/"), draft.lastIndexOf("\\"));
	if (at < 0) return { directory: current, query: draft };
	const prefix = draft.slice(0, at + 1);
	const directory = /^[A-Za-z]:[\\/]$/.test(prefix)
		? prefix
		: prefix.replace(/[\\/]+$/, "") || prefix;
	return { directory, query: draft.slice(at + 1) };
}

function folderQueryValues(target: FolderQueryTarget): string[] {
	return [target.path, target.label ?? ""];
}

/**
 * Whether a folder row starts with the typed folder prefix.
 */
export function folderQueryMatches(query: string, target: FolderQueryTarget): boolean {
	const needle = query.trim().toLowerCase();
	if (needle === "") return true;
	return folderQueryValues(target).some((value) => value.toLowerCase().startsWith(needle));
}

type FolderCompletionTarget = string | FolderQueryTarget;

function completionValues(
	targets: readonly FolderCompletionTarget[],
	useLabels: boolean,
): string[] {
	return targets.flatMap((target) => {
		if (typeof target === "string") return useLabels ? [] : [target];
		return useLabels ? (target.label ? [target.label] : []) : [target.path];
	});
}

function sharedCompletion(query: string, paths: readonly string[]): string {
	const matches = paths.filter((path) => path.toLowerCase().startsWith(query.toLowerCase()));
	const first = matches[0];
	if (first === undefined) return "";
	let end = first.length;
	for (const path of matches.slice(1)) {
		let at = query.length;
		while (at < end && at < path.length) {
			const current = path[at];
			const initial = first[at];
			if (
				current === undefined ||
				initial === undefined ||
				current.toLowerCase() !== initial.toLowerCase()
			)
				break;
			at += 1;
		}
		end = at;
	}
	return first.slice(query.length, end);
}

/**
 * What `⇥` would add to the typed path or folder name.
 *
 * Absolute paths and displayed folder names use the same case-insensitive prefix
 * rule as filtering. The completion stops where matching rows diverge.
 */
export function folderCompletion(
	query: string,
	targets: readonly FolderCompletionTarget[],
): string {
	if (query === "") return "";
	return (
		sharedCompletion(query, completionValues(targets, false)) ||
		sharedCompletion(query, completionValues(targets, true))
	);
}

/** How long the turn has been running: `42s`, then `1m 42s`. */
export function elapsedLabel(milliseconds: number): string {
	const seconds = Math.max(0, Math.floor(milliseconds / 1000));
	if (seconds < 60) return `${seconds}s`;
	return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
