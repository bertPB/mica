import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	CheckoutPicker,
	type CheckoutPickerProps,
	FolderPicker,
	type FolderPickerProps,
} from "./Pickers.tsx";
import type { PanelRow } from "./types.ts";

const list = {
	byTouch: { current: false },
	highlight: { index: -1, keyed: false },
	onHighlight: () => undefined,
	onCommit: () => undefined,
};
const folderRow = (path: string, label: string): PanelRow => ({
	key: path,
	kind: "folder",
	selectable: true,
	option: { id: path, path, label },
});

const folderPicker = (overrides: Partial<FolderPickerProps> = {}): string =>
	renderToStaticMarkup(
		<FolderPicker
			{...list}
			rows={[folderRow("/workspace", "../"), folderRow("/workspace/project/packages", "packages")]}
			path="/workspace/project"
			listedPath="/workspace/project"
			filtering={false}
			loading={false}
			error={null}
			onPathChange={() => undefined}
			onPathSubmit={() => undefined}
			onChoose={() => undefined}
			{...overrides}
		/>,
	);

const checkoutPicker = (overrides: Partial<CheckoutPickerProps> = {}): string =>
	renderToStaticMarkup(
		<CheckoutPicker
			{...list}
			rows={[]}
			query=""
			onQueryChange={() => undefined}
			loading={false}
			error={null}
			worktree={{
				name: "feature/session",
				base: "origin/master",
				bases: [],
				action: "Use",
				onNameChange: () => undefined,
				onBaseChange: () => undefined,
			}}
			onMoveMain={() => undefined}
			{...overrides}
		/>,
	);

const chooseDisabled = /class="picker__button" disabled=""[^>]*>Choose</;

describe("choosing a folder", () => {
	test("lists folders by name, under the path they are in", () => {
		const html = folderPicker();
		expect(html).toContain('value="/workspace/project"');
		expect(html).toContain(">packages</span>");
		expect(html).not.toContain(">/workspace/project/packages</span>");
	});

	test("shows where a recent project is, since two can share a name", () => {
		const html = folderPicker({
			rows: [
				{ key: "recent-heading", kind: "heading", selectable: false, label: "Recent" },
				{
					key: "recent:/repo",
					kind: "recent",
					selectable: true,
					option: { id: "recent:/repo", path: "/repo", label: "repo" },
				},
			],
		});
		expect(html).toContain(">Recent</p>");
		expect(html).toContain(">/repo</span>");
	});

	test("takes the typed path only once its folder is the one listed", () => {
		expect(folderPicker({ path: "/workspace/project/" })).not.toMatch(chooseDisabled);
		expect(folderPicker({ path: "/workspace/project/other" })).toMatch(chooseDisabled);
		expect(folderPicker({ loading: true })).toMatch(chooseDisabled);
	});

	test("keeps the rows while it loads, and says why there are none", () => {
		expect(folderPicker({ loading: true })).toContain(">packages</span>");
		const failed = folderPicker({ rows: [], error: "Could not read folders" });
		expect(failed).toContain("Could not read folders");
		expect(failed).toMatch(chooseDisabled);
	});
});

describe("choosing a checkout", () => {
	test("says it is loading only while it has nothing to show", () => {
		expect(checkoutPicker({ loading: true })).toContain("Loading checkouts…");
		const refreshing = checkoutPicker({
			loading: true,
			rows: [
				{
					key: "main",
					kind: "branch",
					selectable: false,
					option: { id: "main", name: "main", worktree: "/repo" },
				},
			],
		});
		expect(refreshing).toContain(">main</span>");
		expect(refreshing).toContain('data-unavailable="true"');
		expect(refreshing).not.toContain("Loading checkouts…");
	});

	test("offers a new worktree by name, from its base branch", () => {
		const rows: PanelRow[] = [{ key: "worktree", kind: "worktree", selectable: true }];
		const html = checkoutPicker({ rows });
		expect(html).toContain('value="feature/session"');
		expect(html).toContain(">origin/master</span>");
		expect(html).not.toContain("<select");
	});

	test("lets a new worktree start from another branch when there is one", () => {
		const html = checkoutPicker({
			rows: [{ key: "worktree", kind: "worktree", selectable: true }],
			worktree: {
				name: "",
				base: "main",
				bases: ["main", "topic"],
				action: "Create and use",
				onNameChange: () => undefined,
				onBaseChange: () => undefined,
			},
		});
		expect(html.match(/<option/g)).toHaveLength(2);
		expect(html).toContain(">Create and use</button>");
	});

	test("offers to delete only the worktrees that can go", () => {
		const rows: PanelRow[] = [
			{
				key: "linked",
				kind: "branch",
				selectable: true,
				option: { id: "linked", name: "linked", worktree: "/repo/linked", canDelete: true },
			},
			{ key: "topic", kind: "branch", selectable: true, option: { id: "topic", name: "topic" } },
		];
		const html = checkoutPicker({ rows, onDelete: () => undefined });
		expect(html).toContain('aria-label="Delete worktree linked"');
		expect(html).not.toContain('aria-label="Delete worktree topic"');
	});
});
