import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PcHostSettings } from "@mica/protocol";
import { CommandError, type MicaClient } from "./client.ts";
import { type ConnectionProfile, removeConnection, saveConnection } from "./connections.ts";
import {
	allowThisPc,
	leaveServer,
	openThisPc,
	readThisPc,
	refuseThisPc,
	rememberOldServers,
	type ThisPc,
} from "./this-pc.ts";

const A = "https://a.example";
const B = "https://b.example";
const home = "C:\\Users\\you";

/** What `mica-runner app` does, as far as the page can see. */
function runner(old: PcHostSettings | null = null) {
	const servers = new Map<string, { paired: boolean; allowed: boolean; refused: boolean }>();
	let folders: ThisPc["settings"] | null = null;
	const asked: string[] = [];
	const bridge: NonNullable<Window["__micaPc"]> = {
		async runner(request) {
			const entry = servers.get(request.server) ?? {
				paired: false,
				allowed: false,
				refused: false,
			};
			asked.push(`${request.op} ${request.server}`);
			if (request.op === "pair") {
				if (request.code !== "CODE") return { error: "Wrong code" };
				Object.assign(entry, { paired: true, allowed: true, refused: false });
			}
			if (request.op === "allow") entry.allowed = entry.paired && request.allowed;
			if (request.op === "folders") folders = request.settings;
			if (entry.paired) servers.set(request.server, entry);
			return {
				...entry,
				always: false,
				settings: folders ?? { home, roots: [] },
				chosen: folders !== null,
				running: entry.allowed,
				connected: entry.allowed && !entry.refused,
			};
		},
		oldSettings: async () => old,
		pickFolder: async () => null,
	};
	return { bridge, servers, asked };
}

const client = {
	send: async ({ command }: { command: string }) => {
		if (command !== "createRunnerPairingCode") throw new Error(command);
		return { code: "CODE" };
	},
} as unknown as MicaClient;
const oldServer = {
	send: async () => {
		throw new CommandError({ code: "invalid_request", message: "[zod]", retryable: false });
	},
} as unknown as MicaClient;

const profile = (serverUrl: string): ConnectionProfile => ({
	id: serverUrl,
	name: "mica",
	serverUrl,
	device: { id: "app", name: "Desktop", createdAt: 1 },
	credential: "pch_secret",
	serverFilesAreLocal: false,
	lastConnectedAt: 0,
});

const names = ["window", "localStorage"] as const;
const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));

function open(pc: ReturnType<typeof runner>): typeof pc {
	Object.defineProperty(globalThis, "window", {
		configurable: true,
		value: { __micaPc: pc.bridge },
	});
	return pc;
}

beforeEach(() => {
	const values = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => values.get(key) ?? null,
			setItem: (key: string, value: string) => void values.set(key, value),
			removeItem: (key: string) => void values.delete(key),
		},
	});
	saveConnection(profile(A));
});

afterEach(() => {
	for (const [index, name] of names.entries()) {
		const descriptor = before[index];
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
});

test("what the app did for its servers goes on, and a server added later starts off", async () => {
	const roots = ["C:\\Repos"];
	const pc = open(runner({ allowed: true, home, roots, defaultCloneFolder: "C:\\Repos" }));
	await rememberOldServers();
	saveConnection(profile(B));
	await rememberOldServers();

	expect((await openThisPc(client, profile(B))).thisPc.allowed).toBe(false);
	const { thisPc, thisPcError } = await openThisPc(client, profile(A));
	expect(thisPcError).toBeNull();
	expect(thisPc).toMatchObject({ allowed: true, connected: true });
	expect(thisPc.settings).toEqual({ home, roots, defaultCloneFolder: "C:\\Repos" });

	// Once, and not again after the user turned it off.
	await refuseThisPc(A);
	expect((await openThisPc(client, profile(A))).thisPc.allowed).toBe(false);
	expect(pc.asked.filter((asked) => asked.startsWith("pair"))).toEqual([`pair ${A}`]);
});

test("an app that did not allow agents leaves the PC off", async () => {
	open(runner({ allowed: false, home, roots: [] }));
	await rememberOldServers();
	expect((await openThisPc(client, profile(A))).thisPc.allowed).toBe(false);
});

test("a server that cannot give a code yet says so, and is taken over once it can", async () => {
	open(runner({ allowed: true, home, roots: [] }));
	await rememberOldServers();
	const opened = await openThisPc(oldServer, profile(A));
	expect(opened.thisPc.allowed).toBe(false);
	expect(opened.thisPcError).toContain("has to be updated");
	expect((await openThisPc(client, profile(A))).thisPc.allowed).toBe(true);
});

test("a runner that is paired is only turned on, and one that was refused gets a new code", async () => {
	const pc = open(runner());
	const entry = { paired: true, allowed: false, refused: false };
	pc.servers.set(A, entry);
	await allowThisPc(oldServer, profile(A), await readThisPc(A));
	expect(entry.allowed).toBe(true);
	entry.refused = true;
	const state = await allowThisPc(client, profile(A), await readThisPc(A));
	expect(state).toMatchObject({ refused: false, connected: true });
});

test("a server the app no longer knows loses the PC, and a new address gets it", async () => {
	const pc = open(runner({ allowed: true, home, roots: [] }));
	await rememberOldServers();
	await openThisPc(client, profile(A));

	const second = { ...profile(A), id: "second" };
	saveConnection(second);
	await leaveServer(profile(A));
	expect(pc.servers.get(A)?.allowed).toBe(true);
	removeConnection(A);

	await leaveServer(second, B);
	expect(pc.servers.get(A)?.allowed).toBe(false);
	expect((await openThisPc(client, profile(B))).thisPc.allowed).toBe(true);
});
