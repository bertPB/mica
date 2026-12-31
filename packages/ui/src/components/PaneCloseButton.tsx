import { BackGlyph } from "./icons.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

/* Shown only where a pane fills the window, so it leads the strip as the way back. */
export function PaneCloseButton({
	onClose,
	label = "Back to chat",
}: {
	onClose: () => void;
	label?: string;
}) {
	return (
		<Tooltip content={label} delay={200}>
			<button type="button" className="chat-pane__close" onClick={onClose} aria-label={label}>
				<BackGlyph />
			</button>
		</Tooltip>
	);
}
