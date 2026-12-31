import { describe, expect, test } from "bun:test";
import type { DeviceIdentity } from "@mica/protocol";
import {
	CONNECTIONS_STORAGE_KEY,
	type ConnectionProfile,
	LAST_CONNECTION_STORAGE_KEY,
	loadConnections,
	loadLastConnection,
	normalizeServerUrl,
	removeConnection,
	saveConnection,
	saveLastConnection,
	socketUrlForServer,
} from "./connections.ts";

function storage(): Storage {
	const values = new Map<string, string>();
	return {
		getItem: (key) => values.get(key) ?? null,
		setItem: (key, value) => void values.set(key, value),
		removeItem: (key) => void values.delete(key),
		clear: () => values.clear(),
		key: () => null,
		length: 0,
	};
}

const device: DeviceIdentity = { id: "device-1", name: "Browser", createdAt: 1 };
const profile: ConnectionProfile = {
	id: "profile-1",
	name: "Dev server",
	serverUrl: "http://127.0.0.1:30141",
	device,
	credential: "pch_secret",
	serverFilesAreLocal: false,
	lastConnectedAt: 2,
};

describe("saved server connections", () => {
	test("normalizes root URLs and derives the WebSocket endpoint", () => {
		expect(normalizeServerUrl(" https://example.test/ ")).toBe("https://example.test");
		expect(socketUrlForServer("https://example.test")).toBe("wss://example.test/ws");
		expect(socketUrlForServer("http://localhost:30141")).toBe("ws://localhost:30141/ws");
	});

	test("rejects unsafe URL forms", () => {
		for (const value of [
			"https://user:pass@example.test",
			"https://example.test/path",
			"https://example.test/?query",
			"https://example.test/#fragment",
			"http://example.test",
		]) {
			expect(() => normalizeServerUrl(value)).toThrow();
		}
	});

	test("filters malformed profiles and invalid last ids", () => {
		const backing = storage();
		backing.setItem(
			CONNECTIONS_STORAGE_KEY,
			JSON.stringify([
				profile,
				{ ...profile, credential: 42 },
				{ ...profile, serverUrl: "https://host/path" },
			]),
		);
		backing.setItem(LAST_CONNECTION_STORAGE_KEY, "missing");
		expect(loadConnections(backing)).toEqual([profile]);
		expect(loadLastConnection(backing)).toBeNull();
	});

	test("saves, replaces, remembers, and removes a profile without printing its credential", () => {
		const backing = storage();
		saveConnection(profile, backing);
		saveLastConnection(profile.id, backing);
		expect(loadConnections(backing)).toEqual([profile]);
		expect(loadLastConnection(backing)).toBe(profile.id);
		removeConnection(profile.id, backing);
		expect(loadConnections(backing)).toEqual([]);
		expect(loadLastConnection(backing)).toBeNull();
	});
});
