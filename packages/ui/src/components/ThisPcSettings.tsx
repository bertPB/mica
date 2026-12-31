/*
 * Settings > This PC, in the desktop app only: whether agent sessions may run here, and
 * the folders offered when one starts. Saved on the PC through the desktop bridge.
 */

import type { PcHostSettings } from "@mica/protocol";
import { useEffect, useState } from "react";
import { useStore } from "../store.ts";
import { AddInlineGlyph, CloseGlyph, FolderGlyph } from "./icons.tsx";
import { SettingsRow, SettingsSectionHead, SettingsSelect } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";
import { Switch } from "./ui/Switch.tsx";
import { Tooltip } from "./ui/Tooltip.tsx";

function usePcSettings() {
	const client = useStore((state) => state.client);
	const local = useStore((state) => state.pcLocal);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!client || useStore.getState().pcLocal) return;
		void client
			.localPcState()
			.then((pcLocal) => {
				if (pcLocal) useStore.setState({ pcLocal });
			})
			.catch(() => undefined);
	}, [client]);
	const run = (work: () => Promise<unknown>): void => {
		setError(null);
		void work().catch((cause: unknown) =>
			setError(cause instanceof Error ? cause.message : String(cause)),
		);
	};
	const save = (next: Partial<PcHostSettings>): void => {
		if (!client || !local) return;
		run(() => client.setPcSettings({ ...local.settings, ...next }));
	};
	return { client, local, error, run, save };
}

export function ThisPcRows() {
	const { local, error, save } = usePcSettings();
	if (!local) return null;
	const { settings } = local;
	const folders = [...new Set([settings.home, ...settings.roots])];
	return (
		<>
			<SettingsRow
				label="Allow agent sessions on this PC"
				help="Turning this off ends every session's access and hides this PC when starting a session."
			>
				<Switch
					label="Allow agent sessions on this PC"
					checked={settings.allowed}
					onChange={(allowed) => save({ allowed })}
				/>
			</SettingsRow>
			<SettingsRow label="Default folder for new clones">
				<SettingsSelect
					className="pc-settings__select"
					value={settings.defaultCloneFolder ?? settings.home}
					onChange={(event) => save({ defaultCloneFolder: event.target.value })}
				>
					{folders.map((folder) => (
						<option key={folder} value={folder}>
							{folder}
						</option>
					))}
				</SettingsSelect>
			</SettingsRow>
			{error ? <p className="settings-dialog__error">{error}</p> : null}
		</>
	);
}

export function PcRootsSection() {
	const { client, local, error, run } = usePcSettings();
	if (!local || !client) return null;
	const { settings } = local;
	const add = (): void =>
		run(async () => {
			const folder = await client.pickPcFolder();
			if (folder && !settings.roots.includes(folder)) {
				await client.setPcSettings({ ...settings, roots: [...settings.roots, folder] });
			}
		});
	const remove = (folder: string): void => {
		const { defaultCloneFolder, ...rest } = settings;
		run(() =>
			client.setPcSettings({
				...rest,
				roots: settings.roots.filter((root) => root !== folder),
				...(defaultCloneFolder && defaultCloneFolder !== folder ? { defaultCloneFolder } : {}),
			}),
		);
	};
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
