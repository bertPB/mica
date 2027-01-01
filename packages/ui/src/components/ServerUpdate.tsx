/* A newer version for a server that was installed from a package. Its user installs it himself. */
import type { ServerUpdate } from "@mica/protocol";
import { useEffect } from "react";
import { openPage } from "../lib/open-in-browser.ts";
import { useStore } from "../store.ts";
import { ProblemLog } from "./LocalSetup.tsx";
import { SettingsRow } from "./SettingsRows.tsx";
import { Button } from "./ui/button.tsx";

export const SERVER_UPDATE_TITLE = "This server";
export const SERVER_UPDATE_TERMS =
	`${SERVER_UPDATE_TITLE} mica version update download install`.toLowerCase();

/** Above the foot of the sidebar, because a browser has no title strip to offer it in. */
export function ServerUpdateOffer({ onShow }: { onShow: () => void }) {
	const client = useStore((state) => state.client);
	const open = useStore((state) => state.status === "open");
	const newer = useStore((state) => state.serverUpdate?.newer);
	useEffect(() => {
		if (!client || !open) return;
		void client
			.send<ServerUpdate | null>({ command: "getServerUpdate" })
			.then((serverUpdate) => {
				if (useStore.getState().client === client) useStore.setState({ serverUpdate });
			})
			// A server from before this command.
			.catch(() => undefined);
	}, [client, open]);
	if (!newer) return null;
	return (
		<div className="chat-sidebar__update">
			<span>Server update {newer.version}</span>
			<Button variant="outline" size="xs" onClick={onShow}>
				Show
			</Button>
		</div>
	);
}

export function ServerUpdateRows({ update: { version, newer } }: { update: ServerUpdate }) {
	return (
		<>
			<SettingsRow label={`Version ${version}`}>{null}</SettingsRow>
			{newer ? (
				<>
					<SettingsRow
						label={`mica ${newer.version} is available`}
						help="Commands that are running are cut off when you install it. The agents go on afterwards."
					>
						<Button variant="outline" size="sm" onClick={() => openPage(newer.url)}>
							Download
						</Button>
					</SettingsRow>
					<SettingsRow stacked label="Download and install it in a terminal on the server">
						<ProblemLog text={newer.command} />
					</SettingsRow>
				</>
			) : null}
		</>
	);
}
