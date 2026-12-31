import type { ThinkingLevel } from "@mica/protocol";
import type { RefObject } from "react";

/**
 * The model a message goes to, and its effort. It opens the model menu.
 *
 * It opens on `click` for touch too. Opening on `pointerup` put the palette under the
 * finger before the tap's click arrived, and that click then picked whatever row it hit.
 */
export function RunLine({
	name,
	fullId,
	effort,
	disabled = false,
	buttonRef,
	onOpen,
}: {
	name: string;
	fullId?: string;
	/** Absent for a model with no scale. */
	effort: ThinkingLevel | undefined;
	disabled?: boolean;
	buttonRef?: RefObject<HTMLButtonElement | null>;
	onOpen: () => void;
}) {
	return (
		<button
			ref={buttonRef}
			type="button"
			className="session-composer__model"
			disabled={disabled}
			title={fullId}
			aria-label={effort ? `Model ${name}, effort ${effort}` : `Model ${name}`}
			onClick={onOpen}
		>
			<span>{name}</span>
			{effort ? <em>{effort}</em> : null}
		</button>
	);
}
