/**
 * Button.
 *
 * Ported from OpenChamber (MIT) — see /NOTICE, though none of its look survives: the
 * design language gives one action per view the accent fill and leaves every other
 * button as a quiet word on the panel. The look lives in `styles/controls.css`, so
 * this only names what a button is. `variant` and `size` reach the CSS as data
 * attributes, which keeps the markup readable in the inspector.
 */
import type * as React from "react";

export type ButtonProps = React.ComponentProps<"button"> & {
	variant?: "commit" | "destroy" | "dismiss" | "outline";
	size?: "xs" | "sm" | "md" | "icon";
};

export function Button({ className, variant = "outline", size = "md", ...props }: ButtonProps) {
	return (
		<button
			className={className ? `btn ${className}` : "btn"}
			data-variant={variant}
			data-size={size}
			{...props}
		/>
	);
}
