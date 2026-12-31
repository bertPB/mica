import { useState } from "react";
import { Button } from "./ui/button.tsx";
import { Modal } from "./ui/Modal.tsx";

type Props = {
	onCompact: (instructions: string) => void;
	onClose: () => void;
};

/**
 * Compact with a focus.
 *
 * "compact now" stays one click in the menu. This is the other half of what base Pi's
 * `/compact [instructions]` offers, which the wire always carried and the UI never
 * exposed: tell the summary what matters. Empty instructions are a plain compaction.
 *
 * The dialog closes as soon as it is sent. A compaction is a model call that can take
 * a minute, the transcript's status row already says it is running, and a failure
 * already reaches the session's error banner, so holding a modal open over it would
 * only block the reader.
 */
export function CompactDialog({ onCompact, onClose }: Props) {
	const [instructions, setInstructions] = useState("");

	const submit = () => {
		onCompact(instructions.trim());
		onClose();
	};

	return (
		<Modal
			width="form"
			onClose={onClose}
			role="dialog"
			aria-modal="true"
			aria-label="Compact with instructions"
		>
			<header className="dialog__head">
				<h2 className="dialog__title">Compact with instructions</h2>
			</header>
			<div className="dialog__body">
				<label className="field field--area">
					<textarea
						aria-label="What the summary must keep"
						value={instructions}
						rows={4}
						placeholder="What the summary must keep"
						onChange={(event) => setInstructions(event.currentTarget.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) submit();
						}}
						autoFocus
					/>
				</label>
			</div>
			<footer className="dialog__foot">
				<Button size="sm" variant="dismiss" onClick={onClose}>
					Cancel
				</Button>
				<Button size="sm" variant="commit" onClick={submit}>
					Compact
				</Button>
			</footer>
		</Modal>
	);
}
