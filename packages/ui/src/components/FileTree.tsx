import type { FileEntry } from "@mica/protocol";
import { clsx } from "clsx";
import { type FileRootRef, selectChildren, useFilesStore } from "../lib/files-store.ts";
import { useStore } from "../store.ts";
import { CaretRightGlyph, FileGlyph, FolderGlyph } from "./icons.tsx";

/** How far each level steps in: the chevron's slot and the gap after it. */
const INDENT = 18;

type FileStatus = "written" | "deleted";
type FileStatuses = Readonly<Record<string, FileStatus>>;
const EMPTY_STATUSES: FileStatuses = {};

function directChildren(path: string, entries: FileEntry[], statuses: FileStatuses): FileEntry[] {
	const known = new Set(entries.map((entry) => entry.path));
	const virtual = Object.keys(statuses)
		.filter((candidate) => {
			const slash = candidate.lastIndexOf("/");
			return (slash < 0 ? "" : candidate.slice(0, slash)) === path && !known.has(candidate);
		})
		.map((path) => ({
			name: path.slice(path.lastIndexOf("/") + 1),
			path,
			kind: "file" as const,
			size: 0,
			modifiedAt: 0,
		}));
	return virtual.length === 0 ? entries : [...entries, ...virtual];
}

function statusColor(
	status: FileStatus | undefined,
	ignored: boolean | undefined,
): string | undefined {
	if (status === "deleted") return "file-tree__row-name--deleted";
	if (status === "written") return "file-tree__row-name--written";
	if (ignored) return "file-tree__row-name--ignored";
	return undefined;
}

function Chevron({ expanded }: { expanded: boolean }) {
	return (
		<CaretRightGlyph
			className={clsx("file-tree__chevron", expanded && "file-tree__chevron--expanded")}
		/>
	);
}

function EntryIcon({ directory }: { directory: boolean }) {
	const Glyph = directory ? FolderGlyph : FileGlyph;
	return <Glyph className="file-tree__icon" />;
}

function Row({
	entry,
	root,
	depth,
	statuses,
}: {
	entry: FileEntry;
	root: string;
	depth: number;
	statuses: FileStatuses;
}) {
	const expanded = useFilesStore(
		(state) => state.byRoot[root]?.expandedPaths.includes(entry.path) === true,
	);
	const selected = useFilesStore((state) => state.byRoot[root]?.selectedPath === entry.path);
	const error = useFilesStore((state) => state.errors[entry.path]);
	const listedChildren = useFilesStore(selectChildren(entry.path));
	const toggleDirectory = useFilesStore((state) => state.toggleDirectory);
	const openFile = useFilesStore((state) => state.openFile);
	const status = statuses[entry.path];
	const children = directChildren(entry.path, listedChildren, statuses);
	const directory = entry.kind === "directory";

	return (
		<li className="file-tree__item">
			<button
				type="button"
				disabled={entry.kind === "other"}
				title={entry.kind === "other" ? "Not a regular file: a socket, pipe or device" : undefined}
				aria-current={selected ? "page" : undefined}
				data-selected={selected || undefined}
				onClick={() => {
					if (directory) void toggleDirectory(root, entry.path);
					else void openFile(entry.path);
				}}
				className={clsx(
					"pane-row file-tree__row",
					entry.kind === "other" && "file-tree__row--other",
				)}
				style={{ paddingInlineStart: `${12 + depth * INDENT}px` }}
			>
				{directory ? (
					<Chevron expanded={expanded} />
				) : (
					<span className="file-tree__chevron-spacer" aria-hidden="true" />
				)}
				<EntryIcon directory={directory} />
				<span className={clsx("file-tree__row-name", statusColor(status, entry.ignored))}>
					{entry.name}
				</span>
			</button>

			{error ? (
				<p
					className="file-tree__error"
					style={{ paddingInlineStart: `${20 + (depth + 1) * INDENT}px` }}
				>
					{error}
				</p>
			) : null}

			{expanded && directory ? (
				<ul className="file-tree__children">
					{children.map((child) => (
						<Row key={child.path} entry={child} root={root} depth={depth + 1} statuses={statuses} />
					))}
				</ul>
			) : null}
		</li>
	);
}

/**
 * One root's lazy-loaded files, with session changes layered on by colour. Its name heads
 * it only when it is one of several.
 */
export function FileTree({ root, named }: { root: FileRootRef; named: boolean }) {
	const entries = useFilesStore(selectChildren(root.path));
	const error = useFilesStore((state) => state.errors[root.path]);
	const statuses = useStore((state) => {
		const sessionId = state.selectedSessionId;
		return sessionId ? (state.fileStatuses[sessionId] ?? EMPTY_STATUSES) : EMPTY_STATUSES;
	});
	const visibleEntries = directChildren(root.path, entries, statuses);

	return (
		<section className="file-tree" aria-label={root.label}>
			{named ? <p className="pane-group">{root.label}</p> : null}
			{error ? <p className="file-tree__error">{error}</p> : null}
			{visibleEntries.length === 0 && !error ? <p className="file-tree__empty">No files</p> : null}
			<ul className="file-tree__list">
				{visibleEntries.map((entry) => (
					<Row key={entry.path} entry={entry} root={root.path} depth={0} statuses={statuses} />
				))}
			</ul>
		</section>
	);
}
