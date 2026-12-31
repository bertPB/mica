/** An on/off control. The look lives in `styles/controls.css`. */
export type SwitchProps = {
	checked: boolean;
	onChange: (checked: boolean) => void;
	label?: string;
	disabled?: boolean;
	className?: string;
};

export function Switch({ checked, onChange, label, disabled, className }: SwitchProps) {
	return (
		<button
			type="button"
			role="switch"
			className={className ? `switch ${className}` : "switch"}
			aria-checked={checked}
			aria-label={label}
			disabled={disabled}
			onClick={() => onChange(!checked)}
		/>
	);
}
