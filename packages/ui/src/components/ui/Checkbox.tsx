import type * as React from "react";

export type CheckboxProps = Omit<
	React.ComponentPropsWithoutRef<"input">,
	"type" | "size" | "value"
> & {
	label: React.ReactNode;
	value?: React.ReactNode;
	size?: "default" | "dialog";
};

export function Checkbox({
	label,
	value,
	size = "default",
	className,
	...inputProps
}: CheckboxProps) {
	return (
		<label className="checkbox" data-size={size}>
			<input
				{...inputProps}
				type="checkbox"
				className={className ? `checkbox__input ${className}` : "checkbox__input"}
			/>
			<span className="checkbox__box">
				<svg viewBox="0 0 12 12" aria-hidden="true">
					<path d="m2 6.2 2.4 2.3L10 3" />
				</svg>
			</span>
			<span className="checkbox__label">{label}</span>
			{value !== undefined ? <span className="checkbox__value">{value}</span> : null}
		</label>
	);
}
