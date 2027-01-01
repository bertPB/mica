/* While mica is being updated, and what there is to say when that failed. */
import { useState } from "react";
import { askLocal } from "../lib/local-server.ts";
import { openPage } from "../lib/open-in-browser.ts";
import { askUpdate, startUpdate, type UpdateState } from "../lib/update.ts";
import { CheckGlyph } from "./icons.tsx";
import {
	DAMAGED_HELP,
	ProblemLog,
	ReportButton,
	SetupScreen,
	StepMeter,
	StepRow,
} from "./LocalSetup.tsx";
import { Button } from "./ui/button.tsx";

const RELEASE = "https://github.com/bertPB/mica/releases/latest";

const STEPS = {
	downloading: "Download the app",
	server: "Update the server on this PC",
	app: "Update the app",
};
type Step = keyof typeof STEPS;

const running = <span className="status-dot status-dot--ambient" />;

export function UpdatingScreen({ update }: { update: UpdateState }) {
	const { app, done, phase, server, total } = update;
	if (phase === "back")
		return (
			<SetupScreen title="The update failed">
				<div className="local-setup__steps">
					<StepRow now mark={running}>
						<span>Going back</span>
					</StepRow>
				</div>
			</SetupScreen>
		);
	const shown: Record<Step, boolean> = { downloading: phase === "downloading", server, app };
	const steps = (Object.keys(STEPS) as Step[]).filter((step) => shown[step]);
	const at = steps.indexOf(phase as Step);
	return (
		<SetupScreen title={app ? "Updating mica" : "Updating the server"}>
			<div className="local-setup__steps">
				{steps.map((step, index) => (
					<StepRow
						key={step}
						now={index === at}
						mark={
							index < at ? (
								<CheckGlyph />
							) : index === at ? (
								running
							) : (
								<span className="status-dot status-dot--idle" />
							)
						}
					>
						<span>{STEPS[step]}</span>
						{step === "downloading" && total > 0 ? <StepMeter done={done} total={total} /> : null}
					</StepRow>
				))}
			</div>
		</SetupScreen>
	);
}

/** What happened and what helps. Anything else shows what the program said. */
const HELP: Record<string, string> = {
	offline: "There is no internet connection.",
	download_damaged: DAMAGED_HELP,
	bundle_damaged: DAMAGED_HELP,
	interrupted: "It was cut off before the end.",
	in_use: "A program of mica did not end. Restarting this PC ends it.",
	update_rolled_back: "The new server did not start.",
	base_unsupported:
		"This version of mica cannot update the server on this PC. Update the app first.",
	install_failed:
		"The installer did not finish. A virus scanner may have stopped it. You can also download it and run it yourself.",
};
const NEEDS_NO_LOG = ["offline", "download_damaged", "bundle_damaged", "interrupted", "disk_full"];

export function UpdateFailedScreen({ update }: { update: UpdateState }) {
	const [error, setError] = useState<string | null>(null);
	const { failed, looking, own, phase } = update;
	if (!failed) return null;
	const { problem, version, works } = failed;
	const { code, message, title } = problem;
	const heading = `The update to ${version} failed`;
	const help = code === "disk_full" ? `${title}.` : HELP[code];
	const plain = NEEDS_NO_LOG.includes(code);
	const run = (work: Promise<unknown>): void => {
		setError(null);
		void work.catch((cause: unknown) =>
			setError(cause instanceof Error ? cause.message : String(cause)),
		);
	};
	return (
		<SetupScreen title={heading}>
			{help ? <p className="local-setup__text">{help}</p> : null}
			{works ? (
				version === own ? null : (
					<p className="local-setup__text">You are back on {own}.</p>
				)
			) : (
				<p className="local-setup__text">The server on this PC does not run.</p>
			)}
			{plain ? null : <ProblemLog text={message || code} />}
			{error ? <p className="connection-screen__error">{error}</p> : null}
			<div className="local-setup__foot">
				<Button variant="dismiss" onClick={() => run(askUpdate("seen"))}>
					Open mica
				</Button>
				{code === "disk_full" ? (
					<Button onClick={() => run(askLocal("storage-settings"))}>Open storage settings</Button>
				) : code === "install_failed" ? (
					<Button onClick={() => openPage(RELEASE)}>Download</Button>
				) : plain || code === "in_use" ? null : (
					<ReportButton title={heading} problem={problem} />
				)}
				{phase === "ready" && update.app && update.server ? (
					<Button onClick={() => run(startUpdate("update-app"))}>Update the app only</Button>
				) : null}
				<Button
					variant="commit"
					disabled={looking}
					onClick={() => run(phase === "ready" ? startUpdate("update") : askUpdate("check"))}
				>
					Try again
				</Button>
			</div>
		</SetupScreen>
	);
}
