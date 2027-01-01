/* A newer mica in the desktop app on Windows: the offer in the title strip and its rows in Settings. */
import { useState } from "react";
import type { LocalProblem } from "../lib/local-server.ts";
import {
	askUpdate,
	runUpdate,
	startUpdate,
	type UpdateState,
	updateQuestion,
	useUpdate,
} from "../lib/update.ts";
import { SettingsRow } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";

export const UPDATE_TITLE = "This app";
export const UPDATE_TERMS = `${UPDATE_TITLE} mica version check for updates download`.toLowerCase();

const offerOf = ({ app, version }: UpdateState): string =>
	app ? `mica ${version} is ready` : "An update for the server on this PC is ready";

/** Every screen of the desktop app has the title strip, so the question stands here for all of them. */
export function UpdateOffer() {
	const update = useUpdate((state) => state.update);
	const asking = useUpdate((state) => state.asking);
	const question = asking ? updateQuestion(asking) : null;
	return (
		<>
			{update?.phase === "ready" && !update.failed ? (
				<div className="desktop-header__update" data-tauri-drag-region>
					<span>{offerOf(update)}</span>
					<UpdateButton size="xs" />
				</div>
			) : null}
			{asking && question ? (
				<ConfirmDialog
					title="Update mica now?"
					label={question.label}
					action="Update"
					busyAction="Updating…"
					onConfirm={() => runUpdate(asking)}
					onClose={() => useUpdate.setState({ asking: null })}
				>
					{question.details.map((detail) => (
						<p key={detail}>{detail}</p>
					))}
				</ConfirmDialog>
			) : null}
		</>
	);
}

function UpdateButton({ size }: { size: "xs" | "sm" }) {
	const [busy, setBusy] = useState(false);
	return (
		<Button
			variant="outline"
			size={size}
			disabled={busy}
			onClick={() => {
				setBusy(true);
				void startUpdate("update")
					.catch(() => askUpdate("check"))
					.catch(() => undefined)
					.finally(() => setBusy(false));
			}}
		>
			Update
		</Button>
	);
}

function downloadProblem({ code, title, message }: LocalProblem): string {
	switch (code) {
		case "offline":
			return "There is no internet connection.";
		case "disk_full":
			return `${title}.`;
		case "download_damaged":
			return "The file was damaged and has been deleted. A virus scanner or a company network may be changing it.";
		default:
			return message || title;
	}
}

/** What there is to update, and what stands in its way. */
export function UpdateRow() {
	const update = useUpdate((state) => state.update);
	if (!update) return null;
	const { app, done, looking, phase, problem, server, total, version } = update;
	if (phase === "ready")
		return (
			<SettingsRow label={offerOf(update)}>
				<UpdateButton size="sm" />
			</SettingsRow>
		);
	if (problem && !looking)
		return (
			<SettingsRow label="Looking for an update failed" help={downloadProblem(problem)}>
				{app && server ? (
					<Button
						variant="outline"
						size="sm"
						onClick={() => void startUpdate("update-app").catch(() => undefined)}
					>
						Update the app only
					</Button>
				) : null}
				<CheckButton label="Try again" />
			</SettingsRow>
		);
	if (phase === "waiting")
		return (
			<SettingsRow
				label={
					app ? `mica ${version} is available` : "There is an update for the server on this PC"
				}
				help="This connection is metered."
			>
				<Button
					variant="outline"
					size="sm"
					disabled={looking}
					onClick={() => void askUpdate("download").catch(() => undefined)}
				>
					Download
				</Button>
			</SettingsRow>
		);
	if (phase !== "downloading") return null;
	return (
		<SettingsRow label={app ? `Downloading mica ${version}` : "Downloading the new server"}>
			{total > 0 ? (
				<span className="settings-row__amount">
					{Math.round(done / 1e6)} of {Math.round(total / 1e6)} MB
				</span>
			) : null}
		</SettingsRow>
	);
}

function CheckButton({ label }: { label: string }) {
	const looking = useUpdate((state) => state.update?.looking);
	return (
		<Button
			variant="outline"
			size="sm"
			disabled={looking}
			onClick={() => void askUpdate("check").catch(() => undefined)}
		>
			{looking ? "Checking…" : label}
		</Button>
	);
}

export function UpdateRows() {
	const update = useUpdate((state) => state.update);
	if (!update) return null;
	const { looking, own, phase } = update;
	const problem = update.problem && !looking;
	const settled = phase === "current" || phase === "unknown";
	return (
		<>
			<SettingsRow
				label={`Version ${own}`}
				help={phase === "current" && !problem ? "This is the newest version." : undefined}
			>
				{settled && !problem ? <CheckButton label="Check for updates" /> : null}
			</SettingsRow>
			<UpdateRow />
		</>
	);
}
