import { describe, expect, test } from "bun:test";
import {
	asEditDetails,
	hashlinePaths,
	looksHashline,
	parseDiff,
	parseHashlineDiff,
	parseUnifiedDiff,
} from "./diff.ts";

const SAMPLE = `diff --git a/src/app.ts b/src/app.ts
index 1234567..89abcde 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 console.log(a);
`;

describe("parseUnifiedDiff", () => {
	test("parses a single-file diff with counts", () => {
		const files = parseUnifiedDiff(SAMPLE);
		expect(files).toHaveLength(1);
		expect(files[0]?.path).toBe("src/app.ts");
		expect(files[0]?.added).toBe(2);
		expect(files[0]?.removed).toBe(1);
	});

	test("strips a/ and b/ prefixes from paths", () => {
		expect(parseUnifiedDiff(SAMPLE)[0]?.path).not.toContain("b/");
	});

	test("tracks old and new line numbers from the hunk header", () => {
		const lines = parseUnifiedDiff(SAMPLE)[0]?.lines ?? [];
		const added = lines.filter((line) => line.kind === "add");
		expect(added.map((line) => line.newLine)).toEqual([2, 3]);

		const removed = lines.filter((line) => line.kind === "remove");
		expect(removed.map((line) => line.oldLine)).toEqual([2]);
	});

	test("keeps context lines with both line numbers", () => {
		const lines = parseUnifiedDiff(SAMPLE)[0]?.lines ?? [];
		const context = lines.filter((line) => line.kind === "context");
		expect(context[0]).toMatchObject({ text: "const a = 1;", oldLine: 1, newLine: 1 });
	});

	test("drops index and mode metadata", () => {
		const lines = parseUnifiedDiff(SAMPLE)[0]?.lines ?? [];
		expect(lines.some((line) => line.text.startsWith("index "))).toBe(false);
	});

	test("handles multiple files", () => {
		const multi = `${SAMPLE}diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1 +1 @@
-old
+new
`;
		const files = parseUnifiedDiff(multi);
		expect(files.map((file) => file.path)).toEqual(["src/app.ts", "b.ts"]);
	});

	test("records a rename via oldPath", () => {
		const renamed = `diff --git a/old.ts b/new.ts
similarity index 90%
rename from old.ts
rename to new.ts
--- a/old.ts
+++ b/new.ts
@@ -1 +1 @@
-a
+b
`;
		const file = parseUnifiedDiff(renamed)[0];
		expect(file?.path).toBe("new.ts");
		expect(file?.oldPath).toBe("old.ts");
	});

	test("handles a new file with no old side", () => {
		const created = `diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+line one
+line two
`;
		const file = parseUnifiedDiff(created);
		expect(file[0]?.added).toBe(2);
		expect(file[0]?.removed).toBe(0);
		expect(file[0]?.oldPath).toBeUndefined();
	});

	test("a diff with no file header still keeps its content", () => {
		const headerless = `@@ -1 +1 @@
-a
+b
`;
		const files = parseUnifiedDiff(headerless);
		expect(files).toHaveLength(1);
		expect(files[0]?.added).toBe(1);
	});

	test("empty or non-string input yields no files rather than throwing", () => {
		expect(parseUnifiedDiff("")).toEqual([]);
		expect(parseUnifiedDiff(undefined as unknown as string)).toEqual([]);
	});

	test("does not mistake a removed line starting with -- for metadata", () => {
		const tricky = `--- a/x.md
+++ b/x.md
@@ -1 +1 @@
--- old heading underline
+plain
`;
		const file = parseUnifiedDiff(tricky)[0];
		expect(file?.removed).toBe(1);
		expect(file?.lines.find((line) => line.kind === "remove")?.text).toBe(
			"-- old heading underline",
		);
	});
});

describe("asEditDetails", () => {
	test("accepts a payload carrying a diff", () => {
		expect(asEditDetails({ diff: SAMPLE, path: "src/app.ts" })?.path).toBe("src/app.ts");
	});

	test("rejects payloads without a usable diff, so callers fall back", () => {
		expect(asEditDetails(null)).toBeNull();
		expect(asEditDetails(undefined)).toBeNull();
		expect(asEditDetails("nope")).toBeNull();
		expect(asEditDetails({})).toBeNull();
		expect(asEditDetails({ diff: "" })).toBeNull();
		expect(asEditDetails({ diff: "   " })).toBeNull();
	});
});

describe("hashlinePaths", () => {
	test("extracts the path from a hashline patch header", () => {
		const input = "[greet.ts]\nPUT 1#a0.=3#b1:\n+export function greet() {}\n";
		expect(hashlinePaths(input)).toEqual(["greet.ts"]);
	});

	test("extracts multiple distinct paths in order", () => {
		const input = "[a/one.ts#AAAA]\nPUT 1:\n+x\n[b/two.ts#BBBB]\nPUT 1:\n+y\n";
		expect(hashlinePaths(input)).toEqual(["a/one.ts", "b/two.ts"]);
	});

	test("does not repeat a path that appears twice", () => {
		const input = "[one.ts#AAAA]\nPUT 1:\n+x\n[one.ts#BBBB]\nPUT 2:\n+y\n";
		expect(hashlinePaths(input)).toEqual(["one.ts"]);
	});

	test("ignores bracketed text that is not a header", () => {
		expect(hashlinePaths("+const a = arr[0];\n")).toEqual([]);
		expect(hashlinePaths("+[not-a-header]\n")).toEqual([]);
	});

	test("empty or non-string input yields nothing", () => {
		expect(hashlinePaths("")).toEqual([]);
		expect(hashlinePaths(undefined as unknown as string)).toEqual([]);
	});
});

/*
 * Captured from real omp `edit` results, not written by hand.
 *
 * Hand-written fixtures are how the unified-diff assumption survived: every diff in
 * this file was invented in the shape the parser already expected, so the parser
 * agreeing with them proved nothing about omp. These two are copied verbatim out of
 * session transcripts.
 */

/** A pure insertion of three lines at 421, with an elision higher up. */
const INSERT = ` 413|resource "google_project_iam_custom_role" "connector_queue_manager" {
 414|  project     = var.project_id

 418|  permissions = [
 419|    "cloudtasks.queues.create",
 420|    "cloudtasks.queues.get",
+421|  ]
+422|}
+423|
 421|# Backend has its own runtime identity for the destructive Masterdata cleanup`;

/** One line replaced by three. */
const REPLACE = ` 1112|      custom_response_headers = null
 1113|      iap_config = {
-1114|        enable = true
+1114|        enable               = true
+1115|        oauth2_client_id     = " "
+1116|        oauth2_client_secret = " "
 1115|      }
 1116|      log_config = {`;

describe("looksHashline", () => {
	test("recognises a real omp edit diff", () => {
		expect(looksHashline(INSERT)).toBe(true);
		expect(looksHashline(REPLACE)).toBe(true);
	});

	test("rejects a unified diff, so it keeps its own parser", () => {
		expect(looksHashline(SAMPLE)).toBe(false);
		expect(looksHashline("@@ -1 +1 @@\n-a\n+b\n")).toBe(false);
	});

	test("rejects a diff that only mostly fits", () => {
		// A unified diff whose content happens to look numbered. Claiming this would
		// read real code as line numbers and drop it.
		expect(looksHashline("@@ -1,2 +1,2 @@\n-12|old row\n+12|new row\n")).toBe(false);
	});

	test("rejects empty and non-string input", () => {
		expect(looksHashline("")).toBe(false);
		expect(looksHashline("\n\n")).toBe(false);
		expect(looksHashline(undefined as unknown as string)).toBe(false);
	});
});

describe("parseHashlineDiff", () => {
	test("keeps the line number out of the code", () => {
		const lines = parseHashlineDiff(INSERT, "main.tf")[0]?.lines ?? [];
		expect(lines[0]?.text).toBe(
			'resource "google_project_iam_custom_role" "connector_queue_manager" {',
		);
		expect(lines.some((line) => line.text.includes("|"))).toBe(false);
	});

	test("counts additions and removals", () => {
		expect(parseHashlineDiff(INSERT, "main.tf")[0]).toMatchObject({ added: 3, removed: 0 });
		expect(parseHashlineDiff(REPLACE, "main.tf")[0]).toMatchObject({ added: 3, removed: 1 });
	});

	test("numbers added lines in the new file and removed lines in the old", () => {
		const lines = parseHashlineDiff(REPLACE, "main.tf")[0]?.lines ?? [];
		expect(lines.filter((line) => line.kind === "add").map((line) => line.newLine)).toEqual([
			1114, 1115, 1116,
		]);
		expect(lines.filter((line) => line.kind === "remove").map((line) => line.oldLine)).toEqual([
			1114,
		]);
	});

	test("derives the new-file number of a context line from the shift so far", () => {
		// Three lines inserted at 421, so old 421 is new 424 afterwards.
		const after = (parseHashlineDiff(INSERT, "main.tf")[0]?.lines ?? []).filter(
			(line) => line.kind === "context" && line.oldLine === 421,
		);
		expect(after[0]).toMatchObject({ oldLine: 421, newLine: 424 });

		// One line replaced by three, so old 1115 is new 1117.
		const replaced = (parseHashlineDiff(REPLACE, "main.tf")[0]?.lines ?? []).filter(
			(line) => line.kind === "context" && line.oldLine === 1115,
		);
		expect(replaced[0]).toMatchObject({ oldLine: 1115, newLine: 1117 });
	});

	test("context before any change keeps both numbers equal", () => {
		const lines = parseHashlineDiff(INSERT, "main.tf")[0]?.lines ?? [];
		expect(lines[0]).toMatchObject({ oldLine: 413, newLine: 413 });
	});

	test("reads a blank line as an elision, not a blank line of code", () => {
		const lines = parseHashlineDiff(INSERT, "main.tf")[0]?.lines ?? [];
		const gaps = lines.filter((line) => line.kind === "gap");
		expect(gaps).toHaveLength(1);
		// The gap sits between line 414 and line 418 — the lines omp left out.
		const gap = gaps[0];
		if (!gap) throw new Error("expected one gap line");
		expect(lines[lines.indexOf(gap) - 1]).toMatchObject({ oldLine: 414 });
		expect(lines[lines.indexOf(gap) + 1]).toMatchObject({ oldLine: 418 });
	});

	test("an added empty line is an addition, not an elision", () => {
		// `+423|` — marker and number present, text empty.
		const added = (parseHashlineDiff(INSERT, "main.tf")[0]?.lines ?? []).filter(
			(line) => line.kind === "add",
		);
		expect(added[2]).toMatchObject({ kind: "add", text: "", newLine: 423 });
	});

	test("keeps pipes that belong to the code", () => {
		const file = parseHashlineDiff("+7|type Kind = 'a' | 'b';", "x.ts")[0];
		expect(file?.lines[0]?.text).toBe("type Kind = 'a' | 'b';");
	});

	test("never opens or closes with a gap, and never repeats one", () => {
		const lines = parseHashlineDiff("\n\n 1|a\n\n\n 9|b\n\n\n", "x.ts")[0]?.lines ?? [];
		expect(lines.map((line) => line.kind)).toEqual(["context", "gap", "context"]);
	});

	test("takes its path from the caller, since the diff carries none", () => {
		expect(parseHashlineDiff(INSERT, "gestalt/main.tf")[0]?.path).toBe("gestalt/main.tf");
		expect(parseHashlineDiff(INSERT)[0]?.path).toBe("(unknown)");
	});

	test("nothing but blank lines yields no file", () => {
		expect(parseHashlineDiff("\n\n\n", "x.ts")).toEqual([]);
		expect(parseHashlineDiff("", "x.ts")).toEqual([]);
	});
});

describe("parseDiff", () => {
	test("routes a real omp edit to the hashline parser", () => {
		const file = parseDiff(REPLACE, "main.tf")[0];
		expect(file?.lines[0]?.text).toBe("      custom_response_headers = null");
		expect(file?.lines[0]?.oldLine).toBe(1112);
	});

	test("routes a unified diff to the unified parser", () => {
		const file = parseDiff(SAMPLE)[0];
		expect(file?.path).toBe("src/app.ts");
		expect(file?.added).toBe(2);
	});
});

describe("parseUnifiedDiff fallback path", () => {
	test("names a headerless diff from the fallback instead of (unknown)", () => {
		// omp's edit tool emits bare hunks with no `diff --git` or `+++` line.
		const bare = "@@ -1,2 +1,2 @@\n-old\n+new\n context\n";
		expect(parseUnifiedDiff(bare, "greet.ts")[0]?.path).toBe("greet.ts");
	});

	test("falls back to (unknown) only when no path is known", () => {
		expect(parseUnifiedDiff("@@ -1 +1 @@\n-a\n+b\n")[0]?.path).toBe("(unknown)");
	});

	test("a real header still wins over the fallback", () => {
		expect(parseUnifiedDiff(SAMPLE, "ignored.ts")[0]?.path).toBe("src/app.ts");
	});
});

test("prepared multi-file previews preserve quoted paths and separate file bodies", () => {
	const diff = `diff --git "a/a file.ts" "b/a file.ts"\n--- "a/a file.ts"\n+++ "b/a file.ts"\n@@ -1,1 +1,1 @@\n-old\n+new\ndiff --git "a/b.ts" "b/b.ts"\n--- "a/b.ts"\n+++ "b/b.ts"\n@@ -1,1 +1,1 @@\n-before\n+after`;
	const files = parseDiff(diff);
	expect(files.map((file) => file.path)).toEqual(["a file.ts", "b.ts"]);
	expect(files.map((file) => [file.added, file.removed])).toEqual([
		[1, 1],
		[1, 1],
	]);
	expect(files[0]?.oldPath).toBeUndefined();
});
