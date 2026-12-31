import { describe, expect, test } from "bun:test";
import { artifactPath, editorUrl, pathWithoutReadSelector } from "./file-links.ts";

const ROOT = "/s/proj/2026_abc/local";

describe("turning a local:// reference into a path", () => {
	test("a plain artifact resolves under the artifacts root", () => {
		expect(artifactPath("local://plan.md", ROOT)).toBe(`${ROOT}/plan.md`);
	});

	test("a nested artifact resolves too", () => {
		expect(artifactPath("local://notes/draft.md", ROOT)).toBe(`${ROOT}/notes/draft.md`);
	});

	test("anything that is not a local reference is not one", () => {
		for (const attempt of ["history://Worker", "agent://Worker", "/w/repo/a.ts", "plan.md", ""]) {
			expect(artifactPath(attempt, ROOT)).toBeNull();
		}
	});

	/*
	 * The reference comes out of a model's message, so it is checked rather than
	 * trusted. The server refuses these too — this only avoids asking.
	 */
	test("a reference that tries to climb out is refused", () => {
		for (const attempt of ["local://../../../etc/passwd", "local://..", "local://a/../../b"]) {
			expect(artifactPath(attempt, ROOT)).toBeNull();
		}
	});

	test("the bare root is not a file", () => {
		expect(artifactPath("local://", ROOT)).toBeNull();
	});
});

describe("handing a path to an editor", () => {
	test("vscode gets its file url", () => {
		expect(editorUrl("vscode", "/w/repo/a.ts")).toBe("vscode://file/w/repo/a.ts");
	});

	test("the other editors use the same shape", () => {
		expect(editorUrl("cursor", "/w/a.ts")).toBe("cursor://file/w/a.ts");
		expect(editorUrl("zed", "/w/a.ts")).toBe("zed://file/w/a.ts");
		expect(editorUrl("windsurf", "/w/a.ts")).toBe("windsurf://file/w/a.ts");
	});

	test("a relative path has no url, because a scheme needs an absolute one", () => {
		expect(editorUrl("vscode", "relative/a.ts")).toBeNull();
	});
});

describe("dropping a read selector from a path", () => {
	test("a line range goes", () => {
		expect(pathWithoutReadSelector("/w/repo/.github/workflows/test.yml:1-180")).toBe(
			"/w/repo/.github/workflows/test.yml",
		);
	});

	test("the other range shapes go too", () => {
		expect(pathWithoutReadSelector("/w/a.ts:50")).toBe("/w/a.ts");
		expect(pathWithoutReadSelector("/w/a.ts:50-")).toBe("/w/a.ts");
		expect(pathWithoutReadSelector("/w/a.ts:50+150")).toBe("/w/a.ts");
		expect(pathWithoutReadSelector("/w/a.ts:5-16,960-973")).toBe("/w/a.ts");
	});

	test("a mode goes, alone or beside a range", () => {
		expect(pathWithoutReadSelector("/w/a.ts:raw")).toBe("/w/a.ts");
		expect(pathWithoutReadSelector("/w/a.ts:conflicts")).toBe("/w/a.ts");
		expect(pathWithoutReadSelector("/w/a.svg:img")).toBe("/w/a.svg");
		expect(pathWithoutReadSelector("/w/a.ts:2-4:raw")).toBe("/w/a.ts");
		expect(pathWithoutReadSelector("/w/a.ts:raw:2-4")).toBe("/w/a.ts");
	});

	test("a plain path is left alone", () => {
		expect(pathWithoutReadSelector("/w/repo/a.ts")).toBe("/w/repo/a.ts");
	});

	test("a name that is not a selector stays, so an odd file name still opens", () => {
		expect(pathWithoutReadSelector("/w/repo/notes:draft.md")).toBe("/w/repo/notes:draft.md");
		expect(pathWithoutReadSelector("/w/archive.zip:inside/a.ts")).toBe(
			"/w/archive.zip:inside/a.ts",
		);
		expect(pathWithoutReadSelector("/w/a.ts:")).toBe("/w/a.ts:");
	});

	test("a range with a plus and no count is not a selector", () => {
		expect(pathWithoutReadSelector("/w/a.ts:50+")).toBe("/w/a.ts:50+");
		expect(pathWithoutReadSelector("/w/a.ts:5-16,960+")).toBe("/w/a.ts:5-16,960+");
	});
});
