/*
 * The mica server on this PC, which only the desktop app on Windows can set up and run. The work
 * is done in Rust (`src-tauri/src/local.rs`). The page asks for one of these operations and never
 * names an address, a file or how agents are allowed.
 */
import type { GitIdentity } from "@mica/protocol";
import { create } from "zustand";
import { useStore } from "../store.ts";
import type { MicaClient } from "./client.ts";
import { type ConnectionProfile, loadConnections, saveConnection } from "./connections.ts";
import { safeStorage } from "./safe-storage.ts";
import { allowThisPc, leaveServer, messageOf, refuseThisPc } from "./this-pc.ts";

export type LocalProblem = { code: string; title: string; message: string };

export type SetupPhase = "wsl" | "restart" | "git" | "download" | "start" | "ready";

export type LocalPairing = {
	code: string;
	url: string;
	identity: Required<Pick<GitIdentity, "name" | "email">> | null;
};

export type LocalState = {
	/** This app can download a server of its own version. */
	offered: boolean;
	url: string | null;
	/** Its new address, until the app's connection and the runner are there. */
	movingTo: string | null;
	running: boolean;
	pending: boolean;
	access: boolean;
	withWsl: boolean;
	withRestart: boolean;
	withGit: boolean;
	gitFailed: boolean;
	amd: boolean;
	setup: {
		phase: SetupPhase | null;
		done: number;
		total: number;
		stopping: boolean;
		problem: LocalProblem | null;
		pairing: LocalPairing | null;
	};
};

export type LocalCheck = {
	next: string;
	wsl: "ready" | "missing" | "outdated" | "feature_off" | "restart_needed";
	freeBytes: number;
	neededBytes: number;
	needsBase: boolean;
	problem: LocalProblem | null;
	git: { found: boolean; name: string; email: string };
};

export type LocalStatus = { state: string; version?: string };

type Answers = {
	state: LocalState;
	check: LocalCheck;
	status: LocalStatus;
	resume: LocalState;
	"stop-setup": LocalState;
	allow: boolean;
	finish: null;
	start: { url: string; from: string | null; version: string };
	moved: LocalState;
	stop: LocalStatus;
	"restart-pc": null;
	"storage-settings": null;
};

type Request =
	| { op: keyof Answers }
	| { op: "setup"; access: boolean; name: string; email: string; installGit: boolean }
	| { op: "remove"; wipe: boolean };

declare global {
	interface Window {
		__micaLocalServer?: (request: Request) => Promise<unknown>;
	}
}

export const hasLocalServer = (): boolean =>
	typeof window !== "undefined" && !!window.__micaLocalServer;

/** Null where the app cannot have one, and before the first answer. */
export const useLocalServer = create<{ local: LocalState | null; status: LocalStatus | null }>(
	() => ({ local: null, status: null }),
);

export function problemOf(cause: unknown): LocalProblem {
	if (typeof cause === "object" && cause !== null && "code" in cause && "title" in cause)
		return cause as LocalProblem;
	return {
		code: "unexpected",
		title: "The server could not be set up",
		message: messageOf(cause),
	};
}

async function send(request: Request): Promise<unknown> {
	if (!window.__micaLocalServer) throw new Error("This app cannot run a server");
	return window.__micaLocalServer(request);
}

export const askLocal = <Op extends keyof Answers>(op: Op): Promise<Answers[Op]> =>
	send({ op }) as Promise<Answers[Op]>;

export async function refreshLocal(): Promise<LocalState> {
	const local = await askLocal("state");
	useLocalServer.setState({ local });
	return local;
}

export async function refreshLocalStatus(): Promise<void> {
	useLocalServer.setState({ status: await askLocal("status") });
}

export async function changeSetup(
	request: Extract<Request, { op: "setup" }> | { op: "resume" | "stop-setup" },
): Promise<void> {
	useLocalServer.setState({ local: (await send(request)) as LocalState });
}

export const isLocalServer = (local: LocalState | null, serverUrl: string | undefined): boolean =>
	!!local && !!serverUrl && (serverUrl === local.url || serverUrl === local.movingTo);

/** Start it, and take the saved connections along when it has another address. */
export async function startLocal(): Promise<string> {
	const { url, from, version } = await askLocal("start");
	if (from) {
		for (const profile of loadConnections().filter(({ serverUrl }) => serverUrl === from)) {
			// What is left of the old address is removed with `moved`.
			await leaveServer(profile, url).catch(() => undefined);
			saveConnection({ ...profile, serverUrl: url });
		}
	}
	useLocalServer.setState({ status: { state: "running", version } });
	await refreshLocal();
	return url;
}

/** What the first open after a setup has to do and say. Kept, because the app may end before. */
export type SetupResult = { gitFailed: boolean; accessError: string | null };
const RESULT_KEY = "mica.local-setup-result.v1";

export function loadSetupResult(): SetupResult | null {
	const saved = safeStorage().getItem(RESULT_KEY);
	return typeof saved === "string" ? (JSON.parse(saved) as SetupResult) : null;
}

export function clearSetupResult(): void {
	safeStorage().removeItem(RESULT_KEY);
}

const RUNNER_MS = 30_000;

/** Every connection looks at this PC first, and the runner can be at work for only one caller. */
async function thisPcLoaded(client: MicaClient): Promise<void> {
	const until = Date.now() + RUNNER_MS;
	for (;;) {
		const state = useStore.getState();
		if (state.client !== client) throw new Error("The connection to the server was lost");
		if (state.thisPc) return;
		if (state.thisPcError) throw new Error(state.thisPcError);
		if (Date.now() > until) throw new Error("mica-runner does not answer");
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
}

/** Let agents of the server on this PC use its Windows folders, without a question each time. */
export async function allowLocal(
	client: MicaClient | null,
	profile: ConnectionProfile,
	thisPc: NonNullable<ReturnType<typeof useStore.getState>["thisPc"]>,
): Promise<NonNullable<ReturnType<typeof useStore.getState>["thisPc"]>> {
	const allowed = await allowThisPc(client as MicaClient, profile, thisPc);
	if (allowed.always) return allowed;
	// There is no state "allowed, but ask".
	const always = await askLocal("allow").catch(async (cause: unknown) => {
		await refuseThisPc(profile.serverUrl).catch(() => undefined);
		throw cause;
	});
	return always ? { ...allowed, always } : refuseThisPc(profile.serverUrl);
}

/** What only the page can do, because it has the app's credential. Nothing here costs the server. */
export async function completeSetup(
	client: MicaClient,
	profile: ConnectionProfile,
	{ access, gitFailed, setup }: LocalState,
): Promise<SetupResult> {
	const identity = setup.pairing?.identity;
	if (identity)
		await client.send({ command: "setGitIdentity", ...identity }).catch(() => undefined);
	let accessError: string | null = null;
	if (access) {
		try {
			await thisPcLoaded(client);
			const { thisPc } = useStore.getState();
			if (!thisPc) throw new Error("mica-runner does not answer");
			const next = await allowLocal(client, profile, thisPc);
			if (useStore.getState().client === client) useStore.setState({ thisPc: next });
		} catch (cause) {
			accessError = problemOf(cause).message;
		}
	}
	const result = { gitFailed, accessError };
	safeStorage().setItem(RESULT_KEY, JSON.stringify(result));
	await askLocal("finish");
	return result;
}

/** A failure is a notice in `ConfirmDialog`, which reads messages. */
export async function stopLocal(): Promise<void> {
	await askLocal("stop").catch(rethrow);
	useLocalServer.setState({ status: { state: "stopped" } });
}

export async function removeLocal(wipe: boolean): Promise<void> {
	await send({ op: "remove", wipe }).catch(rethrow);
	useLocalServer.setState({ status: null });
	await refreshLocal();
}

function rethrow(cause: unknown): never {
	const { title, message } = problemOf(cause);
	throw new Error(message || title);
}
