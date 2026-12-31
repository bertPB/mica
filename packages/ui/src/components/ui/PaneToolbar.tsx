import type { ComponentProps, FormEventHandler, ReactNode } from "react";
import { SearchGlyph } from "../icons.tsx";

export function PaneToolbar({
	input,
	action,
	onSubmit,
}: {
	input: ComponentProps<"input">;
	action?: ReactNode;
	onSubmit?: FormEventHandler<HTMLFormElement>;
}) {
	const content = (
		<>
			<div className="field">
				<SearchGlyph />
				<input {...input} />
			</div>
			{action}
		</>
	);
	return onSubmit ? (
		<form className="pane-toolbar" onSubmit={onSubmit}>
			{content}
		</form>
	) : (
		<div className="pane-toolbar">{content}</div>
	);
}
