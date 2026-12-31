import { hashlinePaths, parseDiff } from "@mica/protocol";
import { clsx } from "clsx";
import * as m from "motion/react-m";
import { useEffect, useState } from "react";
import { motionTransition } from "../lib/motion.ts";
import type { PendingApproval } from "../lib/timeline.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { DiffView } from "./DiffView.tsx";
import { Button } from "./ui/button.tsx";

/**
 * Describe what a tool is about to do, in the terms that matter for deciding.
 *
 * For `bash` that is the command; for `edit` the files, which live inside the
 * hashline patch rather than in a `path` argument.
 */
function describe(toolName: string, input: unknown): { text?: string; asShell?: boolean } {
	if (!input || typeof input !== "object") return {};
	const record = input as Record<string, unknown>;

	const str = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const value = record[key];
			if (typeof value === "string" && value.length > 0) return value;
		}
		return undefined;
	};

	switch (toolName) {
		case "bash":
			return { text: str("command", "cmd"), asShell: true };
		case "write":
		case "read":
			return { text: str("path", "file_path", "filePath") };
		case "edit": {
			const direct = str("path", "file_path", "filePath");
			if (direct) return { text: direct };
			const patch = str("input", "_input", "patch");
			const paths = patch ? hashlinePaths(patch) : [];
			return paths.length > 0 ? { text: paths.join(", ") } : {};
		}
		default:
			return {};
	}
}

function editPayload(input: unknown): { diff: string; fallbackPath?: string } | null {
	const candidate =
		typeof input === "string"
			? input
			: input && typeof input === "object"
				? ["input", "_input", "patch", "diff"]
						.map((key) => (input as Record<string, unknown>)[key])
						.find((value): value is string => typeof value === "string" && value.trim().length > 0)
				: undefined;
	if (!candidate) return null;
	const fallbackPath = hashlinePaths(candidate)[0];
	if (parseDiff(candidate, fallbackPath).length === 0) return null;
	return fallbackPath ? { diff: candidate, fallbackPath } : { diff: candidate };
}

function secondsLeft(expiresAt: number): number {
	return Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
}

/**
 * A tool call waiting on a decision.
 *
 * The agent is genuinely blocked while this is on screen — omp's `tool_call` hook
 * awaits the answer — so the countdown is real, and running out denies the call.
 */
export function ApprovalCard({
	approval,
	onResolve,
}: {
	approval: PendingApproval;
	onResolve: (approvalId: string, allow: boolean, remember?: boolean) => void;
}) {
	const [remaining, setRemaining] = useState(() => secondsLeft(approval.expiresAt));
	const [submitted, setSubmitted] = useState(false);

	useEffect(() => {
		const timer = setInterval(() => setRemaining(secondsLeft(approval.expiresAt)), 1_000);
		return () => clearInterval(timer);
	}, [approval.expiresAt]);

	const { text, asShell } = describe(approval.toolName, approval.input);
	const effectiveCommand =
		approval.toolName === "bash" &&
		approval.input &&
		typeof approval.input === "object" &&
		"effectiveCommand" in approval.input &&
		typeof approval.input.effectiveCommand === "string"
			? approval.input.effectiveCommand
			: undefined;
	const edit = approval.preview
		? approval.preview.diff
			? { diff: approval.preview.diff, fallbackPath: text }
			: null
		: approval.toolName === "edit"
			? editPayload(approval.input)
			: null;
	const expired = remaining === 0 && !submitted;
	const denying = remaining > 0 && remaining <= 3 && !submitted;

	const decide = (allow: boolean, remember = false) => {
		if (submitted) return;
		setSubmitted(true);
		onResolve(approval.approvalId, allow, remember);
	};

	return (
		<m.section
			className={clsx("approval-card", submitted && "approval-card--submitted")}
			data-approval-id={approval.approvalId}
			role="alert"
			aria-live="assertive"
			initial={{ y: 8 }}
			animate={{ y: 0 }}
			transition={typeof document !== "undefined" ? motionTransition("move") : undefined}
		>
			<div className="approval-card__head">
				<span className="approval-card__title">Approval needed</span>
				<span className="approval-card__tool">{approval.toolName}</span>
				{submitted ? null : (
					<span
						className={clsx(
							"approval-card__countdown",
							denying && "approval-card__countdown--denying",
						)}
					>
						{expired ? "Expired" : `Denies in ${remaining}s`}
					</span>
				)}
			</div>

			{approval.preview?.status === "unavailable" ? (
				<p className="approval-card__unavailable">Preview unavailable. {approval.preview.reason}</p>
			) : null}
			{approval.preview?.status === "truncated" ? (
				<p className="approval-card__unavailable">Preview truncated. {approval.preview.reason}</p>
			) : null}
			{edit ? <DiffView diff={edit.diff} fallbackPath={edit.fallbackPath} /> : null}
			{!edit && text && asShell ? <CodeBlock code={text} lang="bash" /> : null}
			{effectiveCommand && effectiveCommand !== text ? (
				<>
					<p className="approval-card__unavailable">Will run as</p>
					<CodeBlock code={effectiveCommand} lang="bash" />
				</>
			) : null}
			{!edit && text && !asShell ? <p className="approval-card__reference">{text}</p> : null}

			{!edit && !text && approval.input !== undefined ? (
				<pre className="approval-card__payload">{JSON.stringify(approval.input, null, 2)}</pre>
			) : null}
			{!edit && !text && approval.input === undefined ? (
				<p className="approval-card__unavailable">Payload unavailable.</p>
			) : null}

			<div className="approval-card__actions">
				<Button
					size="sm"
					variant="commit"
					onClick={() => decide(true)}
					disabled={submitted || expired}
				>
					Allow
				</Button>
				<Button
					size="sm"
					variant="outline"
					onClick={() => decide(true, true)}
					disabled={submitted || expired}
				>
					Allow, stop asking for this
				</Button>
				<Button
					size="sm"
					variant="outline"
					className="approval-card__deny"
					onClick={() => decide(false)}
					disabled={submitted}
				>
					Deny
				</Button>
			</div>
		</m.section>
	);
}
