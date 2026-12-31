import type { ReactNode } from "react";

export function PaneEmpty({
	title,
	text,
	action,
}: {
	title: string;
	text?: string;
	action?: ReactNode;
}) {
	return (
		<div className="pane-empty">
			<p>{title}</p>
			{text ? <p>{text}</p> : null}
			{action}
		</div>
	);
}
