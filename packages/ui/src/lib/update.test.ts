import { afterEach, beforeEach, expect, test } from "bun:test";
import { PROTOCOL_VERSION } from "@mica/protocol";
import { useStore } from "../store.ts";
import type { ConnectionProfile } from "./connections.ts";
import { type LocalState, useLocalServer } from "./local-server.ts";
import {
	isUpdating,
	runUpdate,
	startUpdate,
	type UpdateState,
	updateQuestion,
	useUpdate,
	watchUpdate,
} from "./update.ts";

const LOCAL = "http://127.0.0.1:30141";
const ready: UpdateState = {
	own: "1.1.0",
	phase: "ready",
	busy: false,
	looking: false,
	version: "1.2.0",
	protocol: PROTOCOL_VERSION,
	server: true,
	app: true,
	done: 0,
	total: 0,
	problem: null,
	failed: null,
};
const before = Object.getOwnPropertyDescriptor(globalThis, "window");
let asked: string[] = [];
let answer: () => unknown = () => ready;

function connect(serverUrl: string, working: number): void {
	useStore.setState({
		status: "open",
		activeConnection: { name: "Dev server", serverUrl } as ConnectionProfile,
		activity: Object.fromEntries([...Array(working).keys()].map((id) => [String(id), true])),
	});
}

beforeEach(() => {
	asked = [];
	answer = () => ready;
	const window = Object.assign(new EventTarget(), {
		__micaUpdate: async (op: string) => {
			asked.push(op);
			return answer();
		},
	});
	Object.defineProperty(globalThis, "window", { configurable: true, value: window });
	useUpdate.setState({ update: ready, asking: null });
	useLocalServer.setState({ local: { url: LOCAL, movingTo: null } as LocalState });
});
afterEach(() => {
	if (before) Object.defineProperty(globalThis, "window", before);
	else Reflect.deleteProperty(globalThis, "window");
	useUpdate.setState({ update: null, asking: null });
	useLocalServer.setState({ local: null });
	useStore.setState({ status: "closed", activeConnection: null, activity: {} });
});

test("a click asks first when the update cuts off commands", async () => {
	connect(LOCAL, 2);
	await startUpdate("update");
	expect(asked).toEqual([]);
	expect(useUpdate.getState().asking).toBe("update");
	expect(updateQuestion("update")).toEqual({
		label: "2 sessions are working",
		details: ["Commands that are running are cut off. The agents go on after the update."],
	});

	connect(LOCAL, 0);
	expect(updateQuestion("update")).toBeNull();
	connect(LOCAL, 2);
	expect(updateQuestion("update-app")).toBeNull();
	useUpdate.setState({ update: { ...ready, server: false } });
	expect(updateQuestion("update")).toBeNull();
	await startUpdate("update");
	expect(asked).toEqual(["update"]);
});

test("another server than the local one is named only when it will not fit any more", () => {
	connect("https://dev.example", 3);
	// The sessions of the server on this PC are out of sight here.
	expect(updateQuestion("update")?.label).toBeUndefined();
	expect(updateQuestion("update")?.details).toHaveLength(1);
	useUpdate.setState({ update: { ...ready, server: false, protocol: PROTOCOL_VERSION + 1 } });
	expect(updateQuestion("update")?.details.join()).toContain("connect to Dev server afterwards");
	useUpdate.setState({ update: { ...ready, server: false, protocol: null } });
	expect(updateQuestion("update")).toBeNull();
});

test("a refused click says why", async () => {
	answer = () => {
		throw { code: "unexpected", title: "t", message: "No update is ready" };
	};
	await expect(runUpdate("update")).rejects.toThrow("No update is ready");
});

test("the page starts over when something was changed, and not after the first look", async () => {
	let reloads = 0;
	const stop = watchUpdate(() => reloads++);
	const say = async (update: UpdateState): Promise<void> => {
		answer = () => update;
		window.dispatchEvent(new Event("mica-update"));
		await new Promise((resolve) => setTimeout(resolve));
	};
	const starting: UpdateState = { ...ready, busy: true, phase: "unknown", version: null };
	await say(starting);
	expect(isUpdating(starting)).toBe(false);
	await say(ready);
	expect(reloads).toBe(0);
	await say({ ...ready, busy: true, phase: "server" });
	await say(ready);
	expect(reloads).toBe(1);
	stop();
});
