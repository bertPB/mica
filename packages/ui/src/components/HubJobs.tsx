import { clsx } from "clsx";
import {
	formatDuration,
	type HubJob,
	type HubJobsDetails,
	unwrapTaskResult,
} from "../lib/hub-output.ts";
import type { SubagentRunState } from "../lib/subagent-runs.ts";
import { AgentAnswerText } from "./AgentAnswer.tsx";
import { HelperMark } from "./HelperRow.tsx";

const STATUS_MARK: Record<string, SubagentRunState> = {
	completed: "completed",
	failed: "error",
	cancelled: "stopped",
	running: "running",
};

/** Finished jobs first, so a wait that settled something leads with the news. */
const STATUS_ORDER: Record<string, number> = { failed: 0, cancelled: 1, completed: 2, running: 3 };

function JobRow({ job }: { job: HubJob }) {
	// The label repeats the id in the common case, so it is only shown when it says
	// something the id does not.
	const label = job.label && job.label !== job.id ? job.label : undefined;
	const body =
		job.errorText?.trim() || (job.resultText ? unwrapTaskResult(job.resultText).trim() : "");

	return (
		<li className={clsx("hub-job", job.errorText?.trim() && "hub-job--error")}>
			<div className="hub-job__header">
				<HelperMark state={STATUS_MARK[job.status] ?? "unavailable"} />
				<span className="hub-job__id">{job.id}</span>
				{label ? <span className="hub-job__label">{label}</span> : null}
				{job.durationMs !== undefined && job.durationMs > 0 ? (
					<span className="hub-job__elapsed">{formatDuration(job.durationMs)}</span>
				) : null}
			</div>
			{body ? <AgentAnswerText text={body} /> : null}
		</li>
	);
}

/**
 * What a `hub` call found out about the work running in the background.
 *
 * Built from the structured snapshot omp returns beside the text, not from the text,
 * so nothing here depends on reading a report meant for a model. The one piece that
 * is still text — a finished helper's answer — is unwrapped from its envelope by
 * `unwrapTaskResult`.
 */
export function HubJobs({ details }: { details: HubJobsDetails }) {
	const jobs = [...details.jobs].sort(
		(a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9),
	);

	return (
		<div className="hub-jobs">
			{jobs.length > 0 ? (
				<ul className="hub-jobs__list">
					{jobs.map((job) => (
						<JobRow key={job.id} job={job} />
					))}
				</ul>
			) : null}

			{details.cancelled.length > 0 ? (
				<ul className="hub-jobs__list">
					{details.cancelled.map((entry) => (
						<li key={entry.id} className="hub-job__header">
							<span className="hub-job__id">{entry.id}</span>
							<span className="hub-job__label">{entry.status}</span>
						</li>
					))}
				</ul>
			) : null}

			{/*
			 * Helpers running without a job row of their own — woken by a message, or
			 * started by another agent. Named separately so the list does not read as
			 * the complete picture when it is not.
			 */}
			{details.agents.length > 0 ? (
				<div>
					<p className="hub-jobs__agents-label">Also running</p>
					<ul className="hub-jobs__list">
						{details.agents.map((agent) => (
							<li key={agent.id} className="hub-job__header">
								<span className="hub-job__id">{agent.id}</span>
								{agent.activity ? <span className="hub-job__label">{agent.activity}</span> : null}
								{agent.ageMs !== undefined ? (
									<span className="hub-job__elapsed">{formatDuration(agent.ageMs)}</span>
								) : null}
							</li>
						))}
					</ul>
				</div>
			) : null}
		</div>
	);
}
