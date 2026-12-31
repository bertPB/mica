import type { ReactNode } from "react";

/** Something about the whole view, on screen for as long as it holds. */
export function Banner({
	mark,
	action,
	children,
}: {
	mark: "ambient" | "blocked" | "failed" | "idle";
	action?: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="banner" role="status" aria-live="polite">
			<span className={`status-dot status-dot--${mark}`} aria-hidden="true" />
			<p className="banner__copy">{children}</p>
			{action}
		</div>
	);
}
