import type { BrowserDetails, BrowserStep } from "@mica/protocol";
import { useBrowserStore } from "../lib/browser-store.ts";
import { formatDuration } from "../lib/hub-output.ts";

function StepThumbnail({ step, index }: { step: BrowserStep; index: number }) {
	return (
		<span
			className={`browser-result__step${step.error ? " browser-result__step--failed" : ""}`}
			title={step.error ?? step.label}
		>
			<img
				src={
					step.thumbnail?.startsWith("data:")
						? step.thumbnail
						: `data:image/jpeg;base64,${step.thumbnail}`
				}
				alt={`Step ${index + 1}`}
			/>
		</span>
	);
}

/** Keep the row small because the live page belongs in the browser pane. */
export function BrowserResult({ details }: { details: BrowserDetails }) {
	const totalDuration = details.steps.reduce((total, step) => total + step.durationMs, 0);
	const thumbnails = details.steps.flatMap((step, index) =>
		step.thumbnail ? [{ step, index }] : [],
	);
	const failedSteps = details.steps.filter((step) => step.error).length;
	const stepLabel = `${details.steps.length} ${details.steps.length === 1 ? "step" : "steps"}`;

	return (
		<button
			type="button"
			className="browser-result"
			onClick={() => useBrowserStore.getState().requestOpen(details.tabId)}
			aria-label={`Open browser page ${details.title}`}
		>
			<span className="browser-result__summary">
				<strong className="browser-result__title">{details.title}</strong>
				<span className="browser-result__url" title={details.url}>
					{details.url}
				</span>
			</span>
			<span className="browser-result__meta">
				<span>{stepLabel}</span>
				<span>{formatDuration(totalDuration)}</span>
				{failedSteps > 0 ? (
					<span className="browser-result__failure">
						{failedSteps} failed {failedSteps === 1 ? "step" : "steps"}
					</span>
				) : null}
			</span>
			{thumbnails.length > 0 ? (
				<span className="browser-result__thumbnails">
					{thumbnails.map(({ step, index }) => (
						<StepThumbnail key={`${index}:${step.thumbnail}`} step={step} index={index} />
					))}
				</span>
			) : null}
		</button>
	);
}
