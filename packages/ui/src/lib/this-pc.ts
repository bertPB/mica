/*
 * The PC this desktop app runs on. `mica-runner` does the work of agents there, with or without
 * this window. The page only says which servers may use the PC, and which folders it offers.
 */
import { type PairingCodeResult, type PcHostSettings, WindowsPathSchema } from "@mica/protocol";
import { CommandError, type MicaClient } from "./client.ts";
import { type ConnectionProfile, loadConnections } from "./connections.ts";
import { safeStorage } from "./safe-storage.ts";

export type PcFolders = Omit<PcHostSettings, "allowed">;

/** What the runner answers about itself and one server. */
export type ThisPc = {
	settings: PcFolders;
	/** The folders were chosen by the user, not by default. */
	chosen: boolean;
	paired: boolean;
	allowed: boolean;
	/** Without being asked about each conversation. */
	always: boolean;
	running: boolean;
	connected: boolean;
	/** Only pairing again helps. */
	refused: boolean;
	problem?: string;
	/** Under which id the server offers this PC. */
	deviceId?: string;
};

type Operation =
	| { op: "state" | "start" }
	| { op: "pair"; code: string; name: string }
	| { op: "allow"; allowed: boolean }
	| { op: "folders"; settings: PcFolders };

declare global {
	interface Window {
		__micaPc?: {
			runner(request: Operation & { server: string }): Promise<ThisPc | { error: string }>;
			/** What the app saved when it did this work itself. Null if it never did. */
			oldSettings(): Promise<PcHostSettings | null>;
			pickFolder(): Promise<string | null>;
		};
	}
}

/** Servers the app worked for itself, until the runner has taken over. */
const TO_TAKE_OVER = "mica.pc-servers.v1";
const CONNECT_MS = 10_000;

export const hasThisPc = (): boolean => typeof window !== "undefined" && !!window.__micaPc;

async function ask(server: string, operation: Operation): Promise<ThisPc> {
	const answer = await window.__micaPc?.runner({ server, ...operation });
	if (!answer) throw new Error("mica-runner is only for the desktop app on Windows");
	if ("error" in answer) throw new Error(answer.error);
	return answer;
}

export const readThisPc = (server: string): Promise<ThisPc> => ask(server, { op: "state" });

export const startThisPc = async (server: string): Promise<ThisPc> =>
	connected(server, await ask(server, { op: "start" }));

export const setPcFolders = (server: string, settings: PcFolders): Promise<ThisPc> =>
	ask(server, { op: "folders", settings });

export async function pickPcFolder(): Promise<string | null> {
	return WindowsPathSchema.safeParse(await window.__micaPc?.pickFolder()).data ?? null;
}

/** Give a runner that just started the time to reach the server. */
async function connected(server: string, state: ThisPc): Promise<ThisPc> {
	const until = Date.now() + CONNECT_MS;
	let now = state;
	while (now.allowed && !now.connected && !now.refused && Date.now() < until) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		now = await readThisPc(server);
	}
	return now;
}

export async function allowThisPc(
	client: MicaClient,
	{ serverUrl, device }: ConnectionProfile,
	state: ThisPc,
): Promise<ThisPc> {
	const next =
		state.paired && !state.refused
			? await ask(serverUrl, { op: "allow", allowed: true })
			: await ask(serverUrl, { op: "pair", code: await runnerCode(client), name: device.name });
	setToTakeOver(toTakeOver()?.filter((server) => server !== serverUrl));
	return connected(serverUrl, next);
}

async function runnerCode(client: MicaClient): Promise<string> {
	try {
		const { code } = await client.send<PairingCodeResult>({ command: "createRunnerPairingCode" });
		return code;
	} catch (error) {
		if (error instanceof CommandError && error.protocolError.code === "invalid_request")
			throw new Error("The mica server has to be updated before agents can work on this PC.");
		throw error;
	}
}

export async function refuseThisPc(serverUrl: string): Promise<ThisPc> {
	setToTakeOver(toTakeOver()?.filter((server) => server !== serverUrl));
	return ask(serverUrl, { op: "allow", allowed: false });
}

function toTakeOver(): string[] | undefined {
	const saved = safeStorage().getItem(TO_TAKE_OVER);
	return typeof saved === "string" ? JSON.parse(saved) : undefined;
}

function setToTakeOver(servers: string[] | undefined): void {
	if (servers) safeStorage().setItem(TO_TAKE_OVER, JSON.stringify(servers));
}

/** At the first start after the update, before a server can be added: later ones start off. */
export async function rememberOldServers(): Promise<void> {
	if (!window.__micaPc || toTakeOver()) return;
	const servers = loadConnections().map(({ serverUrl }) => serverUrl);
	const old = await window.__micaPc.oldSettings();
	if (!toTakeOver()) setToTakeOver(old?.allowed ? servers : []);
}

/** On every connection: start the runner if it should run, and take over what the app did before. */
export async function openThisPc(
	client: MicaClient,
	profile: ConnectionProfile,
): Promise<{ thisPc: ThisPc; thisPcError: string | null }> {
	const { serverUrl } = profile;
	let thisPc = await readThisPc(serverUrl);
	try {
		thisPc = await startThisPc(serverUrl);
		const old = thisPc.chosen ? null : await window.__micaPc?.oldSettings();
		if (old) {
			const { allowed: _, ...folders } = old;
			thisPc = await setPcFolders(serverUrl, folders);
		}
		await rememberOldServers();
		if (toTakeOver()?.includes(serverUrl)) thisPc = await allowThisPc(client, profile, thisPc);
		return { thisPc, thisPcError: null };
	} catch (error) {
		return { thisPc, thisPcError: messageOf(error) };
	}
}

/**
 * Before a connection gets another address or is removed, because a server that is still allowed
 * then has no switch any more.
 */
export async function leaveServer(profile: ConnectionProfile, newUrl?: string): Promise<void> {
	const oldUrl = profile.serverUrl;
	if (!hasThisPc() || oldUrl === newUrl) return;
	if (loadConnections().some(({ id, serverUrl }) => id !== profile.id && serverUrl === oldUrl))
		return;
	const { allowed } = await readThisPc(oldUrl);
	const waits = toTakeOver() ?? [];
	// The new address is connected to next, and that takes it over.
	if (newUrl && (allowed || waits.includes(oldUrl))) setToTakeOver([...waits, newUrl]);
	if (allowed || waits.includes(oldUrl)) await refuseThisPc(oldUrl);
}

export const messageOf = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);
