import { type DiffFile, parseDiff } from "@mica/protocol";
import { useMemo } from "react";
import { CaretRightGlyph } from "./icons.tsx";
import { TranscriptDetails } from "./TranscriptDetails.tsx";

const LINE_STYLE: Record<string, string> = {
	add: "diff-view__row--add",
	remove: "diff-view__row--remove",
	context: "diff-view__row--context",
	hunk: "diff-view__row--hunk",
	meta: "diff-view__row--meta",
	gap: "diff-view__row--gap",
};

const MARKER: Record<string, string> = {
	add: "+",
	remove: "-",
	context: " ",
	hunk: "",
	meta: "",
	gap: "",
};

function DiffTable({ file }: { file: DiffFile }) {
	return (
		<table className="diff-view__table">
			<tbody>
				{file.lines.map((line) =>
					line.kind === "gap" ? (
						/*
						 * Unchanged lines the diff left out. Said in words across the
						 * whole width, because an empty row here reads as a blank line
						 * in the file, which made edits look like they were inserting
						 * blank lines.
						 */
						<tr
							key={`${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}:${line.text}`}
							className={LINE_STYLE.gap}
						>
							<td colSpan={4} className="diff-view__gap-cell">
								Unchanged lines not shown
							</td>
						</tr>
					) : (
						<tr
							key={`${line.kind}:${line.oldLine ?? ""}:${line.newLine ?? ""}:${line.text}`}
							className={LINE_STYLE[line.kind]}
						>
							<td className="diff-view__line-number">
								{line.kind === "add" ? "" : (line.oldLine ?? "")}
							</td>
							<td className="diff-view__line-number">
								{line.kind === "remove" ? "" : (line.newLine ?? "")}
							</td>
							<td className="diff-view__marker">{MARKER[line.kind]}</td>
							<td className="diff-view__text">{line.text}</td>
						</tr>
					),
				)}
			</tbody>
		</table>
	);
}

function FileDiff({
	file,
	collapsed,
	disclosureKey,
}: {
	file: DiffFile;
	collapsed: boolean;
	disclosureKey: string;
}) {
	return (
		<TranscriptDetails
			disclosureKey={disclosureKey}
			defaultOpen={!collapsed}
			className="diff-view__file"
		>
			<summary className="diff-view__summary">
				<CaretRightGlyph className="diff-view__mark" size={10} />
				<span className="diff-view__path">
					{file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
				</span>
				<span className="diff-view__counts">
					{file.added > 0 ? <span className="diff-view__count--add">+{file.added}</span> : null}
					{file.removed > 0 ? (
						<span className="diff-view__count--remove">−{file.removed}</span>
					) : null}
				</span>
			</summary>

			{/* Long lines scroll inside the diff rather than widening the message. */}
			<div className="diff-view__body">
				<DiffTable file={file} />
			</div>
		</TranscriptDetails>
	);
}

/**
 * Render a diff.
 *
 * The diff string comes straight from omp's `edit` result details, so nothing is
 * recomputed. Files past the first few start collapsed so a large multi-file edit
 * does not bury the conversation. A `headless` diff is one file its caller has already
 * named and counted, so it draws only the lines, on whatever ground the caller gives it.
 */
export function DiffView({
	diff,
	fallbackPath,
	disclosureKey,
	headless = false,
}: {
	diff: string;
	fallbackPath?: string;
	disclosureKey?: string;
	headless?: boolean;
}) {
	// omp's edit diffs name no file at all — hashline carries only line numbers, and
	// its unified diffs are bare hunks — so the path comes from the result details.
	const files = useMemo(() => parseDiff(diff, fallbackPath), [diff, fallbackPath]);

	if (files.length === 0) {
		// Parsing failed or the diff was empty. Show the raw text rather than
		// silently rendering nothing.
		return (
			<div className="diff-view__unparsed">
				<p className="diff-view__unparsed-lead">This diff could not be read. Raw text:</p>
				<pre className="diff-view__raw">{diff}</pre>
			</div>
		);
	}

	if (headless) {
		return (
			<div className="diff-view__root">
				{files.map((file) => (
					<DiffTable key={`${file.oldPath ?? ""}:${file.path}`} file={file} />
				))}
			</div>
		);
	}

	return (
		<div className="diff-view__root">
			{files.map((file, index) => (
				<FileDiff
					key={`${file.oldPath ?? ""}:${file.path}`}
					file={file}
					collapsed={index >= 3}
					disclosureKey={`${disclosureKey}:${file.oldPath ?? ""}:${file.path}`}
				/>
			))}
		</div>
	);
}
