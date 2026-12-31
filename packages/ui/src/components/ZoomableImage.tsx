import type * as React from "react";
import { useState } from "react";
import { Modal } from "./ui/Modal.tsx";

type Props = {
	src: string;
	alt: string;
	className?: string;
	children?: React.ReactNode;
};

/** An image that opens at full size in a viewer. `children` replaces the inline picture. */
export function ZoomableImage({ src, alt, className, children }: Props) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<button type="button" className="zoomable-image" onClick={() => setOpen(true)}>
				{children ?? <img src={src} alt={alt} className={className} />}
			</button>
			<Modal
				width="image"
				open={open}
				onClose={() => setOpen(false)}
				className="image-viewer"
				role="dialog"
				aria-modal="true"
				aria-label={alt}
			>
				<img src={src} alt={alt} className="image-viewer__image" />
			</Modal>
		</>
	);
}
