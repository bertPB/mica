import type * as React from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBackClose } from "../../lib/back-close.ts";
import { useParting } from "../../lib/parting.ts";
import { usePhone } from "../../lib/phone.ts";
import { topLayer } from "../../lib/top-layer.ts";
import { Sheet } from "./Sheet.tsx";

export type PopoverPlacement = "bottom-start" | "bottom-end" | "top-start" | "top-end";

export type PopoverProps = {
	open: boolean;
	anchorRef: React.RefObject<HTMLElement | null>;
	onClose: () => void;
	children: React.ReactNode;
	className?: string;
	placement?: PopoverPlacement;
};

type Position = {
	x: number;
	y: number;
	placement: "top" | "bottom";
	/** The middle of the button, which the panel grows out of. */
	origin: string;
};

const OFFSET = 6;
const VIEWPORT_GUTTER = 8;

export function PopoverSection({ label, children }: { label?: string; children: React.ReactNode }) {
	return (
		<section className="popover__section">
			{label ? <div className="popover__section-label">{label}</div> : null}
			{children}
		</section>
	);
}

export function PopoverDivider() {
	return <div className="popover__divider" />;
}

/** On a phone a popover is a bottom sheet: the corner it would open from is out of reach. */
function PopoverRoot({ open, ...props }: PopoverProps) {
	const phone = usePhone();
	if (!phone)
		return open && typeof document !== "undefined" ? <AnchoredPopover {...props} /> : null;
	return (
		<Sheet
			open={open}
			onClose={props.onClose}
			label="Menu"
			className={props.className ? `popover-sheet ${props.className}` : "popover-sheet"}
		>
			{props.children}
		</Sheet>
	);
}

function AnchoredPopover({
	anchorRef,
	onClose,
	children,
	className,
	placement = "bottom-end",
}: Omit<PopoverProps, "open">) {
	const popoverRef = useRef<HTMLDivElement>(null);
	useParting(popoverRef, "leave");
	const [position, setPosition] = useState<Position>({
		x: 0,
		y: 0,
		placement: "bottom",
		origin: "top",
	});

	const updatePosition = useCallback(() => {
		const anchor = anchorRef.current;
		const popover = popoverRef.current;
		if (!anchor || !popover) return;

		const anchorRect = anchor.getBoundingClientRect();
		// Its size in the layout: on screen it may still be growing.
		const { offsetWidth: width, offsetHeight: height } = popover;
		const below = anchorRect.bottom + OFFSET;
		const above = anchorRect.top - height - OFFSET;
		const wantsTop = placement.startsWith("top");
		const canPlaceBelow = below + height <= window.innerHeight - VIEWPORT_GUTTER;
		const canPlaceAbove = above >= VIEWPORT_GUTTER;
		const placeTop = wantsTop ? !canPlaceBelow || canPlaceAbove : !canPlaceBelow && canPlaceAbove;
		const y = placeTop ? above : below;
		const alignedLeft = placement.endsWith("start") ? anchorRect.left : anchorRect.right - width;
		const x = Math.min(
			Math.max(alignedLeft, VIEWPORT_GUTTER),
			window.innerWidth - width - VIEWPORT_GUTTER,
		);

		setPosition({
			x,
			y,
			placement: placeTop ? "top" : "bottom",
			origin: `${anchorRect.left + anchorRect.width / 2 - x}px ${placeTop ? "100%" : "0%"}`,
		});
	}, [anchorRef, placement]);

	useEffect(() => {
		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
			onClose();
		};
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || topLayer() !== popoverRef.current) return;
			event.stopImmediatePropagation();
			onClose();
		};
		document.addEventListener("pointerdown", handlePointerDown, true);
		document.addEventListener("keydown", handleKeyDown);
		return () => {
			document.removeEventListener("pointerdown", handlePointerDown, true);
			document.removeEventListener("keydown", handleKeyDown);
		};
	}, [anchorRef, onClose]);
	useBackClose(true, onClose);

	useLayoutEffect(() => {
		/*
		 * Measure in this layout pass, before the browser paints. Waiting for an
		 * animation frame let the panel show for one frame at the top-left corner
		 * before it jumped to the anchor.
		 */
		updatePosition();
		// A popover whose content changes height (a filtered list) must stay on its anchor.
		const observer = new ResizeObserver(updatePosition);
		if (popoverRef.current) observer.observe(popoverRef.current);
		window.addEventListener("resize", updatePosition);
		window.addEventListener("scroll", updatePosition, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", updatePosition);
			window.removeEventListener("scroll", updatePosition, true);
		};
	}, [updatePosition]);

	return createPortal(
		<div
			ref={popoverRef}
			className={className ? `popover ${className}` : "popover"}
			data-placement={position.placement}
			style={{
				left: `${position.x}px`,
				top: `${position.y}px`,
				transformOrigin: position.origin,
			}}
		>
			{children}
		</div>,
		document.body,
	);
}

export const Popover = Object.assign(PopoverRoot, {
	Section: PopoverSection,
	Divider: PopoverDivider,
});
