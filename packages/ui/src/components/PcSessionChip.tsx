/*
 * The header chip of a session whose tools run on a paired PC: which PC, and whether the
 * agent can reach it. Its popover is where access is revoked; on a phone it is a sheet.
 */

import { type ExecutionTarget, projectPcKey } from "@mica/protocol";
import { clsx } from "clsx";
import { useRef, useState } from "react";
import { PC_STATE_LABEL, pcSessionState, revokeDetail } from "../lib/pc.ts";
import { projectOf } from "../lib/projects.ts";
import { useStore } from "../store.ts";
import { PcGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { Popover } from "./ui/Popover.tsx";

export function PcSessionChip({
	sessionId,
	target,
}: {
	sessionId: string;
	target: ExecutionTarget;
}) {
	const host = useStore((state) =>
		state.pcHosts.find((candidate) => candidate.deviceId === target.deviceId),
	);
	const hosts = useStore((state) => state.pcHosts);
	const projectId = useStore((state) => projectOf(state.projects, sessionId)?.project.id);
	const accessKey = projectId ? projectPcKey(projectId, target.deviceId) : sessionId;
	const access = useStore((state) => state.pcAccess[accessKey]);
	const revokePcAccess = useStore((state) => state.revokePcAccess);
	const [open, setOpen] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const anchorRef = useRef<HTMLButtonElement>(null);
	const state = pcSessionState(target, hosts, access);
	const { dot, word } = PC_STATE_LABEL[state];
	// A PC that can be reached is the normal case; the chip only speaks up when it cannot.
	const flagged = state !== "none" && state !== "connected";

	const close = (): void => {
		setOpen(false);
		setConfirming(false);
		setError(null);
	};
	const revoke = (): void => {
		setBusy(true);
		setError(null);
		void revokePcAccess(sessionId)
			.then(close)
			.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
			.finally(() => setBusy(false));
	};

	return (
		<>
			<button
				ref={anchorRef}
				type="button"
				className="pc-chip"
				data-state={state}
				aria-expanded={open}
				aria-label={word ? `${target.deviceName}, ${word}` : target.deviceName}
				onClick={() => (open ? close() : setOpen(true))}
			>
				<PcGlyph />
				<span className="pc-chip__name">{target.deviceName}</span>
				{flagged ? <span className={clsx("status-dot", dot)} aria-hidden="true" /> : null}
				{flagged ? <span className="pc-chip__state">{word}</span> : null}
			</button>
			<Popover open={open} anchorRef={anchorRef} onClose={close} className="pc-popover">
				{confirming ? (
					<>
						<div className="pc-popover__head">
							<span className="pc-popover__title">Revoke access to {target.deviceName}?</span>
						</div>
						<p className="pc-popover__text">{revokeDetail(projectId !== undefined)}</p>
					</>
				) : (
					<>
						<div className="pc-popover__head">
							<span className="pc-popover__title">{target.deviceName}</span>
							<span className="pc-popover__state">
								<span className={clsx("status-dot", dot)} aria-hidden="true" />
								{word}
							</span>
						</div>
						<dl className="pc-popover__facts">
							{host ? (
								<>
									<dt>Runs as</dt>
									<dd>{host.account}</dd>
								</>
							) : null}
							<dt>Folder</dt>
							<dd>{target.cwd}</dd>
						</dl>
					</>
				)}
				{error ? <p className="pc-popover__error">{error}</p> : null}
				{confirming ? (
					<div className="pc-popover__foot">
						<Button variant="dismiss" size="sm" onClick={() => setConfirming(false)}>
							Cancel
						</Button>
						<Button variant="destroy" size="sm" disabled={busy} onClick={revoke}>
							Revoke
						</Button>
					</div>
				) : state === "connected" || (state === "offline" && access === "granted") ? (
					<div className="pc-popover__foot">
						<Button variant="destroy" size="sm" onClick={() => setConfirming(true)}>
							Revoke access
						</Button>
					</div>
				) : access === "waiting" ? (
					<div className="pc-popover__foot">
						<Button variant="dismiss" size="sm" disabled={busy} onClick={revoke}>
							Cancel request
						</Button>
					</div>
				) : null}
			</Popover>
		</>
	);
}
