import type { ArtifactManifest } from "@mica/protocol";
import { useState } from "react";
import { formatRelativeShort } from "../lib/sessions.ts";
import { ArtifactThumbnail } from "./ArtifactThumbnail.tsx";
import { DeleteArtifactDialog } from "./DeleteArtifactDialog.tsx";
import { DeleteGlyph } from "./icons.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

export function ArtifactCard({
	sessionId,
	artifact,
	source,
	pending = false,
	onOpen,
}: {
	sessionId: string;
	artifact: ArtifactManifest;
	source?: string;
	pending?: boolean;
	onOpen: () => void;
}) {
	const [deleting, setDeleting] = useState(false);
	const latest = artifact.versions.at(-1);
	return (
		<div className="artifacts-catalog__card" data-pending={pending || undefined}>
			{latest && (
				<ArtifactThumbnail
					sessionId={sessionId}
					artifactId={artifact.id}
					version={latest.version}
					type={artifact.type === "html" ? undefined : artifact.type}
				/>
			)}
			<div className="artifacts-catalog__caption">
				<div className="artifacts-catalog__title">
					<button type="button" className="artifacts-catalog__open" onClick={onOpen}>
						{artifact.title}
					</button>
					<Tooltip content="Delete" delay={200}>
						<button
							type="button"
							className="icon-btn icon-btn--row artifacts-catalog__delete"
							aria-label={`Delete ${artifact.title}`}
							onClick={() => setDeleting(true)}
						>
							<DeleteGlyph />
						</button>
					</Tooltip>
				</div>
				<span className="artifacts-catalog__meta">
					{source ? <span className="artifacts-catalog__session">{source}</span> : null}
					{latest ? (
						<span className="artifacts-catalog__when">{formatRelativeShort(latest.createdAt)}</span>
					) : null}
				</span>
			</div>
			{deleting ? (
				<DeleteArtifactDialog
					sessionId={sessionId}
					artifact={artifact}
					onClose={() => setDeleting(false)}
				/>
			) : null}
		</div>
	);
}
