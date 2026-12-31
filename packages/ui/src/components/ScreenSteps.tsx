import { Fragment } from "react";
import type { ScreenStep } from "../lib/screen-output.ts";

export function ScreenSteps({ steps }: { steps: readonly ScreenStep[] }) {
	return (
		<dl className="screen-steps">
			{steps.map(({ verb, target }, index) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: the steps of a call never change places.
				<Fragment key={index}>
					<dt>{verb}</dt>
					<dd>{target}</dd>
				</Fragment>
			))}
		</dl>
	);
}
