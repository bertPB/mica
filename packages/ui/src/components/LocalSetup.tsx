/*
 * The first start of the desktop app on Windows: where agents should run, the questions before a
 * server is set up on this PC, and how far that is. The setup itself goes on in the app, also
 * without this page.
 */
import { type ReactNode, useEffect, useState } from "react";
import {
	askLocal,
	changeSetup,
	type LocalCheck,
	type LocalProblem,
	type LocalState,
	problemOf,
	refreshLocal,
	type SetupPhase,
	type SetupResult,
	useLocalServer,
} from "../lib/local-server.ts";
import { openPage } from "../lib/open-in-browser.ts";
import { DesktopHeader } from "./DesktopHeader.tsx";
import { CaretRightGlyph, CheckGlyph, CopyGlyph, ServerGlyph, ServicesGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

const POLL_MS = 500;
/** What one release weighs, in MB. Close enough for a decision. */
const MB = { bundle: 147, base: 91, wsl: 368, git: 75 };
const VIRTUALIZATION_PAGE =
	"https://support.microsoft.com/en-us/windows/experience/enable-virtualization-on-windows";
const NEW_ISSUE = "https://github.com/bertPB/mica/issues/new";
const GIT_PAGE = "https://gitforwindows.org";
/** GitHub refuses a longer address. */
const MAX_REPORT = 4000;

const gigabytes = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;
const megabytes = (done: number, total: number): string =>
	`${Math.round(done / 1e6)} of ${Math.round(total / 1e6)} MB`;

export function SetupScreen({ title, children }: { title: string; children: ReactNode }) {
	return (
		<div className="connection-screen connection-screen--desktop">
			<DesktopHeader />
			<div className="connection-screen__column">
				<section className="connection-screen__card">
					<header className="connection-screen__head">
						<h1 className="connection-screen__title">{title}</h1>
					</header>
					<div className="local-setup__body">{children}</div>
				</section>
			</div>
		</div>
	);
}

function Facts({ rows, line = false }: { rows: [string, string][]; line?: boolean }) {
	return (
		<dl className="local-setup__facts" data-line={line || undefined}>
			{rows.map(([label, value]) => (
				<div key={label}>
					<dt>{label}</dt>
					<dd>{value}</dd>
				</div>
			))}
		</dl>
	);
}

function Choice({
	icon,
	title,
	text,
	busy = false,
	disabled,
	onClick,
}: {
	icon: ReactNode;
	title: string;
	text: string;
	busy?: boolean;
	disabled: boolean;
	onClick: () => void;
}) {
	return (
		<button
			type="button"
			className="local-setup__choice"
			disabled={disabled}
			data-busy={busy || undefined}
			onClick={onClick}
		>
			{icon}
			<span>
				<b>{title}</b>
				{text}
			</span>
			{busy ? <span className="status-dot status-dot--ambient" /> : <CaretRightGlyph />}
		</button>
	);
}

function Option({
	selected,
	label,
	text,
	onSelect,
}: {
	selected: boolean;
	label: string;
	text: string;
	onSelect: () => void;
}) {
	return (
		<button type="button" className="ask-card__option" data-selected={selected} onClick={onSelect}>
			<span className="ask-card__control" data-on={selected} />
			<span className="ask-card__option-body">
				<span className="ask-card__option-label">{label}</span>
				<span className="ask-card__option-description">{text}</span>
			</span>
		</button>
	);
}

export const ACCESS_RISK =
	"They can read, change and delete your files and run commands on Windows, with the same rights as you.";

const WSL_TEXT = {
	missing:
		"Windows asks whether PowerShell may install the Windows Subsystem for Linux (WSL), which the server runs in. Then the PC usually has to restart.",
	outdated:
		"Windows asks whether PowerShell may update the Windows Subsystem for Linux (WSL), which the server runs in. The update stops your other Linux distributions.",
};

function costs(check: LocalCheck): [string, string][] {
	// A server that is there already is only connected to again.
	if (check.next === "start" || check.next === "running") return [];
	const wsl = check.wsl === "missing" || check.wsl === "outdated";
	const megabytes = MB.bundle + (check.needsBase ? MB.base : 0) + (wsl ? MB.wsl : 0);
	return [
		["Download", `about ${Math.round(megabytes / 10) * 10} MB`],
		...(check.needsBase
			? [["Disk space", check.wsl === "missing" ? "3 GB" : "1.3 GB"] as [string, string]]
			: []),
	];
}

const STEPS: Record<Exclude<SetupPhase, "ready">, string> = {
	wsl: "Install WSL",
	restart: "Restart this PC",
	git: "Install Git for Windows",
	download: "Download the server",
	start: "Start the server",
};

export function StepRow({
	now,
	mark,
	children,
}: {
	now: boolean;
	mark: ReactNode;
	children: ReactNode;
}) {
	return (
		<div className="local-setup__step" data-now={now || undefined}>
			<i>{mark}</i>
			{children}
		</div>
	);
}

/** A download as part of a step. */
export function StepMeter({ done, total }: { done: number; total: number }) {
	return (
		<>
			<em>{megabytes(done, total)}</em>
			<span className="meter local-setup__meter">
				<span style={{ width: `${(done / total) * 100}%` }} />
			</span>
		</>
	);
}

function Progress({ local }: { local: LocalState }) {
	const { phase, done, total, stopping } = local.setup;
	const now = phase === "ready" ? "start" : phase;
	const steps = (Object.keys(STEPS) as (keyof typeof STEPS)[]).filter((step) =>
		step === "wsl"
			? local.withWsl
			: step === "restart"
				? // Only known once WSL is there.
					local.withRestart || now === "wsl"
				: step !== "git" || local.withGit,
	);
	// Until the first look at this PC is over, none of them is done or under way.
	const at = now ? steps.indexOf(now) : -1;
	const waits = now === "restart";
	return (
		<SetupScreen title="Setting up the server">
			<div className="local-setup__steps">
				{steps.map((step, index) => (
					<StepRow
						key={step}
						now={index === at}
						mark={
							step === "git" && local.gitFailed ? (
								<span className="status-dot status-dot--failed" />
							) : index < at ? (
								<CheckGlyph />
							) : (
								<span
									className={`status-dot status-dot--${index > at ? "idle" : waits ? "blocked" : "ambient"}`}
								/>
							)
						}
					>
						<span>{STEPS[step]}</span>
						{index === at && total > 0 ? <StepMeter done={done} total={total} /> : null}
					</StepRow>
				))}
			</div>
			<div className="local-setup__foot">
				<p className="connection-screen__hint">
					{waits
						? "mica opens by itself afterwards."
						: stopping
							? null
							: "Goes on when you close this window."}
				</p>
				{waits ? (
					<Button variant="commit" onClick={() => void askLocal("restart-pc")}>
						Restart now
					</Button>
				) : (
					<Button
						disabled={stopping}
						onClick={() => void changeSetup({ op: "stop-setup" }).catch(() => undefined)}
					>
						{stopping ? "Stopping…" : "Stop"}
					</Button>
				)}
			</div>
		</SetupScreen>
	);
}

/** What a program said, to read and to pass on. */
export function ProblemLog({ text }: { text: string }) {
	return (
		<div className="local-setup__log">
			<div>{text}</div>
			<Tooltip content="Copy" delay={200}>
				<button
					type="button"
					className="icon-btn"
					aria-label="Copy"
					onClick={() => void navigator.clipboard.writeText(text)}
				>
					<CopyGlyph />
				</button>
			</Tooltip>
		</div>
	);
}

export function ReportButton({ title, problem }: { title: string; problem: LocalProblem }) {
	const report = new URLSearchParams({
		title,
		body: `\`\`\`\n${problem.code}\n${problem.message.slice(-MAX_REPORT)}\n\`\`\``,
	});
	return <Button onClick={() => openPage(`${NEW_ISSUE}?${report}`)}>Report on GitHub</Button>;
}

export const DAMAGED_HELP =
	"The file was deleted. If this happens again, a virus scanner or a company network may be changing it.";

/** What is wrong and what helps. Also for a server that does not start later on. */
export function LocalProblemScreen({
	problem,
	check,
	onBack,
	onRetry,
	onConnect,
}: {
	problem: LocalProblem;
	check?: LocalCheck | undefined;
	onBack: () => void;
	onRetry: () => void;
	onConnect?: (() => void) | undefined;
}) {
	const local = useLocalServer((state) => state.local);
	const { code, title, message } = problem;
	const back = (label: string) => (
		<Button variant="dismiss" onClick={onBack}>
			{label}
		</Button>
	);
	const again = (label: string, variant: "commit" | "outline" = "commit") => (
		<Button variant={variant} onClick={onRetry}>
			{label}
		</Button>
	);
	const connect = onConnect ? (
		<Button variant="commit" onClick={onConnect}>
			Connect to a server
		</Button>
	) : null;
	const screen = (text: string | null, facts: [string, string][], actions: ReactNode) => (
		<SetupScreen title={title}>
			{text ? <p className="local-setup__text">{text}</p> : null}
			{facts.length > 0 ? <Facts rows={facts} /> : null}
			<div className="local-setup__foot">{actions}</div>
		</SetupScreen>
	);
	switch (code) {
		case "windows_too_old":
		case "unsupported_processor":
			return screen(
				code === "windows_too_old"
					? "The server needs Windows 11."
					: "The server needs a 64-bit processor from Intel or AMD.",
				[],
				<>
					{back("Back")}
					{connect}
				</>,
			);
		case "virtualization_off":
			return screen(
				"The server needs it. You turn it on in the BIOS, the settings this PC has outside Windows.",
				[
					["Look for", local?.amd ? "SVM Mode" : "Intel Virtualization Technology (VT-x)"],
					["Often under", "Advanced or CPU"],
				],
				<>
					{back("Back")}
					<Button onClick={() => openPage(VIRTUALIZATION_PAGE)}>Instructions</Button>
					<Button variant="commit" onClick={() => void askLocal("restart-pc")}>
						Restart now
					</Button>
				</>,
			);
		case "disk_full":
			return screen(
				null,
				check
					? [
							["Needed", gigabytes(check.neededBytes)],
							["Free", gigabytes(check.freeBytes)],
						]
					: [],
				<>
					{back("Back")}
					{again("Check again", "outline")}
					<Button variant="commit" onClick={() => void askLocal("storage-settings")}>
						Open storage settings
					</Button>
				</>,
			);
		case "wsl_blocked":
			return screen(
				"The server on this PC needs the Windows Subsystem for Linux (WSL). Only the people who manage this PC can allow it.",
				[],
				<>
					{back("Back")}
					{again("Check again", "outline")}
					{connect}
				</>,
			);
		case "offline": {
			const { done = 0, total = 0 } = local?.setup ?? {};
			return screen(
				"The download goes on by itself when this PC is online again.",
				total > 0 ? [["Downloaded", megabytes(done, total)]] : [],
				<>
					{back("Stop")}
					{again("Try again")}
				</>,
			);
		}
		case "download_damaged":
		case "bundle_damaged":
			return screen(
				DAMAGED_HELP,
				[],
				<>
					{back("Stop")}
					{again("Download again")}
				</>,
			);
	}
	return (
		<SetupScreen title={title}>
			<ProblemLog text={message || code} />
			<div className="local-setup__foot">
				{back("Back")}
				<ReportButton title={title} problem={problem} />
				{again("Try again")}
			</div>
		</SetupScreen>
	);
}

/** Only when something the user asked for did not work. The server itself runs. */
export function LocalSetupResult({ result, onOpen }: { result: SetupResult; onOpen: () => void }) {
	return (
		<SetupScreen title="The server is ready">
			{result.gitFailed ? (
				<p className="local-setup__text">
					Git for Windows could not be installed. Agents need it to clone repositories and make
					worktrees in your Windows folders.
				</p>
			) : null}
			{result.accessError ? (
				<p className="local-setup__text">
					Agents cannot use your Windows folders yet: {result.accessError} You can turn it on in
					Settings, under Server on this PC.
				</p>
			) : null}
			<div className="local-setup__foot">
				<span />
				{result.gitFailed ? <Button onClick={() => openPage(GIT_PAGE)}>Download Git</Button> : null}
				<Button variant="commit" onClick={onOpen}>
					Open mica
				</Button>
			</div>
		</SetupScreen>
	);
}

export function LocalSetup({
	failure,
	onRetry,
	onConnect,
}: {
	/** Why the page could not connect to the server that now runs. */
	failure: string | null;
	onRetry: () => void;
	onConnect: () => void;
}) {
	const local = useLocalServer((state) => state.local);
	const [view, setView] = useState<"choose" | "access" | "git">("choose");
	const [check, setCheck] = useState<LocalCheck>();
	const [checking, setChecking] = useState(false);
	const [sending, setSending] = useState(false);
	const [problem, setProblem] = useState<LocalProblem | null>(null);
	const [access, setAccess] = useState<boolean | null>(null);
	const [name, setName] = useState("");
	const [email, setEmail] = useState("");
	const [installGit, setInstallGit] = useState(true);

	useEffect(() => {
		const refresh = (): void => void refreshLocal().catch(() => undefined);
		const timer = setInterval(refresh, POLL_MS);
		window.addEventListener("mica-local-server", refresh);
		return () => {
			clearInterval(timer);
			window.removeEventListener("mica-local-server", refresh);
		};
	}, []);

	if (!local) return null;

	const look = async (): Promise<void> => {
		setChecking(true);
		try {
			const next = await askLocal("check");
			setCheck(next);
			setProblem(next.problem);
			if (next.problem) return;
			setName(next.git.name);
			setEmail(next.git.email);
			setView("access");
		} catch (cause) {
			setProblem(problemOf(cause));
		} finally {
			setChecking(false);
		}
	};
	const restart = (): void => {
		setProblem(null);
		setView("choose");
	};
	const stop = (): void => {
		restart();
		void changeSetup({ op: "stop-setup" }).catch(() => undefined);
	};

	const declined = local.setup.problem?.code === "administrator_declined";
	const during = local.setup.problem;
	if (during && !declined)
		return (
			<LocalProblemScreen
				problem={during}
				onBack={stop}
				onRetry={() => void changeSetup({ op: "resume" }).catch(() => undefined)}
				onConnect={onConnect}
			/>
		);
	if (local.pending && failure)
		return <LocalProblemScreen problem={problemOf(failure)} onBack={stop} onRetry={onRetry} />;
	if (local.pending) return <Progress local={local} />;
	if (problem)
		return (
			<LocalProblemScreen
				problem={problem}
				check={check}
				onBack={restart}
				onRetry={() => void look()}
				onConnect={onConnect}
			/>
		);

	if (view === "choose" || !check)
		return (
			<SetupScreen title="Where should your agents run?">
				<div className="local-setup__choices">
					<Choice
						icon={<ServerGlyph />}
						title="Set up a server on this PC"
						text={`They work here while this PC is on. Downloads up to ${Math.ceil((MB.bundle + MB.base + MB.wsl) / 10) * 10} MB.`}
						busy={checking}
						disabled={checking}
						onClick={() => void look()}
					/>
					<Choice
						icon={<ServicesGlyph />}
						title="Connect to a server you already have"
						text="You need its address and a pairing code."
						disabled={checking}
						onClick={onConnect}
					/>
				</div>
			</SetupScreen>
		);

	const asksIdentity = !check.git.name || !check.git.email;
	const asksGit = access === true && !check.git.found;
	const begin = (): void => {
		setSending(true);
		void changeSetup({
			op: "setup",
			access: access === true,
			name,
			email,
			installGit: asksGit && installGit,
		})
			.catch((cause: unknown) => setProblem(problemOf(cause)))
			.finally(() => {
				setSending(false);
				// Where a refused permission leads back to.
				setView("access");
			});
	};

	if (view === "git")
		return (
			<SetupScreen title="Set up Git">
				{asksIdentity ? (
					<>
						<p className="local-setup__text">Without a name and email, agents cannot commit.</p>
						{(
							[
								["Name", name, setName],
								["Email", email, setEmail],
							] as const
						).map(([label, value, set]) => (
							<label key={label} className="connection-screen__field">
								<span className="connection-screen__label">{label}</span>
								<span className="field">
									<input
										value={value}
										maxLength={254}
										spellCheck={false}
										onChange={(event) => set(event.target.value)}
									/>
								</span>
							</label>
						))}
					</>
				) : null}
				{asksGit ? (
					<div className="local-setup__checkbox">
						<Checkbox
							label="Install Git for Windows"
							value={`${MB.git} MB`}
							checked={installGit}
							onChange={(event) => setInstallGit(event.target.checked)}
						/>
						<p className="local-setup__text">
							Agents need it to clone repositories and make worktrees in your Windows folders.
						</p>
					</div>
				) : null}
				<div className="local-setup__foot">
					<Button variant="dismiss" onClick={() => setView("access")}>
						Back
					</Button>
					<Button variant="commit" disabled={sending} onClick={begin}>
						Set up
					</Button>
				</div>
			</SetupScreen>
		);

	const wslText =
		check.next === "enable-wsl"
			? WSL_TEXT[check.wsl === "outdated" ? "outdated" : "missing"]
			: null;
	const facts = costs(check);
	return (
		<SetupScreen title="Set up a server on this PC">
			<div className="local-setup__question">
				<h2>May agents use your Windows folders?</h2>
				<p>You can change this later in Settings.</p>
				<Option
					selected={access === true}
					label="Yes"
					text={ACCESS_RISK}
					onSelect={() => setAccess(true)}
				/>
				<Option
					selected={access === false}
					label="No, only the server’s own space"
					text="Code in your Windows folders is out of reach until you copy or clone it there."
					onSelect={() => setAccess(false)}
				/>
			</div>
			{facts.length > 0 ? <Facts line rows={facts} /> : null}
			{declined ? (
				<p className="connection-screen__error">
					Permission was refused. Without it, Windows cannot install the Windows Subsystem for Linux
					(WSL), which the server runs in.
				</p>
			) : wslText ? (
				<p className="local-setup__text">{wslText}</p>
			) : null}
			<div className="local-setup__foot">
				<Button variant="dismiss" onClick={() => setView("choose")}>
					Back
				</Button>
				{access === null || !(asksIdentity || asksGit) ? (
					<Button variant="commit" disabled={access === null || sending} onClick={begin}>
						Set up
					</Button>
				) : (
					<Button variant="commit" onClick={() => setView("git")}>
						Next
					</Button>
				)}
			</div>
		</SetupScreen>
	);
}
