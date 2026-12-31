import type { DeviceIdentity } from "@mica/protocol";
import { safeStorage } from "./safe-storage.ts";

export const CONNECTIONS_STORAGE_KEY = "mica.connections.v1";
export const LAST_CONNECTION_STORAGE_KEY = "mica.connections.last.v1";

export type ConnectionProfile = {
	id: string;
	name: string;
	serverUrl: string;
	device: DeviceIdentity;
	credential: string;
	serverFilesAreLocal: boolean;
	lastConnectedAt: number;
};

/**
 * Return the canonical root URL accepted by the connection screen.
 *
 * Credentials, query strings, fragments, and paths are deliberately rejected. A
 * plain HTTP connection is only safe for local development; remote connections
 * must use HTTPS so the credential is not sent in clear text.
 */
export function normalizeServerUrl(input: string): string {
	if (typeof input !== "string") throw new Error("Server URL must be a URL");
	const value = input.trim();
	if (!value) throw new Error("Server URL is required");

	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error("Server URL must be a valid URL");
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error("Server URL must use http or https");
	}
	if (parsed.username || parsed.password) {
		throw new Error("Server URL must not contain credentials");
	}
	if (parsed.search || parsed.hash || /[?#]/.test(value)) {
		throw new Error("Server URL must not contain a query or fragment");
	}
	// URL normalizes the root path to "/". Any non-root path is unsupported.
	if (parsed.pathname !== "/") {
		throw new Error("Server URL must be a root URL without a path");
	}
	if (parsed.protocol === "http:" && !isLocalHostname(parsed.hostname)) {
		throw new Error("Remote server URLs must use https");
	}
	return parsed.origin;
}

export function socketUrlForServer(serverUrl: string): string {
	const root = normalizeServerUrl(serverUrl);
	const parsed = new URL(root);
	const scheme = parsed.protocol === "https:" ? "wss:" : "ws:";
	return `${scheme}//${parsed.host}/ws`;
}

export function loadConnections(storage?: Storage): ConnectionProfile[] {
	const raw = safeStorage(storage).getItem(CONNECTIONS_STORAGE_KEY);
	if (typeof raw !== "string") return [];
	try {
		const decoded: unknown = JSON.parse(raw);
		if (!Array.isArray(decoded)) return [];
		return decoded.flatMap((candidate) => {
			const profile = parseProfile(candidate);
			return profile ? [profile] : [];
		});
	} catch {
		return [];
	}
}

export function saveConnections(profiles: readonly ConnectionProfile[], storage?: Storage): void {
	const valid = profiles.flatMap((profile) => {
		const parsed = parseProfile(profile);
		return parsed ? [parsed] : [];
	});
	safeStorage(storage).setItem(CONNECTIONS_STORAGE_KEY, JSON.stringify(valid));
}

export function loadLastConnection(storage?: Storage): string | null {
	const raw = safeStorage(storage).getItem(LAST_CONNECTION_STORAGE_KEY);
	if (typeof raw !== "string" || !raw.trim()) return null;
	return loadConnections(storage).some((profile) => profile.id === raw) ? raw : null;
}

export function saveLastConnection(id: string, storage?: Storage): void {
	if (
		typeof id !== "string" ||
		!id.trim() ||
		!loadConnections(storage).some((profile) => profile.id === id)
	) {
		safeStorage(storage).removeItem(LAST_CONNECTION_STORAGE_KEY);
		return;
	}
	safeStorage(storage).setItem(LAST_CONNECTION_STORAGE_KEY, id);
}

export function removeLastConnection(storage?: Storage): void {
	safeStorage(storage).removeItem(LAST_CONNECTION_STORAGE_KEY);
}

export function saveConnection(profile: ConnectionProfile, storage?: Storage): void {
	const current = loadConnections(storage).filter((candidate) => candidate.id !== profile.id);
	current.push(profile);
	saveConnections(current, storage);
}

export function removeConnection(id: string, storage?: Storage): void {
	const current = loadConnections(storage);
	saveConnections(
		current.filter((profile) => profile.id !== id),
		storage,
	);
	if (loadLastConnection(storage) === id) removeLastConnection(storage);
}

export function createConnectionProfile(input: Omit<ConnectionProfile, "id">): ConnectionProfile {
	return { id: crypto.randomUUID(), ...input };
}

function isLocalHostname(hostname: string): boolean {
	const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function parseProfile(value: unknown): ConnectionProfile | null {
	if (!isRecord(value)) return null;
	if (
		typeof value.id !== "string" ||
		!value.id ||
		typeof value.name !== "string" ||
		!value.name ||
		typeof value.serverUrl !== "string" ||
		typeof value.credential !== "string" ||
		!value.credential ||
		typeof value.serverFilesAreLocal !== "boolean" ||
		typeof value.lastConnectedAt !== "number" ||
		!Number.isFinite(value.lastConnectedAt) ||
		!isDeviceIdentity(value.device)
	) {
		return null;
	}
	let serverUrl: string;
	try {
		serverUrl = normalizeServerUrl(value.serverUrl);
	} catch {
		return null;
	}
	return {
		id: value.id,
		name: value.name,
		serverUrl,
		device: {
			id: value.device.id,
			name: value.device.name,
			createdAt: value.device.createdAt,
		},
		credential: value.credential,
		serverFilesAreLocal: value.serverFilesAreLocal,
		lastConnectedAt: value.lastConnectedAt,
	};
}

function isDeviceIdentity(value: unknown): value is DeviceIdentity {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.name === "string" &&
		value.name.length > 0 &&
		typeof value.createdAt === "number" &&
		Number.isFinite(value.createdAt)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}
