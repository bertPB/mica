import { expect, test } from "bun:test";
import { renderDiff } from "./patch.ts";

test("unified diffs describe new files, separated hunks and missing final newlines", () => {
	expect(renderDiff("", "new\n")).toBe("@@ -0,0 +1,1 @@\n+new");
	expect(renderDiff("old\n", "new")).toBe(
		"@@ -1,1 +1,1 @@\n-old\n+new\n\\ No newline at end of file",
	);
	const before = "a\nb\nc\nd\ne\nf\ng\nh\ni\n";
	const after = "A\nb\nc\nd\ne\nf\ng\nh\nI\n";
	expect(renderDiff(before, after, 1)).toBe(
		"@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -8,2 +8,2 @@\n h\n-i\n+I",
	);
});

test("unified previews preserve changed CRLF bytes", () => {
	expect(renderDiff("a\r\nb\r\n", "a\nb\n")).toContain("-a\r\n-b\r\n+a\n+b");
});

test("generated unified patches reconstruct exact bytes across tricky line endings", () => {
	const cases = [
		"",
		"\n",
		"\n\n",
		"a",
		"a\n",
		"a\n\n",
		"a\r\n",
		"a\r\nb",
		"a\r\nb\r\n",
		"old\nsame",
		"new\nsame\n",
		"a\nb\nc\nd\ne\nf\ng\nh\ni\n",
		"A\nb\nc\nd\ne\nf\ng\nh\nI",
	];
	for (const before of cases) {
		for (const after of cases) {
			const diff = renderDiff(before, after, 1);
			expect(applyUnified(before, diff)).toBe(after);
		}
	}
});

function applyUnified(before: string, diff: string): string {
	const old = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	const output: string[] = [];
	const rows = diff === "" ? [] : diff.split("\n");
	let cursor = 0;
	for (let index = 0; index < rows.length; ) {
		const header = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/.exec(rows[index++] ?? "");
		if (!header) throw new Error("Invalid unified hunk");
		const oldCount = Number(header[2]);
		const newCount = Number(header[4]);
		const start = Number(header[1]) - (oldCount === 0 ? 0 : 1);
		expect(start).toBeGreaterThanOrEqual(cursor);
		output.push(...old.slice(cursor, start));
		cursor = start;
		expect(Number(header[3])).toBe(output.length + (newCount === 0 ? 0 : 1));
		let consumed = 0;
		let produced = 0;
		while (index < rows.length && !rows[index]?.startsWith("@@")) {
			const row = rows[index++] ?? "";
			let text = `${row.slice(1)}\n`;
			if (rows[index] === "\\ No newline at end of file") {
				text = row.slice(1);
				index++;
			}
			if (row[0] !== "+") {
				expect(old[cursor++]).toBe(text);
				consumed++;
			}
			if (row[0] !== "-") {
				output.push(text);
				produced++;
			}
		}
		expect(consumed).toBe(oldCount);
		expect(produced).toBe(newCount);
	}
	return [...output, ...old.slice(cursor)].join("");
}
