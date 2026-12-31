import { EFFORT_MARK_SQUARES } from "../../lib/effort-mark.ts";

/**
 * Four squares, filled left to right, with the step just reached in the accent. A fixed
 * count rather than one per advertised level, so the same mark means the same share of the
 * scale on every model.
 */
export function EffortMark({ fill }: { fill: number }) {
	return (
		<span className="effort-mark" aria-hidden="true">
			{Array.from({ length: EFFORT_MARK_SQUARES }, (_, index) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: position is the identity
					key={index}
					className="effort-mark__square"
					data-filled={index < fill}
					data-lead={index === fill - 1}
				/>
			))}
		</span>
	);
}
