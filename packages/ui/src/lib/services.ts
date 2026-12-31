/*
 * What the services surfaces read off a `ServiceInfo`.
 *
 * The server reports several statuses and a list of owned ports. The surfaces draw fewer
 * things than that: a process is live or it is not, it has a port or it does not, and when
 * it is gone it settled, failed or was put down. Everything here folds the protocol's shape
 * into those distinctions, so the header mark, the pane row and the transcript row agree.
 */

import type { ServiceInfo } from "@mica/protocol";

/** A process that still exists, whether or not it has a port yet. */
export function isLive(service: ServiceInfo): boolean {
	return service.status === "starting" || service.status === "running";
}

/** The service owns this port right now, so a forwarding to it has a target. */
export function hasLivePort(service: ServiceInfo, port: number): boolean {
	return isLive(service) && service.ports.includes(port);
}

/**
 * The one port a forwarding talks about.
 *
 * The server sorts a service's ports ascending, so the first is the lowest: for a dev server
 * that is the page, with an HMR socket or an inspector above it.
 */
export function primaryPort(service: ServiceInfo): number | undefined {
	return service.ports[0];
}

/** `Ready`, `Running`, `Exit 1`, `Interrupted`: the trailing word of a row. */
export function statusLabel(service: ServiceInfo): string {
	switch (service.status) {
		case "starting":
			return "Starting";
		case "running":
			return service.kind === "service" && service.ports.length > 0 ? "Ready" : "Running";
		case "interrupted":
			return "Interrupted";
		case "stopped":
			return "Stopped";
		default:
			return service.exitCode === undefined ? "Failed" : `Exit ${service.exitCode}`;
	}
}

export type StatusTone = "live" | "settled" | "failed" | "idle";

/** Running is the facet chip, a clean exit green, a failure red; a stop or interruption is quiet. */
export function statusTone(service: ServiceInfo): StatusTone {
	if (isLive(service)) return "live";
	if (service.status === "failed") return "failed";
	if (service.status === "exited") return service.exitCode === 0 ? "settled" : "failed";
	return "idle";
}

/** A long-running service that died on its own, as opposed to a job that failed. */
function isCrashedService(service: ServiceInfo): boolean {
	return service.kind === "service" && statusTone(service) === "failed";
}

/** Live first, oldest first so a row keeps its place; then the most recently finished. */
export function byRecency(services: readonly ServiceInfo[]): ServiceInfo[] {
	const live = services.filter(isLive).sort((a, b) => a.startedAt - b.startedAt);
	const finished = services
		.filter((service) => !isLive(service))
		.sort((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt));
	return [...live, ...finished];
}

/**
 * What `listServices` returns for a session: its own work, and its project's. `projectId` is
 * the one that list reported; until it has, only the session's own work is known to belong.
 */
export function visibleServices(
	services: Readonly<Record<string, ServiceInfo>>,
	sessionId: string | null,
	projectId: string | undefined,
): ServiceInfo[] {
	if (sessionId === null) return [];
	return Object.values(services).filter(
		(service) =>
			service.sessionId === sessionId ||
			(projectId !== undefined && service.projectId === projectId),
	);
}

export type HeaderMark = {
	/** Live ports, each the local one when this desktop forwards it. */
	ports: { port: number; forwarded: boolean }[];
	/** Live ports past the ones drawn, as `+N`. */
	extra: number;
	/** Services that crashed and were not brought back, newest first. */
	crashed: string[];
};

const MARK_PORTS = 3;

/**
 * The mark the session header carries, or `null` when the slot collapses.
 *
 * Every live port of the project, a forwarded one first, then any crashed service by name
 * so the header still says the one thing you would otherwise have to go and check. A stop
 * or a clean exit leaves no mark: nothing is running and nothing went wrong.
 */
export function headerMark(
	services: readonly ServiceInfo[],
	forwardedPorts: ReadonlyMap<string, number>,
): HeaderMark | null {
	const live = services
		.filter((service) => isLive(service) && service.ports.length > 0)
		.sort((left, right) => {
			const leftForwarded = forwardedPorts.has(left.id) ? 0 : 1;
			const rightForwarded = forwardedPorts.has(right.id) ? 0 : 1;
			return leftForwarded - rightForwarded || left.startedAt - right.startedAt;
		})
		.map((service) => {
			const local = forwardedPorts.get(service.id);
			return { port: local ?? (service.ports[0] as number), forwarded: local !== undefined };
		});
	const crashed = services
		.filter(isCrashedService)
		.sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0))
		.map((service) => service.name);
	if (live.length === 0 && crashed.length === 0) return null;
	return {
		ports: live.slice(0, MARK_PORTS),
		extra: Math.max(0, live.length - MARK_PORTS),
		crashed,
	};
}

/** `40s`, `12m`, `1h 05m`, `2d 3h`: the shortest form that still reads as a span. */
export function formatDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1_000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
	const days = Math.floor(hours / 24);
	const restHours = hours % 24;
	return restHours > 0 ? `${days}d ${restHours}h` : `${days}d`;
}

/** How long ago a finished service ended. */
export function endedAgo(service: ServiceInfo, now: number): string {
	return `${formatDuration(now - (service.finishedAt ?? now))} ago`;
}
