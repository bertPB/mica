/*
 * A newer mica for the desktop app on Windows, and for the server on this PC. The work is done in
 * Rust (`src-tauri/src/update.rs`). The page says when, never what or from where.
 */
import { PROTOCOL_VERSION } from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import { isLocalServer, type LocalProblem, problemOf, useLocalServer } from "./local-server.ts";

export type UpdatePhase =
	| "unknown"
	| "current"
	| "waiting"
	| "downloading"
	| "ready"
	| "server"
	| "app"
	| "back";

export type UpdateFailure = {
	version: string;
	problem: LocalProblem;
	/** The server on this PC runs. */
	works: boolean;
};

export type UpdateState = {
	own: string;
	phase: UpdatePhase;
	/** Something is being changed, or an update that was cut off is looked after. */
	busy: boolean;
	looking: boolean;
	version: string | null;
	protocol: number | null;
	/** What it brings to that version: the server on this PC, the app, or both. */
	server: boolean;
	app: boolean;
	done: number;
	total: number;
	problem: LocalProblem | null;
	failed: UpdateFailure | null;
};

type Operation = "state" | "check" | "download" | "update" | "update-app" | "seen";

declare global {
	interface Window {
		__micaUpdate?: (op: Operation) => Promise<unknown>;
	}
}

/** Null where there is nothing to update: in a browser, and in an app somebody built himself. */
export const useUpdate = create<{
	update: UpdateState | null;
	/** What the user clicked, until the question about it is answered. */
	asking: "update" | "update-app" | null;
}>(() => ({ update: null, asking: null }));

export const hasUpdates = (): boolean => typeof window !== "undefined" && !!window.__micaUpdate;

export async function askUpdate(op: Operation): Promise<UpdateState | null> {
	if (!window.__micaUpdate) return null;
	const update = (await window.__micaUpdate(op)) as UpdateState | null;
	useUpdate.setState({ update });
	return update;
}

const POLL_MS = 500;

/** Keeps the state current. Once something was changed, the page starts over with what is there now. */
export function watchUpdate(reload: () => void): () => void {
	if (!hasUpdates()) return () => undefined;
	const refresh = async (): Promise<void> => {
		const before = useUpdate.getState().update;
		const now = await askUpdate("state").catch(() => before);
		if (before?.busy && before.version && now && !now.busy) reload();
	};
	const timer = setInterval(() => {
		const update = useUpdate.getState().update;
		if (update?.busy || update?.looking) void refresh();
	}, POLL_MS);
	const event = (): void => void refresh();
	window.addEventListener("mica-update", event);
	return () => {
		clearInterval(timer);
		window.removeEventListener("mica-update", event);
	};
}

/** Before anything talks to a server: one that is being changed is left alone. */
export async function updateIsOver(): Promise<void> {
	while ((await askUpdate("state").catch(() => null))?.busy)
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
}

export const isUpdating = (update: UpdateState | null): boolean =>
	!!update?.busy && update.version !== null;

/** What an update costs beyond the restart of the app, which somebody has to know first. */
export type UpdateQuestion = { label?: string; details: string[] };

export function updateQuestion(only: "update" | "update-app"): UpdateQuestion | null {
	const { update } = useUpdate.getState();
	if (!update) return null;
	const { activeConnection, activity, status } = useStore.getState();
	const here = isLocalServer(useLocalServer.getState().local, activeConnection?.serverUrl);
	const connected = here && status === "open";
	const working = Object.values(activity).filter((active) => active === true).length;
	const details: string[] = [];
	let label: string | undefined;
	if (update.server && only === "update" && (!connected || working > 0)) {
		if (connected) label = `${working} ${working === 1 ? "session is" : "sessions are"} working`;
		details.push(
			connected
				? "Commands that are running are cut off. The agents go on after the update."
				: "Commands that are running on the server on this PC are cut off. The agents go on after the update.",
		);
	}
	if (
		update.app &&
		activeConnection &&
		!here &&
		update.protocol !== null &&
		update.protocol !== PROTOCOL_VERSION
	)
		details.push(
			`This app cannot connect to ${activeConnection.name} afterwards until that server is updated too.`,
		);
	return details.length > 0 ? { ...(label ? { label } : {}), details } : null;
}

/** From a click. Goes straight on when there is nothing to ask. */
export async function startUpdate(only: "update" | "update-app"): Promise<void> {
	if (updateQuestion(only)) useUpdate.setState({ asking: only });
	else await runUpdate(only);
}

export async function runUpdate(only: "update" | "update-app"): Promise<void> {
	try {
		await askUpdate(only);
	} catch (cause) {
		const { title, message } = problemOf(cause);
		throw new Error(message || title);
	}
}
