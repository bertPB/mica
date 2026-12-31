import { type ReactNode, useState } from "react";
import { useTranscriptDisclosure } from "../lib/transcript-disclosure.ts";

/** Lines shown before the rest waits behind "Show all". */
const PREVIEW_LINES = 8;

/**
 * Text a tool produced.
 *
 * Shown as-is rather than as markdown: a tool's output can be JSON, a traceback, a
 * table or plain prose, and there is no way to tell which, so formatting it would
 * garble as often as it helped. Long output shows its first lines rather than hiding
 * behind a second toggle, so opening a step is enough to read what it returned.
 */
export function Output({
	text,
	action,
	disclosureKey,
}: {
	text: string;
	action?: ReactNode;
	/** Keeps "Show all" across remounts of a virtualized transcript. */
	disclosureKey?: string;
}) {
	const [saved, save] = useTranscriptDisclosure(`output:${disclosureKey}`);
	const [local, setLocal] = useState(false);
	const all = (disclosureKey !== undefined && saved) || local;
	const lines = text.replace(/\n$/, "").split("\n");
	const clamped = !all && lines.length > PREVIEW_LINES;

	return (
		<div className="machinery-output__wrap">
			<pre className={clamped ? "machinery-output machinery-output--clamped" : "machinery-output"}>
				{clamped ? lines.slice(0, PREVIEW_LINES).join("\n") : text}
			</pre>
			{clamped || action ? (
				<div className="machinery-output__foot">
					{clamped ? (
						<button
							type="button"
							className="machinery-output__more"
							aria-expanded={false}
							onClick={() => {
								setLocal(true);
								if (disclosureKey !== undefined) save(true);
							}}
						>
							Show all {lines.length.toLocaleString()} lines
						</button>
					) : (
						<span />
					)}
					{action}
				</div>
			) : null}
		</div>
	);
}
