/**
 * Putting a turn back.
 *
 * The question this answers is not "what changed" but "what am I about to lose".
 * A file the agent changed is listed plainly. A file changed after the turn finished
 * is work the agent did not do, so it is marked, unticked, and the reason is given
 * once at the top.
 *
 * Nothing here decides anything on its own: the list is what the server said would
 * change, and the ticks are what will be sent back to it.
 */
import type { RevertPreview } from "@mica/protocol";
import { useEffect, useMemo, useState } from "react";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { Modal } from "./ui/Modal.tsx";

type Props = {
	preview: RevertPreview | null;
	loading: boolean;
	error: string | undefined;
	onApply: (paths: string[], rewindConversation: boolean) => void;
	onClose: () => void;
};

/** Everything the agent changed, and nothing you changed after it. */
function safeDefault(files: RevertPreview["files"]): Set<string> {
	return new Set(files.filter((file) => !file.changedSince).map((file) => file.path));
}

export function RevertDialog({ preview, loading, error, onApply, onClose }: Props) {
	const files = useMemo(() => preview?.files ?? [], [preview]);

	/*
	 * Everything the agent changed starts ticked, and everything you changed since does
	 * not. Choosing the safe default is the whole reason the preview marks them.
	 *
	 * Derived at first render as well as on every later preview, because a preview that
	 * arrives with the first paint would otherwise show every box unticked and then
	 * tick them a moment later.
	 */
	const [chosen, setChosen] = useState<Set<string>>(() => safeDefault(files));
	const [rewind, setRewind] = useState(preview?.rewindsConversation ?? false);

	useEffect(() => {
		setChosen(safeDefault(files));
	}, [files]);

	useEffect(() => {
		setRewind(preview?.rewindsConversation ?? false);
	}, [preview]);

	const yours = files.filter((file) => file.changedSince).length;
	const unavailable = preview !== null && !preview.available;

	const toggle = (path: string): void => {
		setChosen((current) => {
			const next = new Set(current);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	};

	return (
		<Modal
			width="form"
			onClose={onClose}
			className="dialog"
			role="dialog"
			aria-modal="true"
			aria-label="Revert this turn"
			aria-busy={loading}
		>
			<header className="dialog__head">
				<h2 className="dialog__title">{unavailable ? "Cannot revert" : "Revert this turn"}</h2>
			</header>

			<div className="dialog__body">
				{error ? <p className="dialog__error">{error}</p> : null}
				{loading && preview === null ? <p>Working out what this turn changed</p> : null}
				{unavailable ? (
					<p>{preview?.reason ?? "There is nothing recorded to go back to."}</p>
				) : null}
				{preview?.available && files.length === 0 ? <p>This turn changed no files.</p> : null}
				{yours > 0 ? (
					<p>
						{yours === 1
							? "One file changed after this turn finished. Reverting it throws that work away."
							: `${yours} files changed after this turn finished. Reverting them throws that work away.`}
					</p>
				) : null}
			</div>

			<div className="dialog__rows">
				{files.map((file) => (
					<Checkbox
						key={file.path}
						label={<code>{file.path}</code>}
						value={
							<>
								{file.changedSince ? <span className="revert__flag">Changed since</span> : null}
								{/* `added` means the turn created it, so putting the turn back deletes it again. */}
								{file.status === "added" ? (
									<span className="revert__deletes">Delete</span>
								) : (
									<span>Restore</span>
								)}
							</>
						}
						checked={chosen.has(file.path)}
						onChange={() => toggle(file.path)}
					/>
				))}
			</div>

			<footer className="dialog__foot">
				{preview?.rewindsConversation ? (
					<div className="dialog__option">
						<Checkbox
							label="Rewind the conversation"
							checked={rewind}
							onChange={(event) => setRewind(event.currentTarget.checked)}
						/>
					</div>
				) : null}
				<Button variant="dismiss" onClick={onClose}>
					{unavailable ? "Close" : "Cancel"}
				</Button>
				{unavailable ? null : (
					<Button
						variant="destroy"
						disabled={loading || (chosen.size === 0 && !rewind)}
						onClick={() => onApply([...chosen], rewind)}
					>
						{chosen.size === 0 && rewind ? "Rewind" : "Revert"}
					</Button>
				)}
			</footer>
		</Modal>
	);
}
