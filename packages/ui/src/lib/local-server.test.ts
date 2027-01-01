import { afterEach, beforeEach, expect, test } from "bun:test";
import { useStore } from "../store.ts";
import type { MicaClient } from "./client.ts";
import { type ConnectionProfile, loadConnections, saveConnections } from "./connections.ts";
import {
	clearSetupResult,
	completeSetup,
	isLocalServer,
	type LocalState,
	loadSetupResult,
	startLocal,
	useLocalServer,
} from "./local-server.ts";

const OLD = "http://127.0.0.1:30141";
const NEW = "http://127.0.0.1:30143";
const names = ["window", "localStorage"] as const;
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

const state: LocalState = {
	offered: true,
	url: OLD,
	movingTo: null,
	running: false,
	pending: true,
	access: true,
	withWsl: false,
	withRestart: false,
	withGit: true,
	gitFailed: true,
	amd: false,
	setup: {
		phase: "ready",
		done: 0,
		total: 0,
		stopping: false,
		problem: null,
		pairing: { code: "CODE", url: OLD, identity: { name: "Ann", email: "ann@example.com" } },
	},
};
const profile = (id: string, serverUrl: string): ConnectionProfile => ({
	id,
	name: id,
	serverUrl,
	device: { id: "app", name: "This PC", createdAt: 1 },
	credential: "pch_secret",
	serverFilesAreLocal: false,
	lastConnectedAt: 0,
});

let asked: string[];
let answers: Record<string, unknown>;
const client = {
	send: async ({ command }: { command: string }) => {
		asked.push(command);
		if (command === "setGitIdentity") throw new Error("refused");
		return { code: "RUNNER" };
	},
} as unknown as MicaClient;

beforeEach(() => {
	asked = [];
	answers = { state, allow: true, finish: null };
	const saved = new Map<string, string>();
	const localStorage = {
		getItem: (key: string) => saved.get(key) ?? null,
		setItem: (key: string, value: string) => void saved.set(key, value),
		removeItem: (key: string) => void saved.delete(key),
	};
	const pc = {
		settings: { home: "C:\\Users\\ann", roots: [] },
		chosen: false,
		running: true,
		connected: true,
		refused: false,
		always: false,
	};
	const window = {
		__micaLocalServer: async ({ op }: { op: string }) => {
			asked.push(op);
			const answer = answers[op];
			if (answer instanceof Error) throw answer;
			return answer;
		},
		__micaPc: {
			runner: async ({ op, allowed }: { op: string; allowed?: boolean }) => {
				if (op !== "state") asked.push(`runner ${op}${allowed === false ? " off" : ""}`);
				return { ...pc, paired: op !== "state", allowed: op !== "state" && allowed !== false };
			},
			oldSettings: async () => null,
			pickFolder: async () => null,
		},
	};
	for (const [name, value] of Object.entries({ window, localStorage }))
		Object.defineProperty(globalThis, name, { configurable: true, value });
	useStore.setState({
		client,
		thisPcError: null,
		thisPc: { ...pc, paired: false, allowed: false },
	});
});
afterEach(() => {
	useStore.setState({ client: null, thisPc: null, thisPcError: null });
	useLocalServer.setState({ local: null, status: null });
	names.forEach((name, index) => {
		const old = before[index];
		if (old) Object.defineProperty(globalThis, name, old);
		else Reflect.deleteProperty(globalThis, name);
	});
});

test("a setup pairs the runner before it asks for always, and a refused name does not stop it", async () => {
	const result = await completeSetup(client, profile("local", OLD), state);
	expect(asked).toEqual([
		"setGitIdentity",
		"createRunnerPairingCode",
		"runner pair",
		"allow",
		"finish",
	]);
	expect(result).toEqual({ gitFailed: true, accessError: null });
	// The app can end at `finish`, and the next start still has to say it.
	expect(loadSetupResult()).toEqual(result);
	clearSetupResult();
	expect(loadSetupResult()).toBeNull();
});

test("without the last word of Windows the access is off, and the setup still ends", async () => {
	answers.allow = false;
	await completeSetup(client, profile("local", OLD), state);
	expect(asked.slice(-3)).toEqual(["allow", "runner allow off", "finish"]);

	answers.allow = new Error("The runner is too old");
	const { accessError } = await completeSetup(client, profile("local", OLD), state);
	expect(accessError).toBe("The runner is too old");
	expect(asked.slice(-2)).toEqual(["runner allow off", "finish"]);
});

test("a server at another address takes its connections along, and no others", async () => {
	saveConnections([profile("local", OLD), profile("other", "https://mica.example")]);
	answers.start = { url: NEW, from: OLD, version: "1.0.0" };
	answers.state = { ...state, movingTo: NEW };
	expect(await startLocal()).toBe(NEW);
	expect(loadConnections().map(({ id, serverUrl }) => [id, serverUrl])).toEqual([
		["other", "https://mica.example"],
		["local", NEW],
	]);
	// Both are it, until the runner has moved too.
	const { local } = useLocalServer.getState();
	expect([OLD, NEW, "https://mica.example"].map((url) => isLocalServer(local, url))).toEqual([
		true,
		true,
		false,
	]);
});
