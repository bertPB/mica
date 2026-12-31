import { type ReactNode, useRef } from "react";
import { useSlidingPlate } from "../../lib/plate.ts";

export type SegmentedOption<Value extends string | number> = {
	value: Value;
	label: ReactNode;
	/** Hover text, for a cell whose label alone does not say what it points at. */
	title?: string;
};

export type SegmentedControlProps<Value extends string | number> = {
	options: readonly SegmentedOption<Value>[];
	value: Value;
	onChange: (value: Value) => void;
	className?: string;
	disabled?: boolean;
};

export function SegmentedControl<Value extends string | number>({
	options,
	value,
	onChange,
	className,
	disabled = false,
}: SegmentedControlProps<Value>) {
	const root = useRef<HTMLDivElement>(null);
	useSlidingPlate(root, "[data-selected]");
	return (
		<div ref={root} className={className ? `segmented-control ${className}` : "segmented-control"}>
			{options.map((option) => {
				const selected = option.value === value;
				return (
					<button
						key={String(option.value)}
						type="button"
						className="segmented-control__cell"
						data-selected={selected ? "true" : undefined}
						title={option.title}
						aria-pressed={selected}
						disabled={disabled}
						onClick={() => onChange(option.value)}
					>
						{option.label}
					</button>
				);
			})}
		</div>
	);
}
