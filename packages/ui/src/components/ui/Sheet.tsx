import clsx from "clsx";
import type * as React from "react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useBackClose } from "../../lib/back-close.ts";
import { useParting } from "../../lib/parting.ts";
import { topLayer } from "../../lib/top-layer.ts";

/*
 * A phone's menu: a panel that rises from the bottom edge, in reach of the thumb, over
 * a scrim. It is closed by the scrim, by Escape, by the back gesture, or by dragging
 * the handle down, the way a native sheet answers.
 */

/* A drag past this, or a flick, closes the sheet; anything less springs back. */
const DISMISS_DISTANCE = 96;
const DISMISS_VELOCITY = 0.6;

export type SheetProps = {
	open: boolean;
	onClose: () => void;
	title?: React.ReactNode;
	/** Names the sheet when it has no visible title. */
	label?: string;
	/** Full height, for a sheet whose list scrolls inside it. */
	tall?: boolean;
	className?: string;
	/** Keys pressed anywhere in the sheet, the panel itself included. */
	onKeyDown?: React.KeyboardEventHandler<HTMLDivElement>;
	children?: React.ReactNode;
};

export function Sheet({ open, ...props }: SheetProps) {
	return open && typeof document !== "undefined" ? <OpenSheet {...props} /> : null;
}

function OpenSheet({
	onClose,
	title,
	label,
	tall = false,
	className,
	onKeyDown,
	children,
}: Omit<SheetProps, "open">) {
	const rootRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const scrimRef = useRef<HTMLDivElement>(null);
	const drag = useRef<{ id: number; y: number; t: number; dy: number; v: number } | null>(null);
	/*
	 * A sheet opened by a long press appears under the finger, and lifting it sends the
	 * click to the scrim. Only a press that began on the scrim closes the sheet.
	 */
	const scrimPressed = useRef(false);
	// Callers pass a fresh `onClose` each render; a field typed into must not lose focus to it.
	const closeRef = useRef(onClose);
	closeRef.current = onClose;

	const settle = (dy: number) => {
		const panel = panelRef.current;
		const scrim = scrimRef.current;
		if (!panel) return;
		panel.style.transition = dy === 0 ? "" : "none";
		panel.style.transform = dy === 0 ? "" : `translateY(${dy}px)`;
		if (scrim) {
			scrim.style.transition = dy === 0 ? "" : "none";
			scrim.style.opacity = dy === 0 ? "" : String(Math.max(0, 1 - dy / panel.offsetHeight));
		}
	};

	useParting(rootRef, "slide");
	useBackClose(true, onClose);

	useEffect(() => {
		const panel = panelRef.current;
		if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true });
		/*
		 * Captured on the window, so the sheet answers before the drawer's and the pane's
		 * Escape listeners on the document: it is the layer above them. Once, like a modal.
		 */
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || topLayer() !== rootRef.current) return;
			event.stopImmediatePropagation();
			event.preventDefault();
			closeRef.current();
		};
		window.addEventListener("keydown", handleKeyDown, true);
		return () => window.removeEventListener("keydown", handleKeyDown, true);
	}, []);

	const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		drag.current = { id: event.pointerId, y: event.clientY, t: event.timeStamp, dy: 0, v: 0 };
		event.currentTarget.setPointerCapture(event.pointerId);
	};
	const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
		const state = drag.current;
		if (!state || state.id !== event.pointerId) return;
		const raw = event.clientY - state.y;
		// Upward drags meet resistance; the sheet is already as high as it goes.
		const dy = raw < 0 ? raw / 6 : raw;
		const dt = Math.max(1, event.timeStamp - state.t);
		state.v = (dy - state.dy) / dt;
		state.dy = dy;
		state.t = event.timeStamp;
		settle(dy);
	};
	const onPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
		const state = drag.current;
		if (!state || state.id !== event.pointerId) return;
		drag.current = null;
		// The way back starts where the finger let go, and so does the way out.
		settle(0);
		if (state.dy > DISMISS_DISTANCE || (state.dy > 12 && state.v > DISMISS_VELOCITY)) onClose();
	};

	return createPortal(
		<div ref={rootRef} className="sheet-root">
			<div
				ref={scrimRef}
				className="sheet-scrim"
				onPointerDown={() => {
					scrimPressed.current = true;
				}}
				onClick={() => {
					if (scrimPressed.current) onClose();
					scrimPressed.current = false;
				}}
				aria-hidden="true"
			/>
			<div
				ref={panelRef}
				className={clsx("bottom-sheet", tall && "bottom-sheet--tall", className)}
				role="dialog"
				aria-modal="true"
				aria-label={typeof title === "string" ? title : label}
				tabIndex={-1}
				onKeyDown={onKeyDown}
			>
				<div
					className="bottom-sheet__head"
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={onPointerEnd}
					onPointerCancel={onPointerEnd}
				>
					<div className="bottom-sheet__grab" aria-hidden="true" />
					{title ? (
						<div className="bottom-sheet__title">
							<strong>{title}</strong>
						</div>
					) : null}
				</div>
				<div className="bottom-sheet__body">{children}</div>
			</div>
		</div>,
		document.body,
	);
}

/** A row in a sheet: a glyph, a label, and what sits at the end of it. */
export function SheetRow({
	icon,
	children,
	onClick,
	disabled,
	destructive = false,
	checked,
	trailing,
	title,
}: {
	icon?: React.ReactNode;
	children: React.ReactNode;
	onClick?: () => void;
	disabled?: boolean;
	destructive?: boolean;
	/** Makes the row a switch. */
	checked?: boolean;
	trailing?: React.ReactNode;
	title?: string;
}) {
	return (
		<button
			type="button"
			className="sheet-row"
			data-tone={destructive ? "destructive" : undefined}
			role={checked === undefined ? undefined : "switch"}
			aria-checked={checked}
			disabled={disabled}
			title={title}
			onClick={onClick}
		>
			{icon}
			<span className="sheet-row__label">{children}</span>
			{checked === undefined ? trailing : <span className="sheet-switch" aria-hidden="true" />}
		</button>
	);
}

export function SheetSeparator() {
	return <div className="sheet-separator" />;
}
