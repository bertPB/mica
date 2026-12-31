import { describe, expect, test } from "bun:test";
import type { RevertPreview } from "@mica/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { RevertDialog } from "./RevertDialog.tsx";

const preview: RevertPreview = {
	turnId: "t1",
	available: true,
	rewindsConversation: true,
	files: [
		{ path: "src/app.ts", status: "modified", changedSince: true },
		{ path: "src/new.ts", status: "added", changedSince: false },
		{ path: "src/old.ts", status: "deleted", changedSince: false },
	],
};

function render(overrides: Partial<Parameters<typeof RevertDialog>[0]> = {}): string {
	return renderToStaticMarkup(
		<RevertDialog
			preview={preview}
			loading={false}
			error={undefined}
			onApply={() => {}}
			onClose={() => {}}
			{...overrides}
		/>,
	);
}

describe("RevertDialog", () => {
	test("says what will happen to each file in the file's own terms", () => {
		const html = render();
		expect(html).toContain("src/app.ts");
		// The turn created this one, so putting the turn back deletes it again.
		expect(html).toContain('<span class="revert__deletes">Delete</span>');
		expect(html).toContain(">Restore<");
	});

	/*
	 * The whole reason the preview marks these. A file changed after the turn finished
	 * is work the agent did not do, and reverting it would throw that away.
	 */
	test("unticks a file you changed after the turn, and says why once", () => {
		const html = render();
		expect(html).toContain("One file changed after this turn finished");
		expect(html).toContain("Changed since");
		// Two of three start ticked; the marked one does not.
		expect(html.match(/checked=""/g) ?? []).toHaveLength(3);
	});

	test("offers the rewind only when the server said it could", () => {
		expect(render()).toContain("Rewind the conversation");
		expect(render({ preview: { ...preview, rewindsConversation: false } })).not.toContain(
			"Rewind the conversation",
		);
	});

	test("explains itself when there is nothing to go back to", () => {
		const html = render({
			preview: {
				turnId: "t1",
				available: false,
				reason: "This folder is not a git repository.",
				files: [],
				rewindsConversation: false,
			},
		});
		expect(html).toContain("Cannot revert");
		expect(html).toContain("not a git repository");
		expect(html).not.toContain(">Revert<");
	});

	test("says plainly when a turn changed no files", () => {
		const html = render({
			preview: { turnId: "t1", available: true, files: [], rewindsConversation: true },
		});
		expect(html).toContain("changed no files");
		// With nothing to restore, the only thing left to do is rewind.
		expect(html).toContain(">Rewind<");
	});

	test("shows an error where it can be read", () => {
		expect(render({ error: "That turn is not in the record any more." })).toContain(
			"not in the record any more",
		);
	});
});
