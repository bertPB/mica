import type { FormEvent } from "react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type ConnectionProfile, normalizeServerUrl } from "../lib/connections.ts";
import { BrandMark } from "./BrandMark.tsx";
import { DesktopHeader, isDesktopShell } from "./DesktopHeader.tsx";
import { AddInlineGlyph, MoreGlyph } from "./icons.tsx";
import { Button } from "./ui/button.tsx";
import { useConfirm } from "./ui/ConfirmDialog.tsx";
import { Popover } from "./ui/Popover.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

export type ConnectionFormValues = {
	name: string;
	serverUrl: string;
	code: string;
	serverFilesAreLocal?: boolean;
};

export type ConnectionPairRequest = ConnectionFormValues & {
	existingProfile?: ConnectionProfile;
	serverFilesAreLocal: boolean;
};

type FormMode =
	| { kind: "add" }
	| { kind: "edit"; profile: ConnectionProfile }
	| { kind: "pair"; profile?: ConnectionProfile };

export type ConnectionScreenProps = {
	profiles: ConnectionProfile[];
	pending: boolean;
	error: string | null;
	profileErrors?: Record<string, string>;
	/** What helps against the error of a connection, where the app can do something about it. */
	profileHelp?: { id: string; help: ReactNode } | null;
	initialPair?: ConnectionFormValues | null;
	onConnect: (profile: ConnectionProfile) => void;
	onSaveEdit: (profile: ConnectionProfile, values: ConnectionFormValues) => void;
	onPair: (request: ConnectionPairRequest) => void;
	onForget: (profile: ConnectionProfile) => void;
	status?: string;
	connectionName?: string | undefined;
	/** The server on this PC is not running, and Connect starts it. */
	isStopped?: (profile: ConnectionProfile) => boolean;
	/** To the screen that offers a server on this PC. */
	onBack?: (() => void) | undefined;
};

const emptyValues: ConnectionFormValues = { name: "", serverUrl: "", code: "" };

function valuesForProfile(profile: ConnectionProfile, code = ""): ConnectionFormValues {
	return { name: profile.name, serverUrl: profile.serverUrl, code };
}

function ProfileMenu({
	disabled,
	onEdit,
	onPair,
	onForget,
}: {
	disabled: boolean;
	onEdit: () => void;
	onPair: () => void;
	onForget: () => void;
}) {
	const [open, setOpen] = useState(false);
	const anchorRef = useRef<HTMLButtonElement>(null);
	const items = [
		{ label: "Edit", run: onEdit },
		{ label: "Pair again", run: onPair },
		{ label: "Forget", run: onForget },
	];
	return (
		<>
			<Tooltip content="More" delay={200}>
				<button
					ref={anchorRef}
					type="button"
					className="icon-btn"
					aria-label="More"
					aria-expanded={open}
					disabled={disabled}
					onClick={() => setOpen((current) => !current)}
				>
					<MoreGlyph />
				</button>
			</Tooltip>
			<Popover
				open={open}
				anchorRef={anchorRef}
				onClose={() => setOpen(false)}
				placement="bottom-end"
			>
				{items.map(({ label, run }) => (
					<button
						key={label}
						type="button"
						className="popover__item"
						onClick={() => {
							setOpen(false);
							run();
						}}
					>
						{label}
					</button>
				))}
			</Popover>
		</>
	);
}

export function ConnectionScreen({
	profiles,
	pending,
	error,
	profileErrors = {},
	profileHelp,
	initialPair,
	onConnect,
	onSaveEdit,
	onPair,
	onForget,
	status = "closed",
	connectionName,
	isStopped = () => false,
	onBack,
}: ConnectionScreenProps) {
	const [mode, setMode] = useState<FormMode | null>(() =>
		profiles.length === 0 ? { kind: "add" } : null,
	);
	const [values, setValues] = useState<ConnectionFormValues>(emptyValues);
	const [formError, setFormError] = useState<string | null>(null);
	const [ask, confirmation] = useConfirm();

	useEffect(() => {
		if (!initialPair) return;
		const formIsBlank = !values.name && !values.serverUrl && !values.code;
		if (mode !== null && (mode.kind !== "add" || !formIsBlank)) return;
		setMode({ kind: "add" });
		setValues(initialPair);
	}, [initialPair, mode, values]);
	useEffect(() => {
		if (profiles.length === 0 && mode === null) setMode({ kind: "add" });
	}, [mode, profiles.length]);

	const title = useMemo(() => {
		if (mode?.kind === "edit") return "Edit connection";
		if (mode?.kind === "pair") return mode.profile ? "Pair this device again" : "Pair a device";
		return "Add a server";
	}, [mode]);

	const beginAdd = (): void => {
		setMode({ kind: "add" });
		setValues(emptyValues);
		setFormError(null);
	};

	const beginEdit = (profile: ConnectionProfile): void => {
		setMode({ kind: "edit", profile });
		setValues(valuesForProfile(profile));
		setFormError(null);
	};

	const beginPair = (profile?: ConnectionProfile): void => {
		setMode({ kind: "pair", profile });
		setValues(profile ? valuesForProfile(profile) : emptyValues);
		setFormError(null);
	};

	const forget = async (profile: ConnectionProfile): Promise<void> => {
		const yes = await ask({
			title: "Forget this server?",
			label: profile.name,
			detail: `The server keeps this browser as a paired device until you run mica-server devices revoke ${profile.device.id}.`,
			action: "Forget",
		});
		if (yes) onForget(profile);
	};

	const closeForm = (): void => {
		if (pending) return;
		setMode(null);
		setValues(emptyValues);
		setFormError(null);
	};

	const submit = (event: FormEvent<HTMLFormElement>): void => {
		event.preventDefault();
		if (!mode || pending) return;
		const name = values.name.trim();
		const code = values.code.trim();
		if (name.length < 1 || name.length > 80) {
			setFormError("Connection name must be between 1 and 80 characters.");
			return;
		}
		let serverUrl: string;
		try {
			serverUrl = normalizeServerUrl(values.serverUrl);
		} catch (validationError) {
			setFormError(
				validationError instanceof Error ? validationError.message : String(validationError),
			);
			return;
		}
		const serverFilesAreLocal =
			values.serverFilesAreLocal === true && initialPair?.serverUrl === serverUrl;
		const nextValues = {
			name,
			serverUrl,
			code,
			...(serverFilesAreLocal ? { serverFilesAreLocal: true } : {}),
		};
		setValues(nextValues);
		setFormError(null);
		if (mode.kind === "edit") {
			onSaveEdit(mode.profile, nextValues);
			return;
		}
		if (!code) {
			setFormError("Enter the eight-character pairing code from the server.");
			return;
		}
		onPair({
			...nextValues,
			existingProfile: mode.kind === "pair" ? mode.profile : undefined,
			serverFilesAreLocal,
		});
	};

	const serverUrlIsPrefilled =
		mode?.kind === "add" &&
		initialPair?.serverUrl !== undefined &&
		initialPair.serverUrl === values.serverUrl;
	const desktop = isDesktopShell();

	return (
		<div className={desktop ? "connection-screen connection-screen--desktop" : "connection-screen"}>
			<DesktopHeader status={status} connectionName={connectionName} />
			<div className="connection-screen__column">
				{desktop ? null : (
					<div className="connection-screen__brand">
						<BrandMark />
						<span className="connection-screen__brand-name">mica</span>
					</div>
				)}
				<section className="connection-screen__card" aria-label="Server connections">
					{mode === null ? (
						<>
							<header className="connection-screen__head">
								<h1 className="connection-screen__title">Choose a server</h1>
								<Button type="button" size="sm" onClick={beginAdd} disabled={pending}>
									<AddInlineGlyph />
									Add connection
								</Button>
							</header>
							<ul className="connection-screen__profiles">
								{profiles.map((profile) => (
									<li key={profile.id} className="connection-screen__profile">
										<div className="connection-screen__row">
											<div className="connection-screen__text">
												<span className="connection-screen__name">{profile.name}</span>
												{isStopped(profile) ? (
													<span className="connection-screen__hint">Stopped</span>
												) : (
													<span className="connection-screen__url">{profile.serverUrl}</span>
												)}
											</div>
											<Button
												type="button"
												size="sm"
												variant={profiles.length === 1 ? "commit" : "outline"}
												onClick={() => onConnect(profile)}
												disabled={pending}
											>
												{isStopped(profile) ? (pending ? "Starting…" : "Start") : "Connect"}
											</Button>
											<ProfileMenu
												disabled={pending}
												onEdit={() => beginEdit(profile)}
												onPair={() => beginPair(profile)}
												onForget={() => void forget(profile)}
											/>
										</div>
										{profileErrors[profile.id] ? (
											<p className="connection-screen__error">{profileErrors[profile.id]}</p>
										) : null}
										{profileHelp?.id === profile.id ? profileHelp.help : null}
										{profileErrors[`${profile.id}:warning`] ? (
											<p className="connection-screen__warning">
												{profileErrors[`${profile.id}:warning`]}
											</p>
										) : null}
									</li>
								))}
							</ul>
							{error ? <p className="connection-screen__error">{error}</p> : null}
						</>
					) : (
						<form className="connection-screen__form" onSubmit={submit}>
							<header className="connection-screen__head">
								<h1 className="connection-screen__title">{title}</h1>
							</header>
							<div className="connection-screen__field">
								<label className="connection-screen__label" htmlFor="connection-name">
									Connection name
								</label>
								<span className="field">
									<input
										id="connection-name"
										value={values.name}
										onChange={(event) =>
											setValues((current) => ({ ...current, name: event.target.value }))
										}
										placeholder="Dev server"
										autoComplete="off"
										disabled={pending}
									/>
								</span>
							</div>
							<div className="connection-screen__field">
								<label className="connection-screen__label" htmlFor="connection-server-url">
									{serverUrlIsPrefilled ? "This server" : "Server URL"}
								</label>
								<span className="field connection-screen__machine">
									<input
										id="connection-server-url"
										value={values.serverUrl}
										onChange={(event) =>
											setValues((current) => ({ ...current, serverUrl: event.target.value }))
										}
										placeholder="https://mica.example"
										autoComplete="url"
										readOnly={serverUrlIsPrefilled}
										disabled={pending}
									/>
								</span>
							</div>
							{mode.kind !== "edit" ? (
								<div className="connection-screen__field">
									<label className="connection-screen__label" htmlFor="connection-pairing-code">
										Pairing code
									</label>
									<span className="field connection-screen__machine connection-screen__code">
										<input
											id="connection-pairing-code"
											value={values.code}
											onChange={(event) =>
												setValues((current) => ({ ...current, code: event.target.value }))
											}
											placeholder="XXXX-XXXX"
											autoComplete="one-time-code"
											inputMode="text"
											disabled={pending}
										/>
									</span>
									<p className="connection-screen__hint">
										Ask the server operator to run <code>mica-server pair</code>.
									</p>
								</div>
							) : null}
							{mode.kind === "pair" && mode.profile ? (
								<p className="connection-screen__warning">
									Pairing again replaces this browser credential. Revoke the old device on the
									server with <code>mica-server devices revoke {mode.profile.device.id}</code>.
								</p>
							) : null}
							{formError || error ? (
								<p className="connection-screen__error">{formError ?? error}</p>
							) : null}
							<div className="connection-screen__actions">
								{profiles.length > 0 ? (
									<Button type="button" variant="dismiss" onClick={closeForm} disabled={pending}>
										Cancel
									</Button>
								) : onBack ? (
									<Button
										className="connection-screen__back"
										type="button"
										variant="dismiss"
										onClick={onBack}
										disabled={pending}
									>
										Back
									</Button>
								) : null}
								<Button type="submit" variant="commit" disabled={pending}>
									{pending
										? "Connecting…"
										: mode.kind === "edit"
											? "Save changes"
											: "Pair and connect"}
								</Button>
							</div>
						</form>
					)}
				</section>
			</div>
			{confirmation}
		</div>
	);
}
