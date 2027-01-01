/*
 * Settings > This PC, in the desktop app only: whether agent sessions may run here, and
 * the folders offered when one starts. Saved on the PC by `mica-runner`.
 */

import { useEffect, useState } from "react";
import type { MicaClient } from "../lib/client.ts";
import type { ConnectionProfile } from "../lib/connections.ts";
import {
	allowThisPc,
	messageOf,
	pickPcFolder,
	readThisPc,
	refuseThisPc,
	setPcFolders,
	startThisPc,
	type ThisPc,
} from "../lib/this-pc.ts";
import { useStore } from "../store.ts";
import { AddInlineGlyph, CloseGlyph, FolderGlyph } from "./icons.tsx";
import { SettingsRow, SettingsSectionHead, SettingsSelect } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { Switch } from "./ui/Switch.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

export const PC_POLL_MS = 3000;

/** One at a time and each from what the one before left, because a change sends all the folders. */
let lastChange: Promise<void> = Promise.resolve();

/** Change something on the PC, and show what it is then. Two sections share the PC, not the error. */
function useThisPc() {
	const client = useStore((state) => state.client);
	const profile = useStore((state) => state.activeConnection);
	const thisPc = useStore((state) => state.thisPc);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const run = (
		work: (
			client: MicaClient,
			profile: ConnectionProfile,
			thisPc: ThisPc,
		) => Promise<ThisPc | undefined>,
	): void => {
		if (!client || !profile) return;
		setBusy(true);
		setError(null);
		const show = (next: Partial<ReturnType<typeof useStore.getState>>): void => {
			if (useStore.getState().client === client) useStore.setState(next);
		};
		lastChange = lastChange
			.then(() => {
				const state = useStore.getState();
				return state.client === client && state.thisPc
					? work(client, profile, state.thisPc)
					: undefined;
			})
			.then((next) => show({ thisPcError: null, ...(next ? { thisPc: next } : {}) }))
			.catch(async (cause: unknown) => {
				setError(messageOf(cause));
				show({ thisPc: await readThisPc(profile.serverUrl) });
			})
			.catch(() => undefined)
			.finally(() => setBusy(false));
	};
	return { profile, thisPc, busy, error, run };
}

/** What keeps an allowed PC from working, and the one thing that can be done here. */
function trouble(thisPc: ThisPc): { label: string; action?: "Start" | "Pair again" } | null {
	if (!thisPc.allowed || thisPc.connected) return null;
	if (thisPc.refused) return { label: "This PC has to be paired again", action: "Pair again" };
	if (!thisPc.running) return { label: "mica-runner is not running", action: "Start" };
	return { label: "mica-runner cannot reach the server" };
}

/** For the server the window is connected to. */
export function ThisPcTrouble({ thisPc }: { thisPc: ThisPc }) {
	const { busy, error, run } = useThisPc();
	const problem = busy ? null : trouble(thisPc);
	return (
		<>
			{problem ? (
				<SettingsRow label={problem.label} help={thisPc.problem}>
					{problem.action ? (
						<Button
							variant="outline"
							size="sm"
							onClick={() =>
								run((client, profile, thisPc) =>
									thisPc.refused
										? allowThisPc(client, profile, thisPc)
										: startThisPc(profile.serverUrl),
								)
							}
						>
							{problem.action}
						</Button>
					) : null}
				</SettingsRow>
			) : null}
			{error ? <p className="settings-dialog__error">{error}</p> : null}
		</>
	);
}

/** The server on this PC has its access in a card of its own, above this one. */
export function ThisPcRows({ withAccess }: { withAccess: boolean }) {
	const { profile, thisPc, busy, error, run } = useThisPc();
	const openError = useStore((state) => state.thisPcError);
	const serverUrl = profile?.serverUrl;
	const shown = thisPc !== null;
	useEffect(() => {
		if (!serverUrl || !shown || busy) return;
		let current = true;
		const timer = setInterval(() => {
			const before = useStore.getState().thisPc;
			void readThisPc(serverUrl)
				.then((next) => {
					if (current && useStore.getState().thisPc === before) useStore.setState({ thisPc: next });
				})
				.catch(() => undefined);
		}, PC_POLL_MS);
		return () => {
			current = false;
			clearInterval(timer);
		};
	}, [serverUrl, shown, busy]);
	const shownError = error ?? openError;
	const errorLine = shownError ? <p className="settings-dialog__error">{shownError}</p> : null;
	if (!thisPc) return errorLine;
	const { settings } = thisPc;
	const folders = [...new Set([settings.home, ...settings.roots])];
	return (
		<>
			{withAccess ? (
				<>
					<SettingsRow
						label="Allow agent sessions on this PC"
						help="Turning this off ends every session's access and hides this PC when starting a session."
					>
						<Switch
							label="Allow agent sessions on this PC"
							checked={thisPc.allowed}
							disabled={busy}
							onChange={(allowed) =>
								run((client, profile, thisPc) =>
									allowed ? allowThisPc(client, profile, thisPc) : refuseThisPc(profile.serverUrl),
								)
							}
						/>
					</SettingsRow>
					{busy ? null : <ThisPcTrouble thisPc={thisPc} />}
				</>
			) : null}
			<SettingsRow label="Default folder for new clones">
				<SettingsSelect
					className="pc-settings__select"
					value={settings.defaultCloneFolder ?? settings.home}
					onChange={(event) => {
						const defaultCloneFolder = event.target.value;
						run((_, { serverUrl }, { settings }) =>
							setPcFolders(serverUrl, { ...settings, defaultCloneFolder }),
						);
					}}
				>
					{folders.map((folder) => (
						<option key={folder} value={folder}>
							{folder}
						</option>
					))}
				</SettingsSelect>
			</SettingsRow>
			{errorLine}
		</>
	);
}

export function PcRootsSection() {
	const { thisPc, error, run } = useThisPc();
	if (!thisPc) return null;
	const { settings } = thisPc;
	const add = (): void =>
		run(async (_, { serverUrl }, { settings }) => {
			const folder = await pickPcFolder();
			if (!folder || settings.roots.includes(folder)) return;
			return setPcFolders(serverUrl, { ...settings, roots: [...settings.roots, folder] });
		});
	const remove = (folder: string): void =>
		run((_, { serverUrl }, { settings: { defaultCloneFolder, ...rest } }) =>
			setPcFolders(serverUrl, {
				...rest,
				roots: rest.roots.filter((root) => root !== folder),
				...(defaultCloneFolder && defaultCloneFolder !== folder ? { defaultCloneFolder } : {}),
			}),
		);
	return (
		<>
			<SettingsSectionHead
				title="Repository roots"
				description="Where the agent looks for checkouts. It does not limit what the agent can reach."
				actions={
					<Button variant="outline" size="sm" onClick={add}>
						<AddInlineGlyph />
						Add folder
					</Button>
				}
			/>
			{settings.roots.map((root) => (
				<div key={root} className="settings-item">
					<FolderGlyph className="pc-settings__glyph" />
					<span className="settings-item__main">
						<span className="settings-item__title settings-item__title--machine">{root}</span>
					</span>
					<Tooltip content={`Remove ${root}`} delay={200}>
						<button
							type="button"
							className="icon-btn"
							aria-label={`Remove ${root}`}
							onClick={() => remove(root)}
						>
							<CloseGlyph size={14} />
						</button>
					</Tooltip>
				</div>
			))}
			{error ? <p className="settings-dialog__error">{error}</p> : null}
		</>
	);
}
