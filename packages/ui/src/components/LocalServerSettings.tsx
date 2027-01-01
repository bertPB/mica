/* Settings > Server on this PC, in the desktop app on Windows, whichever server it is connected to. */
import { useCallback, useEffect, useState } from "react";
import {
	allowLocal,
	isLocalServer,
	problemOf,
	refreshLocalStatus,
	useLocalServer,
} from "../lib/local-server.ts";
import { readThisPc, refuseThisPc, type ThisPc } from "../lib/this-pc.ts";
import { useStore } from "../store.ts";
import { ACCESS_RISK } from "./LocalSetup.tsx";
import { SettingsRow } from "./SettingsRows.tsx";
import { PC_POLL_MS, ThisPcTrouble } from "./ThisPcSettings.tsx";
import { Button } from "./ui/button.tsx";
import { Checkbox } from "./ui/Checkbox.tsx";
import { ConfirmDialog } from "./ui/ConfirmDialog.tsx";
import { Switch } from "./ui/Switch.tsx";

export type LocalServerActions = {
	start: () => Promise<void>;
	stop: () => Promise<void>;
	remove: (wipe: boolean) => Promise<void>;
};

const ACCESS_LABEL = "Agents may use your Windows folders";
export const LOCAL_SERVER_TITLE = "Server on this PC";
export const LOCAL_SERVER_TERMS =
	`${LOCAL_SERVER_TITLE} running stopped start stop version ${ACCESS_LABEL} remove wsl`.toLowerCase();

export function LocalServerRows({ actions }: { actions: LocalServerActions }) {
	const url = useLocalServer((state) => state.local?.url);
	const status = useLocalServer((state) => state.status);
	const here = useStore((state) =>
		isLocalServer(useLocalServer.getState().local, state.activeConnection?.serverUrl),
	);
	const connected = useStore((state) => state.status === "open") && here;
	const working = useStore(
		(state) => Object.values(state.activity).filter((active) => active === true).length,
	);
	const [pc, setPc] = useState<ThisPc | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [asking, setAsking] = useState<"stop" | "remove" | null>(null);
	const [wipe, setWipe] = useState(false);

	useEffect(() => void refreshLocalStatus().catch(() => undefined), []);
	// The store's own state is about the connected server, which can be another one.
	const show = useCallback(
		(next: ThisPc): void => {
			setPc(next);
			if (here) useStore.setState({ thisPc: next });
		},
		[here],
	);
	useEffect(() => {
		if (!url || busy) return;
		let current = true;
		const read = (): void =>
			void readThisPc(url)
				.then((next) => {
					if (current) setPc(next);
				})
				.catch((cause: unknown) => {
					if (current) setError(problemOf(cause).message);
				});
		read();
		const timer = setInterval(read, PC_POLL_MS);
		return () => {
			current = false;
			clearInterval(timer);
		};
	}, [url, busy]);

	const run = async (work: () => Promise<void>): Promise<void> => {
		setBusy(true);
		setError(null);
		try {
			await work();
		} catch (cause) {
			setError(problemOf(cause).message);
		} finally {
			setBusy(false);
		}
	};
	const allow = (state: ThisPc): Promise<void> =>
		run(async () => {
			const { client, activeConnection } = useStore.getState();
			if (activeConnection && url)
				show(await allowLocal(client, { ...activeConnection, serverUrl: url }, state));
		});

	const running = connected || status?.state === "running";
	// Only the app's own connection to the server gives a code for a new pairing.
	const needsConnection = pc !== null && !pc.allowed && !connected && (!pc.paired || pc.refused);

	return (
		<>
			{status ? (
				<SettingsRow label={running ? "Running" : "Stopped"}>
					{running ? (
						<Button
							variant="outline"
							size="sm"
							disabled={busy}
							onClick={() =>
								connected && working === 0 ? void run(actions.stop) : setAsking("stop")
							}
						>
							Stop
						</Button>
					) : (
						<Button
							variant="outline"
							size="sm"
							disabled={busy}
							onClick={() => void run(actions.start)}
						>
							Start
						</Button>
					)}
				</SettingsRow>
			) : null}
			{status?.version ? (
				<SettingsRow label={`Version ${status.version}`}>{null}</SettingsRow>
			) : null}
			{pc ? (
				<SettingsRow
					label={ACCESS_LABEL}
					help={needsConnection ? "Connect to this server to turn it on." : ACCESS_RISK}
				>
					<Switch
						label={ACCESS_LABEL}
						checked={pc.allowed}
						disabled={busy || needsConnection}
						onChange={(allowed) =>
							void (allowed ? allow(pc) : run(async () => show(await refuseThisPc(url as string))))
						}
					/>
				</SettingsRow>
			) : null}
			{pc && here && running && !busy ? <ThisPcTrouble thisPc={pc} /> : null}
			<SettingsRow label="Remove this server">
				<Button variant="destroy" size="sm" disabled={busy} onClick={() => setAsking("remove")}>
					Remove
				</Button>
			</SettingsRow>
			{error ? <p className="settings-dialog__error">{error}</p> : null}
			{asking === "stop" ? (
				<ConfirmDialog
					title="Stop the server?"
					label={
						connected
							? `${working} ${working === 1 ? "session is" : "sessions are"} working`
							: undefined
					}
					detail={
						connected
							? "They go on when the server runs again."
							: "Sessions that are working go on when the server runs again."
					}
					action="Stop"
					busyAction="Stopping…"
					onConfirm={actions.stop}
					onClose={() => setAsking(null)}
				/>
			) : null}
			{asking === "remove" ? (
				<ConfirmDialog
					title="Remove the server from this PC?"
					detail="WSL stays installed, because other programs may use it."
					action={wipe ? "Remove and delete" : "Remove"}
					busyAction="Removing…"
					onConfirm={() => actions.remove(wipe)}
					onClose={() => {
						setAsking(null);
						setWipe(false);
					}}
				>
					<Checkbox
						size="dialog"
						label="Also delete its conversations, settings and every project in the server’s own space"
						checked={wipe}
						onChange={(event) => setWipe(event.target.checked)}
					/>
				</ConfirmDialog>
			) : null}
		</>
	);
}
