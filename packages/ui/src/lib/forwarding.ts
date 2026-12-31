/*
 * Port forwarding through the desktop shell.
 *
 * Only the desktop app can open a local listener, so it exposes a bridge on `globalThis`
 * and a browser tab has none. Forwarding is one click with no port to pick: the local
 * port defaults to the remote number, and when that number is taken locally the next
 * free one is used and the substitution is reported, never asked about.
 */

export type ForwardingStart = {
	serverUrl: string;
	credential: string;
	serviceId: string;
	remotePort: number;
	localPort?: number;
};

export type ForwardingMapping = {
	requestId: string;
	localPort: number;
	url: string;
};

export type ForwardingBridge = {
	start: (options: ForwardingStart) => Promise<ForwardingMapping>;
	/** Without an id, every mapping this shell holds. */
	stop: (requestId?: string) => Promise<void>;
	open: (mapping: ForwardingMapping) => Promise<void>;
};

/** A mapping plus the port that was asked for, so `3000 taken` can be printed. */
export type ForwardedPort = ForwardingMapping & { remotePort: number; requestedPort: number };

/** How many consecutive local ports are tried before the failure is reported. */
export const FORWARDING_PORT_ATTEMPTS = 20;
const MAX_PORT = 65_535;

export function forwardingBridge(): ForwardingBridge | undefined {
	return (globalThis as { __micaPreview?: ForwardingBridge }).__micaPreview;
}

/**
 * The shell's own words for a local bind that lost to another process.
 *
 * Anything else — a refused credential, a server without tunnelling, a dead socket —
 * would fail the same way on the next port too, so it is not retried.
 */
export function isPortTakenError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /cannot bind/i.test(message);
}

export function forwardingErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Forward `remotePort` to the same local number, or to the next free one above it.
 *
 * Walks upward one port at a time, stopping at the first bind that succeeds. The
 * returned `requestedPort` is what was asked for; when it differs from `localPort`, the
 * caller says so beside the URL.
 */
export async function forwardWithFallback(
	bridge: Pick<ForwardingBridge, "start">,
	start: Omit<ForwardingStart, "localPort">,
	attempts = FORWARDING_PORT_ATTEMPTS,
): Promise<ForwardedPort> {
	const last = Math.min(start.remotePort + Math.max(1, attempts) - 1, MAX_PORT);
	for (let localPort = start.remotePort; localPort <= last; localPort += 1) {
		try {
			const mapping = await bridge.start({ ...start, localPort });
			return { ...mapping, remotePort: start.remotePort, requestedPort: start.remotePort };
		} catch (error) {
			if (!isPortTakenError(error) || localPort === last) throw error;
		}
	}
	throw new Error(`No free local port from ${start.remotePort} to ${last}`);
}
