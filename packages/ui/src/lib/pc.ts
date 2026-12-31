import type { ExecutionTarget, PcAccess, PcHost } from "@mica/protocol";

/** What a PC session's header says about the PC it works on. */
export type PcSessionState = "none" | "waiting" | "connected" | "offline" | "denied" | "ended";

/**
 * An ended or denied grant outranks the connection, because nothing runs either way. A
 * grant survives a dropped connection, so an offline PC reads as offline whatever it holds.
 */
export function pcSessionState(
	target: ExecutionTarget,
	hosts: readonly PcHost[],
	access: PcAccess | undefined,
): PcSessionState {
	if (access === "ended" || access === "denied") return access;
	if (!hosts.some((host) => host.deviceId === target.deviceId)) return "offline";
	if (access === "granted") return "connected";
	return access ?? "none";
}

/** What the user is told before access is revoked, from a session or from its project. */
export const revokeDetail = (project: boolean): string =>
	`${project ? "All of the project's work on this PC" : "The agent"} stops at once. Files it changed and software it installed stay.`;

export const PC_STATE_LABEL: Record<PcSessionState, { dot: string; word?: string }> = {
	none: { dot: "status-dot--idle" },
	waiting: { dot: "status-dot--blocked", word: "waiting for approval" },
	connected: { dot: "status-dot--finished", word: "connected" },
	offline: { dot: "status-dot--failed", word: "offline" },
	denied: { dot: "status-dot--idle", word: "denied" },
	ended: { dot: "status-dot--idle", word: "access ended" },
};
