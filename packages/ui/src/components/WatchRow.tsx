import type { GitHubWatch } from "@mica/protocol";
import { useState } from "react";
import { describeWatch } from "../lib/active-work.ts";
import { useServicesStore } from "../lib/services-store.ts";
import type { SubagentRunState } from "../lib/subagent-runs.ts";
import { useStore } from "../store.ts";
import { ActiveWorkRow, RowControl } from "./ActiveWorkRow.tsx";
import { HelperMark } from "./HelperRow.tsx";
import { DismissGlyph, StopGlyph } from "./icons.tsx";
import { MachinePlace } from "./MachinePlace.tsx";

/** The mark a status shares with a helper, and the word for it where the mark is not enough. */
const WATCH_STATUS: Record<
	GitHubWatch["status"],
	{ mark: SubagentRunState | "unavailable"; word?: string }
> = {
	pending: { mark: "running" },
	passed: { mark: "completed" },
	failed: { mark: "error" },
	timed_out: { mark: "error", word: "Timed out" },
	unavailable: { mark: "error", word: "Unavailable" },
	cancelled: { mark: "unavailable", word: "Cancelled" },
	neutral: { mark: "unavailable", word: "Neutral" },
	superseded: { mark: "unavailable", word: "Superseded" },
	stopped: { mark: "stopped" },
};

export function watchFailed(watch: Pick<GitHubWatch, "status">): boolean {
	return WATCH_STATUS[watch.status].mark === "error";
}

/** CI, a command or a background job the agent is waiting for. */
export function WatchRow({
	sessionId,
	watch,
	now,
	onOpenJob,
	onDismiss,
}: {
	sessionId: string;
	watch: GitHubWatch;
	now: number;
	onOpenJob: (serviceId: string) => void;
	onDismiss: () => void;
}) {
	const client = useStore((state) => state.client);
	const revision = useStore((state) => state.connectionRevision);
	const status = useStore((state) => state.status);
	const [busy, setBusy] = useState(false);
	const [watchError, setError] = useState("");
	const jobError = useServicesStore((state) => state.actionErrors[watch.id]);
	const jobListed = useServicesStore((state) => watch.id in state.services);
	const pcName = useServicesStore((state) => state.services[watch.id]?.pc?.deviceName);
	const error = watch.job ? jobError : watchError;
	const { live, activity, elapsedMs } = describeWatch(watch, now);
	async function stop() {
		if (!client || busy || status !== "open") return;
		setBusy(true);
		if (watch.job) {
			await useServicesStore.getState().stop(watch.id, sessionId);
			setBusy(false);
			return;
		}
		setError("");
		const before = useStore.getState().githubWatches[sessionId];
		try {
			const { watches } = await client.send<{ watches: GitHubWatch[] }>({
				command: "githubStopWatch",
				sessionId,
				watchId: watch.id,
			});
			useStore.setState((state) =>
				state.client === client &&
				state.connectionRevision === revision &&
				state.githubWatches[sessionId] === before
					? { githubWatches: { ...state.githubWatches, [sessionId]: watches } }
					: state,
			);
			const updated = watches.find((item) => item.id === watch.id);
			if (updated?.delivery === "started" && updated.status !== "stopped") {
				setError("The follow-up already started and can’t be stopped.");
			} else if (updated && updated.status !== "stopped" && updated.delivery !== "stopping") {
				setError("This watch could not be stopped.");
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	}
	const { mark, word } = WATCH_STATUS[watch.status];
	return (
		<div>
			<ActiveWorkRow
				glyph={<HelperMark state={mark} />}
				label={
					watch.url ? (
						<a href={watch.url} target="_blank" rel="noreferrer">
							{watch.label}
						</a>
					) : (
						watch.label
					)
				}
				tone={watchFailed(watch) ? "failed" : undefined}
				state={word}
				elapsedMs={elapsedMs}
				onOpen={watch.job && jobListed ? () => onOpenJob(watch.id) : undefined}
				control={
					live ? (
						<RowControl
							label={watch.job ? "Stop job" : "Stop watching"}
							disabled={busy || status !== "open"}
							onClick={() => void stop()}
						>
							<StopGlyph />
						</RowControl>
					) : (
						<RowControl quiet label={`Dismiss ${watch.label}`} onClick={onDismiss}>
							<DismissGlyph />
						</RowControl>
					)
				}
			>
				{pcName ? (
					<>
						<MachinePlace name={pcName} /> {activity}
					</>
				) : (
					activity
				)}
			</ActiveWorkRow>
			{error ? <p className="active-work__error">{error}</p> : null}
		</div>
	);
}
