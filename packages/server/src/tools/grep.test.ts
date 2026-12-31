import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeGrepTool, grepToolFor, runGrep } from "./grep.ts";

let root: string;

const textOf = (result: string | { output: string; isError?: boolean }): string =>
	typeof result === "string" ? result : result.output;
const failed = (result: string | { output: string; isError?: boolean }): boolean =>
	typeof result !== "string" && result.isError === true;

beforeAll(async () => {
	root = join(tmpdir(), `mica-grep-${Date.now()}`);
	await mkdir(join(root, "src"), { recursive: true });
	await mkdir(join(root, "node_modules", "left-pad"), { recursive: true });
	await mkdir(join(root, "build"), { recursive: true });
	await mkdir(join(root, "src", "deep"), { recursive: true });

	await writeFile(join(root, ".gitignore"), "node_modules\nbuild/\n*.log\n");
	await writeFile(
		join(root, "src", "app.ts"),
		"const needle = 1;  \nconst other = 2;\nNEEDLE upper\n",
	);
	await writeFile(join(root, "src", "deep", "nested.ts"), "// needle lives here too\n");
	await writeFile(
		join(root, "node_modules", "left-pad", "index.js"),
		"var needle = 'dependency';\n",
	);
	await writeFile(join(root, "build", "out.js"), "needle in build output\n");
	await writeFile(join(root, "debug.log"), "needle in a log\n");
	await writeFile(join(root, "src", "binary.bin"), Buffer.from([0x6e, 0x00, 0x65, 0x65]));
	await writeFile(join(root, "src", "long.ts"), `const x = "${"n".repeat(900)}needle";\n`);
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

function paths(outcome: Awaited<ReturnType<typeof runGrep>>): string[] {
	if ("error" in outcome) throw new Error(outcome.error);
	return outcome.files.map((file) => file.path.slice(root.length + 1)).sort();
}

describe("runGrep", () => {
	/* This is the whole reason the tool exists: base Pi's search drowns in dependencies. */
	test("skips what git skips", async () => {
		const found = paths(await runGrep(root, { pattern: "needle" }));
		expect(found).toEqual(["src/app.ts", "src/deep/nested.ts", "src/long.ts"]);
	});

	test("searches ignored files when asked to", async () => {
		const found = paths(await runGrep(root, { pattern: "needle", respectGitignore: false }));
		expect(found).toContain("node_modules/left-pad/index.js");
		expect(found).toContain("build/out.js");
		expect(found).toContain("debug.log");
	});

	test("ignores case unless told otherwise", async () => {
		const loose = await runGrep(root, { pattern: "NEEDLE", path: join(root, "src", "app.ts") });
		const strict = await runGrep(root, {
			pattern: "NEEDLE",
			path: join(root, "src", "app.ts"),
			caseSensitive: true,
		});
		if ("error" in loose || "error" in strict) throw new Error("unexpected error");
		expect(loose.files[0]?.matches).toHaveLength(2);
		expect(strict.files[0]?.matches.map((match) => match.line)).toEqual([3]);
	});

	test("reports the line each match is on", async () => {
		const outcome = await runGrep(root, { pattern: "other", path: "src/app.ts" });
		if ("error" in outcome) throw new Error(outcome.error);
		expect(outcome.files[0]?.matches).toEqual([{ line: 2, text: "const other = 2;" }]);
	});

	test("searches several roots at once, without repeating a file", async () => {
		const outcome = await runGrep(root, { pattern: "needle", path: "src; src/app.ts" });
		if ("error" in outcome) throw new Error(outcome.error);
		const appHits = outcome.files.filter((file) => file.path.endsWith("app.ts"));
		expect(appHits).toHaveLength(1);
	});

	test("leaves binary files alone", async () => {
		const found = paths(await runGrep(root, { pattern: "e", path: "src" }));
		expect(found).not.toContain("src/binary.bin");
	});

	test("trims a line too long to be worth reading", async () => {
		const outcome = await runGrep(root, { pattern: "needle", path: "src/long.ts" });
		if ("error" in outcome) throw new Error(outcome.error);
		const text = outcome.files[0]?.matches[0]?.text ?? "";
		expect(text.length).toBeLessThan(500);
		expect(text.endsWith("…")).toBe(true);
	});

	test("explains a pattern it cannot compile", async () => {
		const outcome = await runGrep(root, { pattern: "count(" });
		expect("error" in outcome && outcome.error).toContain("not a valid regular expression");
	});
	test.each([
		["(?i)word", "Drop leading (?i)"],
		["\\x{4e00}", "Use \\u{HHHH}"],
		["\\p{Han}", "\\p{Script=Han}"],
		["\\- link$", "Drop the backslash"],
	])("suggests the Unicode regex equivalent for %s", async (pattern, hint) => {
		const result = await runGrep(root, { pattern });
		expect(result).toHaveProperty("error", expect.stringContaining(hint));
	});
});

describe("executeGrepTool", () => {
	test("names the file once and every match under it", async () => {
		const result = await executeGrepTool(root, { pattern: "needle" });
		expect(failed(result)).toBe(false);
		expect(textOf(result)).toContain("src/app.ts");
		expect(textOf(result)).toContain("1: const needle = 1;  \n");
		expect(textOf(result)).toContain("3 files");
	});

	test("refuses without a pattern rather than searching for nothing", async () => {
		const result = await executeGrepTool(root, {});
		expect(failed(result)).toBe(true);
		expect(textOf(result)).toContain("needs a `pattern`");
	});

	test("says so plainly when nothing matched", async () => {
		const result = await executeGrepTool(root, { pattern: "haystack-only" });
		expect(textOf(result)).toBe("No matches.");
	});

	/*
	 * Searching has to stay available while planning. Every registered host tool is
	 * added to the read-only allowlist, so this holds as long as grep is registered
	 * at all, which the supervisor test covers.
	 */
	test("is registered under the name base Pi uses, so ours is the one that answers", () => {
		expect(grepToolFor("/work").name).toBe("grep");
	});

	/* Base Pi's own bash line offers grep, so ours has to say why not to go there. */
	test("carries a snippet that points searching here, not at bash", () => {
		const snippet = grepToolFor("/work").promptSnippet ?? "";
		expect(snippet).toContain("instead of");
		expect(snippet).toContain("gitignore");
	});
});
