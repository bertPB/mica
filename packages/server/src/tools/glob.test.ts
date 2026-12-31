import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeGlobTool, globToolFor, runGlob, splitPattern } from "./glob.ts";

let root: string;

const textOf = (result: string | { output: string; isError?: boolean }): string =>
	typeof result === "string" ? result : result.output;
const failed = (result: string | { output: string; isError?: boolean }): boolean =>
	typeof result !== "string" && result.isError === true;

function names(outcome: Awaited<ReturnType<typeof runGlob>>): string[] {
	if ("error" in outcome) throw new Error(outcome.error);
	return outcome.entries.map((entry) => entry.path.slice(root.length + 1));
}

beforeAll(async () => {
	root = join(tmpdir(), `mica-glob-${Date.now()}`);
	await mkdir(join(root, "src", "components"), { recursive: true });
	await mkdir(join(root, "node_modules", "left-pad"), { recursive: true });
	await mkdir(join(root, "src", "empty"), { recursive: true });

	await writeFile(join(root, ".gitignore"), "node_modules\n");
	await writeFile(join(root, "src", "app.ts"), "app\n");
	await writeFile(join(root, "src", "components", "Panel.tsx"), "panel\n");
	await writeFile(join(root, "src", "components", "Card.tsx"), "card\n");
	await writeFile(join(root, "node_modules", "left-pad", "index.js"), "dep\n");
	await writeFile(join(root, ".hidden.ts"), "hidden\n");
	await writeFile(join(root, "README.md"), "readme\n");

	// Ages apart, so ordering is a fact rather than a coincidence of creation order.
	const old = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
	await utimes(join(root, "src", "components", "Card.tsx"), old, old);
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("splitPattern", () => {
	/* Walking from the fixed part is what stops a deep pattern visiting the whole tree. */
	test("walks from the deepest directory that is not itself a pattern", () => {
		const split = splitPattern("src/components/**/*.tsx", "/work");
		expect(split.root).toBe("/work/src/components");
		expect(split.rest).toBe("**/*.tsx");
	});

	test("falls back to the working directory when the pattern starts with one", () => {
		expect(splitPattern("**/*.ts", "/work").root).toBe("/work");
	});
});

describe("runGlob", () => {
	test("matches a pattern anywhere under the fixed part", async () => {
		const found = names(await runGlob(root, { path: "src/**/*.tsx" }));
		expect(found.sort()).toEqual(["src/components/Card.tsx", "src/components/Panel.tsx"]);
	});

	test("skips what git skips", async () => {
		const found = names(await runGlob(root, { path: "**/*.js" }));
		expect(found).toEqual([]);
	});

	test("finds ignored files when asked to", async () => {
		const found = names(await runGlob(root, { path: "**/*.js", respectGitignore: false }));
		expect(found).toContain("node_modules/left-pad/index.js");
	});

	test("answers newest first", async () => {
		const found = names(await runGlob(root, { path: "src/**/*.tsx" }));
		// Card was aged a week back in setup, so Panel has to come first.
		expect(found[0]).toBe("src/components/Panel.tsx");
	});

	/* This is the `ls` case: a directory says what is in it and does not recurse. */
	test("lists a directory without descending into it", async () => {
		const found = names(await runGlob(root, { path: "src" }));
		expect(found.sort()).toEqual(["src/app.ts", "src/components", "src/empty"]);
	});

	test("marks which entries are directories", async () => {
		const outcome = await runGlob(root, { path: "src" });
		if ("error" in outcome) throw new Error(outcome.error);
		const components = outcome.entries.find((entry) => entry.path.endsWith("components"));
		expect(components?.directory).toBe(true);
	});

	test("leaves dotfiles out when asked", async () => {
		const shown = names(await runGlob(root, { path: ".", hidden: true }));
		const hidden = names(await runGlob(root, { path: ".", hidden: false }));
		expect(shown).toContain(".hidden.ts");
		expect(hidden).not.toContain(".hidden.ts");
	});

	test("counts what it left out rather than dropping it in silence", async () => {
		const outcome = await runGlob(root, { path: "src/**/*.tsx", limit: 1 });
		if ("error" in outcome) throw new Error(outcome.error);
		expect(outcome.entries).toHaveLength(1);
		expect(outcome.remaining).toBe(1);
	});

	/*
	 * A pattern names a directory as readily as a file. The walk reported only files
	 * at first, so a pattern ending in `components` could not match however long it
	 * ran, and a real session spent four calls failing to find a directory that was
	 * sitting there.
	 */
	test("matches a directory by pattern, not just files", async () => {
		const found = names(await runGlob(root, { path: "**/components" }));
		expect(found).toEqual(["src/components"]);
	});

	test("marks a directory found by pattern as one", async () => {
		const outcome = await runGlob(root, { path: "**/components" });
		if ("error" in outcome) throw new Error(outcome.error);
		expect(outcome.entries[0]?.directory).toBe(true);
	});

	test("tells a dead end how to search by name instead", async () => {
		const outcome = await runGlob(root, { path: "nowhere" });
		if (!("error" in outcome)) throw new Error("expected an error");
		expect(outcome.error).toContain("**/*nowhere*");
	});

	test("says which path was not there", async () => {
		const outcome = await runGlob(root, { path: "nowhere" });
		expect("error" in outcome && outcome.error).toContain("No such file or directory");
	});
});

describe("executeGlobTool", () => {
	test("groups by directory and shows age", async () => {
		const result = await executeGlobTool(root, { path: "src/**/*.tsx" });
		expect(failed(result)).toBe(false);
		const output = textOf(result);
		expect(output).toContain("src/components/");
		expect(output).toContain("Panel.tsx");
		expect(output).toMatch(/ago/);
		expect(output).toContain("2 entries.");
	});

	test("says so plainly when nothing matched", async () => {
		expect(textOf(await executeGlobTool(root, { path: "**/*.rs" }))).toBe("Nothing matched.");
	});

	/* `find` and `ls` are no longer offered, so this snippet is the only signpost. */
	test("carries a snippet naming the two tools it replaces", () => {
		const snippet = globToolFor("/work").promptSnippet ?? "";
		expect(snippet).toContain("`ls`");
		expect(snippet).toContain("`find`");
	});
});
