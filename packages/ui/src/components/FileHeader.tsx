import type { FileContent } from "@mica/protocol";
import type { ReactNode } from "react";
import { editorUrl } from "../lib/file-links.ts";
import { useFilesStore } from "../lib/files-store.ts";
import { useStore } from "../store.ts";
import { CopyGlyph, ExternalGlyph } from "./icons.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/** The strip above an open file: its name, its length and what can be done with its path. */
export function FileHeader({
	path,
	label = path,
	content,
	leading,
	children,
}: {
	path: string;
	/** What to show of the path, when that is not all of it. */
	label?: string;
	content: FileContent | undefined;
	leading?: ReactNode;
	/** More facts beside the line count. */
	children?: ReactNode;
}) {
	const serverFilesAreLocal = useStore(
		(state) => state.activeConnection?.serverFilesAreLocal ?? false,
	);
	const nameAt = label.lastIndexOf("/") + 1;
	return (
		<header className="file-panel__file-header">
			{leading}
			<span className="file-panel__file-name">
				{nameAt > 0 ? (
					<span className="file-panel__file-path">{label.slice(0, nameAt)}</span>
				) : null}
				<strong>{label.slice(nameAt)}</strong>
			</span>
			<span className="file-panel__file-meta">
				{content?.kind === "text" ? `${content.content.split("\n").length} lines` : null}
				{children}
			</span>
			<div className="file-panel__file-actions">
				<button
					type="button"
					className="text-btn"
					onClick={() => useFilesStore.getState().sendToComposer(path)}
				>
					Use in chat
				</button>
				<Tooltip content="Copy path" delay={200}>
					<button
						type="button"
						className="icon-btn"
						aria-label="Copy path"
						onClick={() => void navigator.clipboard?.writeText(path)}
					>
						<CopyGlyph />
					</button>
				</Tooltip>
				{serverFilesAreLocal ? (
					<Tooltip content="Open in editor" delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label="Open in editor"
							onClick={() => {
								const url = editorUrl("vscode", path);
								if (url) window.location.href = url;
							}}
						>
							<ExternalGlyph />
						</button>
					</Tooltip>
				) : null}
			</div>
		</header>
	);
}
