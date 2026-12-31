import type { BranchPoint } from "@mica/protocol";
import { useEffect, useState } from "react";
import { Button } from "./ui/button.tsx";
import { LoadingLine } from "./ui/LoadingLine.tsx";
import { Modal } from "./ui/Modal.tsx";

type Props = {
	onLoad: () => Promise<BranchPoint[]>;
	onBranch: (entryId: string) => Promise<void>;
	onClose: () => void;
};

/**
 * Pick a turn to rewind the conversation to.
 *
 * The list comes from omp, which decides what is branchable. Its entry ids are
 * omp's own and unrelated to the `msg:<n>` ids used for display, so the ids are
 * passed straight back rather than derived from anything on screen.
 */
export function BranchDialog({ onLoad, onBranch, onClose }: Props) {
	const [points, setPoints] = useState<BranchPoint[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		void onLoad()
			.then(setPoints)
			.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [onLoad]);

	const pick = (entryId: string) => {
		if (busy) return;
		setBusy(true);
		void onBranch(entryId)
			.then(onClose)
			.catch((cause: unknown) => {
				setError(cause instanceof Error ? cause.message : String(cause));
				setBusy(false);
			});
	};

	return (
		<Modal
			width="form"
			onClose={onClose}
			className="dialog"
			role="dialog"
			aria-modal="true"
			aria-label="Branch from an earlier turn"
		>
			<header className="dialog__head">
				<h2 className="dialog__title">Branch from an earlier turn</h2>
			</header>
			<div className="dialog__body">
				<p>Later turns are left behind.</p>
				{error ? <p className="dialog__error">{error}</p> : null}
			</div>

			<div className="dialog__rows">
				{points === null && !error ? <LoadingLine /> : null}

				{points?.length === 0 ? <p className="picker__empty">No completed turns yet</p> : null}

				{points?.map((point) => (
					<button
						key={point.entryId}
						type="button"
						disabled={busy}
						onClick={() => pick(point.entryId)}
						className="branch-dialog__item"
					>
						<span>{point.text || "No text"}</span>
					</button>
				))}
			</div>

			<footer className="dialog__foot">
				<Button size="sm" variant="dismiss" onClick={onClose}>
					Cancel
				</Button>
			</footer>
		</Modal>
	);
}
