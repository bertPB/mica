import { expect, test } from "bun:test";
import { pinnedTranscriptRows } from "./TranscriptViewport.tsx";

test("pins follow stable identities through prepend and ignore removed rows", () => {
	const pinned = new Set(["message:a", "run:b", "removed"]);
	expect(pinnedTranscriptRows(["message:a", "run:b", "message:c"], pinned)).toEqual([0, 1]);
	expect(pinnedTranscriptRows(["older", "message:a", "run:b", "message:c"], pinned)).toEqual([
		1, 2,
	]);
	expect(pinnedTranscriptRows(["replacement"], pinned)).toEqual([]);
});
