import type * as React from "react";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useBackClose } from "../../lib/back-close.ts";
import { useParting } from "../../lib/parting.ts";
import { topLayer } from "../../lib/top-layer.ts";

export type ModalWidth = "confirm" | "delete" | "usage" | "form" | "settings" | "record" | "image";

type OpenModalProps = Omit<React.ComponentPropsWithoutRef<"div">, "children" | "onClick"> & {
	width: ModalWidth;
	onClose: () => void;
	dismissible?: boolean;
	children?: React.ReactNode;
};

export type ModalProps = OpenModalProps & { open?: boolean };

export function Modal({ open = true, ...props }: ModalProps) {
	return open ? <OpenModal {...props} /> : null;
}

function OpenModal({
	width,
	onClose,
	dismissible = true,
	className,
	children,
	...frameProps
}: OpenModalProps) {
	const rootRef = useRef<HTMLDivElement>(null);
	useParting(rootRef, "leave");
	useBackClose(dismissible, onClose);

	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || topLayer() !== rootRef.current) return;
			// Immediate, so the listener of the modal below does not find itself on top.
			event.stopImmediatePropagation();
			if (dismissible) onClose();
		};
		document.addEventListener("keydown", handleKeyDown);
		return () => document.removeEventListener("keydown", handleKeyDown);
	}, [dismissible, onClose]);

	const tree = (
		<div ref={rootRef} className="modal-root">
			<div className="modal-scrim" onClick={dismissible ? onClose : undefined} />
			<div
				{...frameProps}
				className={className ? `modal-frame ${className}` : "modal-frame"}
				data-width={width}
				onClick={(event) => event.stopPropagation()}
			>
				{children}
			</div>
		</div>
	);
	/*
	 * Portalled, because a modal rendered where it is opened inherits that spot's
	 * stacking context: the command palette sat under Active Work, and the usage
	 * sheet under the header's own menu. Server rendering has no body to portal into.
	 */
	return typeof document === "undefined" ? tree : createPortal(tree, document.body);
}
