import type { ArtifactDetails } from "@mica/protocol";
import { useArtifactMissing, useArtifactsStore } from "../lib/artifacts-store.ts";
import { ArtifactThumbnail } from "./ArtifactThumbnail.tsx";

export function TurnArtifactCard({
	sessionId,
	details,
}: {
	sessionId: string;
	details: ArtifactDetails;
}) {
	const { artifactId, title, version, variations } = details;
	const missing = useArtifactMissing(sessionId, artifactId);
	return (
		<div className="artifacts-catalog__card turn-artifact-card">
			{missing ? (
				<div className="artifacts-catalog__thumb artifacts-catalog__thumb--missing">
					No longer available
				</div>
			) : (
				<ArtifactThumbnail sessionId={sessionId} artifactId={artifactId} version={version} />
			)}
			<div className="artifacts-catalog__caption">
				<button
					type="button"
					className="artifacts-catalog__open"
					disabled={missing}
					onClick={() =>
						useArtifactsStore.getState().requestOpen(sessionId, artifactId, version, 0)
					}
				>
					{title}
				</button>
				<span className="artifacts-catalog__meta">
					<span className="artifacts-catalog__session">
						{variations.map(({ name }) => name).join(", ")}
					</span>
					<span>v{version}</span>
				</span>
			</div>
		</div>
	);
}
