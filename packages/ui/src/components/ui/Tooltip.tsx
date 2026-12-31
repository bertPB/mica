import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import type * as React from "react";
import { isValidElement, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { touchPrimary } from "../../lib/back-close.ts";
import { motionTransition } from "../../lib/motion.ts";

export type TooltipProps = {
	content: string;
	children: React.ReactNode;
	/**
	 * Where the tooltip goes when both sides fit. The default is below; a control at the
	 * bottom edge of a card asks for above, so the tip opens into the content rather than
	 * colliding with the row beneath it.
	 */
	placement?: "top" | "bottom";
	/** Milliseconds before the tip opens. Bare icon buttons open sooner than labelled ones. */
	delay?: number;
};

type Position = {
	x: number;
	y: number;
	placement: "top" | "bottom";
};

const OPEN_DELAY = 400;
const VIEWPORT_GUTTER = 8;
const OFFSET = 6;

export function Tooltip({
	content,
	children,
	placement: preferred = "bottom",
	delay = OPEN_DELAY,
}: TooltipProps) {
	const triggerRef = useRef<HTMLSpanElement>(null);
	const tooltipRef = useRef<HTMLDivElement>(null);
	const openTimer = useRef<number | undefined>(undefined);
	const closingRef = useRef(false);
	const [visible, setVisible] = useState(false);
	const [closing, setClosing] = useState(false);
	const [position, setPosition] = useState<Position>({ x: 0, y: 0, placement: "bottom" });

	// What the control opened stands where its tip would, and says what it is itself.
	const opened =
		isValidElement<{ "aria-expanded"?: boolean }>(children) &&
		children.props["aria-expanded"] === true;

	const updatePosition = useCallback(() => {
		// The wrapper has no box, so the control inside it is what the tip hangs from.
		const trigger = triggerRef.current?.firstElementChild;
		const tooltip = tooltipRef.current;
		if (!trigger || !tooltip) return;

		const triggerRect = trigger.getBoundingClientRect();
		const tooltipRect = tooltip.getBoundingClientRect();
		const below = triggerRect.bottom + OFFSET;
		const above = triggerRect.top - tooltipRect.height - OFFSET;
		const canPlaceBelow = below + tooltipRect.height <= window.innerHeight - VIEWPORT_GUTTER;
		const canPlaceAbove = above >= VIEWPORT_GUTTER;
		const placement =
			preferred === "top"
				? canPlaceAbove || !canPlaceBelow
					? "top"
					: "bottom"
				: canPlaceBelow || !canPlaceAbove
					? "bottom"
					: "top";
		const y = placement === "bottom" ? below : above;
		const x = Math.min(
			Math.max(triggerRect.left + (triggerRect.width - tooltipRect.width) / 2, VIEWPORT_GUTTER),
			window.innerWidth - tooltipRect.width - VIEWPORT_GUTTER,
		);

		setPosition({ x, y, placement });
	}, [preferred]);

	const clearOpenTimer = useCallback(() => {
		if (openTimer.current !== undefined) window.clearTimeout(openTimer.current);
		openTimer.current = undefined;
	}, []);

	const show = () => {
		// A tap focuses a button too, and there the tip would stay until the next tap.
		if (touchPrimary || opened) return;
		clearOpenTimer();
		closingRef.current = false;
		setClosing(false);
		if (visible) return;
		openTimer.current = window.setTimeout(() => {
			setVisible(true);
			openTimer.current = undefined;
		}, delay);
	};

	const hide = () => {
		clearOpenTimer();
		if (!visible || closingRef.current) return;
		closingRef.current = true;
		setClosing(true);
	};

	const finishClose = useCallback(() => {
		if (!closingRef.current) return;
		closingRef.current = false;
		setVisible(false);
		setClosing(false);
	}, []);

	useEffect(() => clearOpenTimer, [clearOpenTimer]);

	useLayoutEffect(() => {
		if (!opened) return;
		clearOpenTimer();
		closingRef.current = false;
		setVisible(false);
		setClosing(false);
	}, [opened, clearOpenTimer]);

	useLayoutEffect(() => {
		if (!visible) return;
		// Measured in this layout pass so the first painted frame is already in place.
		updatePosition();
		// The words change under the pointer, as "Copy" does to "Copied".
		const size = new ResizeObserver(updatePosition);
		if (tooltipRef.current) size.observe(tooltipRef.current);
		window.addEventListener("resize", updatePosition);
		window.addEventListener("scroll", updatePosition, true);
		return () => {
			size.disconnect();
			window.removeEventListener("resize", updatePosition);
			window.removeEventListener("scroll", updatePosition, true);
		};
	}, [updatePosition, visible]);

	const tooltip =
		(visible || closing) && typeof document !== "undefined"
			? createPortal(
					<AnimatePresence initial={false} onExitComplete={finishClose}>
						{visible && !closing ? (
							<m.div
								key="tooltip"
								ref={tooltipRef}
								className="tooltip"
								data-placement={position.placement}
								style={{ left: `${position.x}px`, top: `${position.y}px` }}
								initial={false}
								animate={{ opacity: 1 }}
								exit={{ opacity: 0 }}
								transition={motionTransition("leave")}
							>
								<span className="tooltip__content">{content}</span>
							</m.div>
						) : null}
					</AnimatePresence>,
					document.body,
				)
			: null;

	return (
		<span
			ref={triggerRef}
			className="tooltip-trigger"
			onMouseEnter={show}
			onMouseLeave={hide}
			onFocus={(event) => {
				if (event.target.matches(":focus-visible")) show();
			}}
			onBlur={hide}
		>
			{children}
			{tooltip}
		</span>
	);
}
