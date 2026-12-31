import type { ArtifactDetails } from "@mica/protocol";
import { useArtifactMissing, useArtifactsStore } from "../lib/artifacts-store.ts";
import { useStore } from "../store.ts";
import { ArtifactGlyph } from "./icons.tsx";

export function ArtifactResult({ details }: { details: ArtifactDetails }) {
	const sessionId = useStore((state) => state.selectedSessionId);
	const missing = useArtifactMissing(sessionId ?? "", details.artifactId);
	return (
		<button
			type="button"
			className="artifact-result"
			disabled={missing}
			onClick={() => {
				if (sessionId)
					useArtifactsStore.getState().requestOpen(sessionId, details.artifactId, details.version);
			}}
		>
			<ArtifactGlyph size={18} />
			<span className="artifact-result__text">
				<strong>{details.title}</strong>
				{details.variations.length > 1 ? (
					<span>{details.variations.map((item) => item.name).join(", ")}</span>
				) : null}
			</span>
			<span className="artifact-result__version">
				{missing ? "No longer available" : `Version ${details.version}`}
			</span>
		</button>
	);
}
