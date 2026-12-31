import type { ArtifactManifest } from "@mica/protocol";
import { useEffect, useState } from "react";
import { deleteArtifact, isArtifactShared } from "../lib/artifacts-store.ts";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";

export function DeleteArtifactDialog({
	sessionId,
	artifact,
	onClose,
}: {
	sessionId: string;
	artifact: ArtifactManifest;
	onClose: () => void;
}) {
	const [shared, setShared] = useState<boolean | null>(null);
	useEffect(() => {
		void isArtifactShared(sessionId, artifact.id).then(setShared, () => setShared(false));
	}, [sessionId, artifact.id]);
	// Not before the links are known: Delete has the focus, and the answer can change the decision.
	if (shared === null) return null;
	const detail = [
		...(artifact.versions.length > 1 ? ["All versions are deleted."] : []),
		...(shared ? ["Its public links stop working."] : []),
	].join(" ");
	return (
		<ConfirmDialog
			title="Delete this artifact?"
			label={artifact.title}
			detail={detail}
			action="Delete"
			busyAction="Deleting…"
			onConfirm={() => deleteArtifact(sessionId, artifact.id)}
			onClose={onClose}
		/>
	);
}
