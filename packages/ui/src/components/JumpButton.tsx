import { clsx } from "clsx";
import { BehindGlyph } from "./icons.tsx";

/** Back to the end of the transcript, with how much came in since the reader left it. */
export function JumpButton({
	count = 0,
	className,
	onClick,
}: {
	count?: number;
	className?: string;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className={clsx("jump-button", className)}
			aria-label={count > 0 ? `${count} new, jump to live` : "jump to live"}
			onClick={onClick}
		>
			<BehindGlyph size={15} />
			{count > 0 ? <span>{count} new</span> : null}
		</button>
	);
}
