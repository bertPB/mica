import { clsx } from "clsx";
import type { ReactNode } from "react";
import { PaneCloseButton } from "../PaneCloseButton.tsx";

export function PaneHeader({
	title,
	context,
	actions,
	onClose,
	closeLabel,
	className,
}: {
	title: string;
	context?: ReactNode;
	actions?: ReactNode;
	onClose?: () => void;
	/** Where the back arrow goes, when it is not back to the chat. */
	closeLabel?: string;
	className?: string;
}) {
	return (
		<header className={clsx("chat-pane__strip", className)}>
			{onClose ? <PaneCloseButton onClose={onClose} label={closeLabel} /> : null}
			<div className="chat-pane__heading">
				<strong className="chat-pane__title">{title}</strong>
				{context ? <span className="chat-pane__context">{context}</span> : null}
			</div>
			{actions ? <div className="chat-pane__strip-actions">{actions}</div> : null}
		</header>
	);
}
