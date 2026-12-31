import type { ProtocolError } from "@mica/protocol";
import { useState } from "react";
import { createPortal } from "react-dom";
import type { ExtensionNotice } from "../store.ts";
import { CloseGlyph, DismissGlyph } from "./icons.tsx";

/** How long a timed toast stays up. Errors and grouped output stay until dismissed. */
const LIFETIME_MS = { info: 4000, warning: 8000 } as const;
/** Notices this close together are one answer, such as `/mcp` naming every server. */
const BURST_MS = 250;
const VISIBLE = 4;

export type NoticeGroup = {
	id: string;
	ids: string[];
	level: ExtensionNotice["level"];
	lines: string[];
	count: number;
	at: number;
};

/**
 * Folds the held notices into the toasts they read as: an identical repeat bumps a
 * count, and a burst of lines at one level becomes one expandable toast.
 */
export function groupNotices(notices: readonly ExtensionNotice[]): NoticeGroup[] {
	const groups: NoticeGroup[] = [];
	for (const notice of notices) {
		const last = groups.at(-1);
		if (last && last.level === notice.level) {
			if (last.lines.length === 1 && last.lines[0] === notice.message) {
				last.count += 1;
				last.ids.push(notice.id);
				last.at = notice.at;
				continue;
			}
			if (notice.at - last.at <= BURST_MS) {
				last.lines.push(...notice.message.split("\n"));
				last.ids.push(notice.id);
				last.at = notice.at;
				continue;
			}
		}
		groups.push({
			id: notice.id,
			ids: [notice.id],
			level: notice.level,
			lines: notice.message.split("\n"),
			count: 1,
			at: notice.at,
		});
	}
	return groups;
}

type Toast = {
	key: string;
	level: ExtensionNotice["level"];
	lines: string[];
	count: number;
	dismiss: () => void;
};

export function Toasts({
	notices,
	error,
	onDismissNotices,
	onDismissError,
}: {
	notices: readonly ExtensionNotice[];
	error: ProtocolError | undefined;
	onDismissNotices: (ids: string[]) => void;
	onDismissError: () => void;
}) {
	const [showAll, setShowAll] = useState(false);
	const toasts: Toast[] = groupNotices(notices).map((group) => ({
		key: group.id,
		level: group.level,
		lines: group.lines,
		count: group.count,
		dismiss: () => onDismissNotices(group.ids),
	}));
	if (error) {
		toasts.push({
			key: `error:${error.code}:${error.message}`,
			level: "error",
			lines: [error.message],
			count: 1,
			dismiss: onDismissError,
		});
	}
	if (toasts.length === 0) return null;

	const hidden = showAll ? 0 : Math.max(0, toasts.length - VISIBLE);
	const stack = (
		<div className="toast-stack" data-all={showAll || undefined}>
			{hidden > 0 || showAll ? (
				<button
					type="button"
					className="toast-stack__more"
					onClick={() => setShowAll((value) => !value)}
				>
					{showAll ? "Show fewer" : `${hidden} more`}
				</button>
			) : null}
			{toasts.slice(hidden).map((toast) => (
				<ToastCard key={toast.key} toast={toast} />
			))}
		</div>
	);
	// Inside the shell, a phone pane would cover it.
	return typeof document === "undefined" ? stack : createPortal(stack, document.body);
}

function ToastCard({ toast }: { toast: Toast }) {
	const [leaving, setLeaving] = useState(false);
	const [open, setOpen] = useState(false);
	const grouped = toast.lines.length > 1;
	const lifetime = grouped || toast.level === "error" ? undefined : LIFETIME_MS[toast.level];

	return (
		<article
			className="toast"
			data-level={toast.level}
			data-leaving={leaving || undefined}
			onAnimationEnd={(event) => {
				if (leaving && event.target === event.currentTarget) toast.dismiss();
			}}
		>
			<span className="toast__mark" aria-hidden="true">
				{toast.level === "error" ? (
					<DismissGlyph size={14} />
				) : (
					<span
						className={`status-dot status-dot--${toast.level === "warning" ? "blocked" : "idle"}`}
					/>
				)}
			</span>
			<div className="toast__body">
				<p className="toast__copy">{toast.lines[0]}</p>
				{grouped ? (
					<>
						<button
							type="button"
							className="text-btn toast__expand"
							onClick={() => setOpen((value) => !value)}
						>
							{open ? "Show less" : `${toast.lines.length - 1} more`}
						</button>
						{open ? <pre className="toast__details">{toast.lines.slice(1).join("\n")}</pre> : null}
					</>
				) : null}
			</div>
			{toast.count > 1 ? <span className="toast__count">×{toast.count}</span> : null}
			<button
				type="button"
				className="icon-btn"
				aria-label="Dismiss"
				onClick={() => setLeaving(true)}
			>
				<CloseGlyph />
			</button>
			{lifetime !== undefined ? (
				/*
				 * The span's own animation is the clock: hover pauses it in CSS, and a repeat
				 * remounts it through `key`, which starts the lifetime over.
				 */
				<span
					key={toast.count}
					className="toast__clock"
					style={{ animationDuration: `${lifetime}ms` }}
					onAnimationEnd={() => setLeaving(true)}
				/>
			) : null}
		</article>
	);
}
