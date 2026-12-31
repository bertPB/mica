export function fileLines(text: string): string[] {
	return text === "" ? [] : text.replace(/\n$/, "").split("\n");
}

export function renderDiff(before: string, after: string, context = 2): string {
	const oldLines = before === "" ? [] : before.replace(/\n$/, "").split("\n");
	const newLines = after === "" ? [] : after.replace(/\n$/, "").split("\n");
	const matches = (oldIndex: number, newIndex: number) =>
		oldLines[oldIndex] === newLines[newIndex] &&
		(oldIndex < oldLines.length - 1 || before.endsWith("\n")) ===
			(newIndex < newLines.length - 1 || after.endsWith("\n"));

	/* Longest common subsequence, so unchanged lines stay unchanged in the output. */
	const rows = oldLines.length;
	const columns = newLines.length;
	const table: number[][] = Array.from({ length: rows + 1 }, () =>
		new Array<number>(columns + 1).fill(0),
	);
	for (let row = rows - 1; row >= 0; row -= 1) {
		for (let column = columns - 1; column >= 0; column -= 1) {
			const here = table[row];
			const below = table[row + 1];
			if (here === undefined || below === undefined) continue;
			here[column] = matches(row, column)
				? (below[column + 1] ?? 0) + 1
				: Math.max(below[column] ?? 0, here[column + 1] ?? 0);
		}
	}

	type Row = { mark: " " | "-" | "+"; number: number; text: string };
	const all: Row[] = [];
	let oldIndex = 0;
	let newIndex = 0;
	while (oldIndex < rows && newIndex < columns) {
		if (matches(oldIndex, newIndex)) {
			all.push({ mark: " ", number: newIndex + 1, text: newLines[newIndex] ?? "" });
			oldIndex += 1;
			newIndex += 1;
			continue;
		}
		const down = table[oldIndex + 1]?.[newIndex] ?? 0;
		const right = table[oldIndex]?.[newIndex + 1] ?? 0;
		if (down >= right) {
			all.push({ mark: "-", number: oldIndex + 1, text: oldLines[oldIndex] ?? "" });
			oldIndex += 1;
		} else {
			all.push({ mark: "+", number: newIndex + 1, text: newLines[newIndex] ?? "" });
			newIndex += 1;
		}
	}
	while (oldIndex < rows) {
		all.push({ mark: "-", number: oldIndex + 1, text: oldLines[oldIndex] ?? "" });
		oldIndex += 1;
	}
	while (newIndex < columns) {
		all.push({ mark: "+", number: newIndex + 1, text: newLines[newIndex] ?? "" });
		newIndex += 1;
	}

	// Only the changed parts, with a little around them so a reader can place the change.
	const keep = new Set<number>();
	for (const [index, row] of all.entries()) {
		if (row.mark === " ") continue;
		for (let near = index - context; near <= index + context; near += 1) {
			if (near >= 0 && near < all.length) keep.add(near);
		}
	}
	const out: string[] = [];
	let oldLine = 1;
	let newLine = 1;
	for (let index = 0; index < all.length; ) {
		if (!keep.has(index)) {
			const row = all[index++];
			if (row?.mark !== "+") oldLine++;
			if (row?.mark !== "-") newLine++;
			continue;
		}
		const oldStart = oldLine;
		const newStart = newLine;
		const body: string[] = [];
		while (keep.has(index)) {
			const row = all[index++];
			if (!row) break;
			body.push(`${row.mark}${row.text}`);
			if (
				(row.mark !== "+" &&
					oldLine === oldLines.length &&
					before !== "" &&
					!before.endsWith("\n")) ||
				(row.mark !== "-" && newLine === newLines.length && after !== "" && !after.endsWith("\n"))
			)
				body.push("\\ No newline at end of file");
			if (row.mark !== "+") oldLine++;
			if (row.mark !== "-") newLine++;
		}
		const removed = oldLine - oldStart;
		const added = newLine - newStart;
		out.push(
			`@@ -${removed ? oldStart : oldStart - 1},${removed} +${added ? newStart : newStart - 1},${added} @@`,
			...body,
		);
	}
	return out.join("\n");
}

export function renderFileDiff(
	path: string,
	before: string | undefined,
	after: string | undefined,
): string {
	const source = JSON.stringify(`a/${path}`);
	const destination = JSON.stringify(`b/${path}`);
	return `diff --git ${source} ${destination}\n--- ${before === undefined ? "/dev/null" : source}\n+++ ${after === undefined ? "/dev/null" : destination}\n${renderDiff(before ?? "", after ?? "")}`;
}
