import { describe, expect, test } from "bun:test";
import { MAX_PROMPT_FILE_BYTES, MAX_PROMPT_IMAGE_BYTES, MAX_PROMPT_IMAGES } from "@mica/protocol";
import {
	type Attachment,
	composePrompt,
	elapsedLabel,
	folderCompletion,
	folderPathsEqual,
	folderQueryMatches,
	formatSkillPrompt,
	hasContent,
	imageSlotsLeft,
	isDataFile,
	isPdfFile,
	isTextFile,
	MAX_TEXT_FILE_BYTES,
	rejectReason,
	sendBlocked,
	splitFolderPath,
	suggestedWorktreeName,
	worktreeNameFromFilter,
} from "./composer.ts";

const attachment = (
	kind: Attachment["kind"],
	name: string,
	extra: Partial<Attachment> = {},
): Attachment => ({
	id: `${kind}-${name}`,
	kind,
	name,
	...extra,
});

const pdf = { name: "report.pdf", mimeType: "application/pdf" as const, data: "JVBERi0xLjQK" };

describe("formatSkillPrompt", () => {
	test("serializes a selected skill without exposing the composer token", () => {
		expect(formatSkillPrompt("skill:team-skills-pr", "Create a PR")).toBe(
			"/skill:team-skills-pr Create a PR",
		);
	});

	test("allows a skill to run without arguments", () => {
		expect(formatSkillPrompt("skill:team-skills-pr", "")).toBe("/skill:team-skills-pr");
	});
});

describe("composePrompt", () => {
	test("appends named text attachments in arrival order", () => {
		const result = composePrompt("Review these files", [
			attachment("file", "first.ts", { text: "const first = 1;" }),
			attachment("file", "second.ts", { text: "const second = 2;" }),
		]);

		expect(result).toEqual({
			text: "Review these files\n\nfirst.ts:\n```\nconst first = 1;\n```\n\nsecond.ts:\n```\nconst second = 2;\n```",
			images: [],
			files: [],
		});
	});

	test("uses a fence longer than any fence inside an attachment", () => {
		const content = "before\n````\nafter";
		const expectedFence = "`".repeat(5);
		const result = composePrompt("", [attachment("file", "notes.md", { text: content })]);

		expect(result.text).toBe(`notes.md:\n${expectedFence}\n${content}\n${expectedFence}`);
	});

	test("returns images separately from the prompt text", () => {
		const image = { type: "image" as const, mimeType: "image/png", data: "AA==" };

		expect(composePrompt("Describe this", [attachment("image", "screen.png", { image })])).toEqual({
			text: "Describe this",
			images: [image],
			files: [],
		});
	});

	test("returns PDFs separately for server-side conversion", () => {
		expect(composePrompt("Summarize this", [attachment("file", pdf.name, { file: pdf })])).toEqual({
			text: "Summarize this",
			images: [],
			files: [pdf],
		});
	});

	test("omits attachments that are still reading or rejected", () => {
		/*
		 * A partial chip must not leak into a send. The agent must see a complete turn.
		 */
		const result = composePrompt("Keep this", [
			attachment("file", "ready.txt", { text: "ready" }),
			attachment("file", "reading.txt", { text: "partial", progress: 0.5 }),
			attachment("file", "rejected.txt", { text: "invalid", error: "not text" }),
		]);

		expect(result).toEqual({
			text: "Keep this\n\nready.txt:\n```\nready\n```",
			images: [],
			files: [],
		});
	});

	test("keeps text-only and attachment-only messages free of stray blank lines", () => {
		expect(composePrompt("  just text  ", [])).toEqual({
			text: "just text",
			images: [],
			files: [],
		});
		expect(composePrompt("  ", [attachment("file", "only.txt", { text: "only content" })])).toEqual(
			{
				text: "only.txt:\n```\nonly content\n```",
				images: [],
				files: [],
			},
		);
	});
});

describe("sendBlocked and hasContent", () => {
	test("blocks while a chip is reading or rejected, but not when all chips settle", () => {
		expect(sendBlocked([attachment("file", "reading.txt", { progress: 0.2 })])).toBe(true);
		expect(sendBlocked([attachment("file", "rejected.txt", { error: "not text" })])).toBe(true);
		expect(sendBlocked([attachment("file", "ready.txt", { text: "done" })])).toBe(false);
	});

	test("counts text and settled attachments as content, but not rejected chips", () => {
		expect(hasContent("  request  ", [])).toBe(true);
		expect(hasContent(" \n", [attachment("file", "ready.txt")])).toBe(true);
		expect(hasContent(" \n", [attachment("file", "rejected.txt", { error: "not text" })])).toBe(
			false,
		);
	});
});

describe("rejectReason", () => {
	test("rejects an image larger than the prompt limit", () => {
		expect(
			rejectReason(
				{ name: "large.png", type: "image/png", size: MAX_PROMPT_IMAGE_BYTES + 1 },
				MAX_PROMPT_IMAGES,
			),
		).toBe("too large");
	});

	test("rejects a fifth image because all prompt slots are held", () => {
		expect(rejectReason({ name: "fifth.png", type: "image/png", size: 1 }, 0)).toBe("too many");
	});

	test("rejects a file that is neither an image nor text", () => {
		expect(
			rejectReason({ name: "archive.bin", type: "application/octet-stream", size: 1 }, 1),
		).toBe("not text");
	});

	test("accepts a PDF within the prompt limit", () => {
		expect(
			rejectReason({ name: pdf.name, type: pdf.mimeType, size: MAX_PROMPT_FILE_BYTES }, 1),
		).toBe(undefined);
	});

	test("rejects a PDF larger than the prompt limit", () => {
		expect(
			rejectReason({ name: pdf.name, type: pdf.mimeType, size: MAX_PROMPT_FILE_BYTES + 1 }, 1),
		).toBe("too large");
	});

	test("rejects a text file larger than the prompt limit", () => {
		expect(
			rejectReason({ name: "notes.txt", type: "text/plain", size: MAX_TEXT_FILE_BYTES + 1 }, 1),
		).toBe("too large");
	});

	test("allows a data file up to the prompt file limit", () => {
		expect(
			rejectReason({ name: "rows.csv", type: "text/csv", size: MAX_PROMPT_FILE_BYTES }, 1),
		).toBeUndefined();
		expect(
			rejectReason({ name: "rows.csv", type: "text/csv", size: MAX_PROMPT_FILE_BYTES + 1 }, 1),
		).toBe("too large");
	});

	test("accepts a supported file within its size limit", () => {
		expect(
			rejectReason({ name: "notes.txt", type: "text/plain", size: MAX_TEXT_FILE_BYTES }, 1),
		).toBeUndefined();
	});
});

describe("file type detection", () => {
	test("accepts text mime types", () => {
		expect(isTextFile("unknown", "text/plain")).toBe(true);
	});

	test("uses a known extension when the mime type is empty", () => {
		expect(isTextFile("migration.sql", "")).toBe(true);
		expect(isTextFile("photo.heic", "")).toBe(false);
	});

	test("accepts application/json", () => {
		expect(isTextFile("payload", "application/json")).toBe(true);
	});

	test("accepts PDF mime types and extension fallback", () => {
		expect(isPdfFile("report", "application/pdf")).toBe(true);
		expect(isPdfFile("report.pdf", "")).toBe(true);
		expect(isPdfFile("report.pdf", "application/octet-stream")).toBe(true);
		expect(isPdfFile("report.txt", "application/pdf")).toBe(true);
	});

	test("treats bulk data extensions as data files", () => {
		expect(isDataFile("rows.CSV")).toBe(true);
		expect(isDataFile("events.jsonl")).toBe(true);
		expect(isDataFile("notes.md")).toBe(false);
	});
});

test("imageSlotsLeft does not let a rejected image hold a slot", () => {
	const rejected = attachment("image", "bad.png", { error: "too large" });
	const accepted = attachment("image", "good.png", {
		image: { type: "image", mimeType: "image/png", data: "AA==" },
	});

	expect(imageSlotsLeft([rejected])).toBe(MAX_PROMPT_IMAGES);
	expect(imageSlotsLeft([rejected, accepted])).toBe(MAX_PROMPT_IMAGES - 1);
});

describe("folderCompletion", () => {
	test("stops at the shared prefix when matches diverge", () => {
		expect(folderCompletion("src/", ["src/components", "src/commands"])).toBe("com");
	});

	test("completes the whole remaining path for one match", () => {
		expect(folderCompletion("src/co", ["src/components"])).toBe("mponents");
	});

	test("matches absolute paths without case sensitivity", () => {
		expect(folderCompletion("/WORK/SR", ["/work/src"])).toBe("c");
	});

	test("completes a displayed folder name", () => {
		expect(folderCompletion("sr", [{ path: "/work/src", label: "src" }])).toBe("c");
	});

	test("returns nothing when no path matches", () => {
		expect(folderCompletion("src/", ["lib/index.ts"])).toBe("");
	});

	test("does not complete an empty query", () => {
		expect(folderCompletion("", ["src/index.ts"])).toBe("");
	});
});

describe("folderPathsEqual", () => {
	test("ignores trailing separators and spaces", () => {
		expect(folderPathsEqual(" /work/project/", "/work/project")).toBe(true);
		expect(folderPathsEqual("C:\\work\\project\\", "C:\\work\\project")).toBe(true);
	});

	test("keeps different folders distinct", () => {
		expect(folderPathsEqual("/work/project", "/work/projects")).toBe(false);
	});
});

describe("splitFolderPath", () => {
	test("does not filter the loaded folder", () => {
		expect(splitFolderPath("/work/project/", "/work/project")).toEqual({
			directory: "/work/project",
			query: "",
		});
	});

	test("lists the parent while filtering its child prefix", () => {
		expect(splitFolderPath("/work/project/sr", "/work/project")).toEqual({
			directory: "/work/project",
			query: "sr",
		});
	});

	test("uses the current folder for a relative child prefix", () => {
		expect(splitFolderPath("sr", "/work/project")).toEqual({
			directory: "/work/project",
			query: "sr",
		});
	});

	test("keeps a drive root when splitting a Windows path", () => {
		expect(splitFolderPath("C:\\sr", "C:\\")).toEqual({
			directory: "C:\\",
			query: "sr",
		});
	});
});

describe("folderQueryMatches", () => {
	test("matches a folder name by prefix", () => {
		expect(folderQueryMatches("SR", { path: "/work/src", label: "src" })).toBe(true);
	});

	test("does not match a path substring", () => {
		expect(folderQueryMatches("rc", { path: "/work/src", label: "src" })).toBe(false);
	});
});

describe("elapsedLabel", () => {
	test("shows seconds below one minute", () => {
		expect(elapsedLabel(42_000)).toBe("42s");
	});

	test("pads seconds after the minute", () => {
		expect(elapsedLabel(62_000)).toBe("1m 02s");
	});

	test("does not show a negative elapsed figure", () => {
		expect(elapsedLabel(-1)).toBe("0s");
	});
});

describe("suggestedWorktreeName", () => {
	test("drops filler words and keeps three", () => {
		expect(suggestedWorktreeName("I want in our project picker a Recent projects section")).toBe(
			"feature/project-picker-recent",
		);
	});
	test("falls back when nothing meaningful is left", () => {
		expect(suggestedWorktreeName("  please, can you?  ")).toBe("feature/session");
	});
});

describe("worktreeNameFromFilter", () => {
	test("prefixes a bare filter and keeps a typed prefix", () => {
		expect(worktreeNameFromFilter("Recent Picker")).toBe("feature/recent-picker");
		expect(worktreeNameFromFilter("fix/login ")).toBe("fix/login");
		expect(worktreeNameFromFilter("  ")).toBe("");
	});
});
