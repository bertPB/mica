/*
 * The services the agent runs, and the ports this desktop forwards to them.
 *
 * One store for the whole connection. The server broadcasts every service change as a
 * global event, so this is mostly a mirror; the one list call on connect fills it, and
 * forwarding lives beside the services because a mapping is only meaningful while the
 * service it points at still owns the port.
 *
 * This module never imports the session store: the shell binds the client in from
 * outside, so the session store can hand `service.updated` events here without a cycle.
 */

import { type ServiceInfo, ServiceListResultSchema, ServiceLogsResultSchema } from "@mica/protocol";
import { create } from "zustand";
import type { MicaClient } from "./client.ts";
import {
	type ForwardedPort,
	forwardingBridge,
	forwardingErrorMessage,
	forwardWithFallback,
} from "./forwarding.ts";
import { hasLivePort, primaryPort } from "./services.ts";

export type ServiceLogQuery = { tail: number } | { pattern: string };

export type ForwardingProfile = { serverUrl: string; credential: string };

type ServicesState = {
	services: Record<string, ServiceInfo>;
	/** Each session's project, as its list reported it, so a new service lands in the right pane. */
	projects: Record<string, string>;
	/** The row the Services pane shows the log of. */
	selectedId: string | null;
	/** Bumped when something outside the pane asks for it to open on `selectedId`. */
	revealToken: number;
	loaded: boolean;
	/** The last list call's failure. */
	error: string | null;
	/** The last stop, restart or forwarding failure of each service, shown where it was asked for. */
	actionErrors: Record<string, string>;
	/** Forwardings this desktop holds, keyed by service id. One per service. */
	forwarding: Record<string, ForwardedPort>;
	/** A forward or unforward in flight, so the switch cannot be flipped twice. */
	busy: Record<string, true>;
	/** Present only in the desktop shell, where a local listener can be opened. */
	canForward: boolean;
	/** Point the store at a connection; a new revision drops everything held. */
	bind(
		client: MicaClient | null,
		revision: number,
		open: boolean,
		ensureLive?: (sessionId: string) => Promise<void>,
	): void;
	configureForwarding(profile: ForwardingProfile | null): void;
	load(sessionId?: string): Promise<void>;
	receive(service: ServiceInfo): void;
	select(serviceId: string | null): void;
	reveal(serviceId: string): void;
	/** Stop or restart on behalf of `sessionId`, which must be able to see the service. */
	stop(serviceId: string, sessionId: string): Promise<void>;
	restart(serviceId: string, sessionId: string): Promise<void>;
	logs(sessionId: string, serviceId: string, query: ServiceLogQuery): Promise<string>;
	forward(serviceId: string): Promise<void>;
	unforward(serviceId: string): Promise<void>;
	/** Forward the service's port if this desktop does not yet, then open it. */
	open(serviceId: string): Promise<void>;
	dismissError(): void;
};

let client: MicaClient | null = null;
let boundRevision = -1;
/** Bumped on every connection change, so a stale async result cannot land. */
let epoch = 0;
let profile: ForwardingProfile | null = null;
let ensureLive: ((sessionId: string) => Promise<void>) | undefined;
const inFlight = new Set<string>();
/*
 * Every `service.updated` takes the next number, so a list answer can tell which of its
 * records an event overtook while the request was out.
 */
let receivedCount = 0;
const receivedAt = new Map<string, number>();

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
	if (!(key in record)) return record;
	const next = { ...record };
	delete next[key];
	return next;
}

export const useServicesStore = create<ServicesState>((set, get) => {
	const setActionError = (serviceId: string, error: unknown) =>
		set((state) => ({
			actionErrors:
				error === null
					? without(state.actionErrors, serviceId)
					: { ...state.actionErrors, [serviceId]: forwardingErrorMessage(error) },
		}));

	const setBusy = (serviceId: string, value: boolean) =>
		set((state) => ({
			busy: value ? { ...state.busy, [serviceId]: true } : without(state.busy, serviceId),
		}));

	/** Drop a mapping whose target is gone, without waiting for anyone to look. */
	const reconcile = (serviceId: string, service: ServiceInfo | undefined) => {
		const mapping = get().forwarding[serviceId];
		if (!mapping) return;
		if (service && hasLivePort(service, mapping.remotePort)) return;
		void get().unforward(serviceId);
	};

	const send = async <T>(payload: Parameters<MicaClient["send"]>[0]): Promise<T> => {
		if (!client) throw new Error("not connected");
		return client.send<T>(payload);
	};

	const act = async (
		command: "stopService" | "restartService",
		serviceId: string,
		sessionId: string,
	) => {
		const startEpoch = epoch;
		setActionError(serviceId, null);
		try {
			await ensureLive?.(sessionId);
			const result = await send<{ service: ServiceInfo }>({ command, sessionId, serviceId });
			if (startEpoch === epoch) get().receive(result.service);
		} catch (error) {
			if (startEpoch === epoch) setActionError(serviceId, error);
		}
	};

	return {
		services: {},
		projects: {},
		selectedId: null,
		revealToken: 0,
		loaded: false,
		error: null,
		actionErrors: {},
		forwarding: {},
		busy: {},
		canForward: false,

		bind(nextClient, revision, open, nextEnsureLive) {
			ensureLive = nextEnsureLive;
			if (revision !== boundRevision) {
				boundRevision = revision;
				epoch += 1;
				inFlight.clear();
				const bridge = forwardingBridge();
				if (bridge && Object.keys(get().forwarding).length > 0) {
					// Every mapping belonged to the connection that just went away.
					void bridge.stop().catch(() => undefined);
				}
				receivedAt.clear();
				set({
					services: {},
					projects: {},
					actionErrors: {},
					forwarding: {},
					busy: {},
					loaded: false,
					error: null,
				});
			}
			client = nextClient;
			if (open && nextClient) void get().load();
		},

		configureForwarding(nextProfile) {
			profile = nextProfile;
			set({ canForward: nextProfile !== null && forwardingBridge() !== undefined });
		},

		async load(sessionId?: string) {
			const startEpoch = epoch;
			const startCount = receivedCount;
			try {
				const result = ServiceListResultSchema.parse(
					await send({ command: "listServices", ...(sessionId ? { sessionId } : {}) }),
				);
				if (startEpoch !== epoch) return;
				const project = result.projectId;
				const inScope = (service: ServiceInfo) =>
					sessionId === undefined ||
					service.sessionId === sessionId ||
					(project !== undefined && service.projectId === project);
				set((state) => {
					/*
					 * The list replaces what it covers, so a record it no longer reports has been
					 * swept; one an event brought in after the request started is newer and stays.
					 */
					const services: Record<string, ServiceInfo> = {};
					for (const [id, service] of Object.entries(state.services)) {
						if (!inScope(service) || (receivedAt.get(id) ?? 0) > startCount) services[id] = service;
					}
					for (const service of result.services) {
						if ((receivedAt.get(service.id) ?? 0) <= startCount) services[service.id] = service;
					}
					return {
						services,
						projects:
							sessionId && project ? { ...state.projects, [sessionId]: project } : state.projects,
						loaded: true,
						error: null,
					};
				});
				const services = get().services;
				for (const serviceId of Object.keys(get().forwarding))
					reconcile(serviceId, services[serviceId]);
			} catch (error) {
				if (startEpoch === epoch) set({ error: forwardingErrorMessage(error) });
			}
		},

		receive(service) {
			receivedCount += 1;
			receivedAt.set(service.id, receivedCount);
			set((state) => ({ services: { ...state.services, [service.id]: service } }));
			reconcile(service.id, service);
		},

		select(serviceId) {
			set({ selectedId: serviceId });
		},

		reveal(serviceId) {
			set((state) => ({ selectedId: serviceId, revealToken: state.revealToken + 1 }));
		},

		async stop(serviceId, sessionId) {
			await act("stopService", serviceId, sessionId);
		},

		async restart(serviceId, sessionId) {
			await act("restartService", serviceId, sessionId);
		},

		async logs(sessionId, serviceId, query) {
			const result = ServiceLogsResultSchema.parse(
				await send({ command: "serviceLogs", sessionId, serviceId, ...query }),
			);
			return result.output;
		},

		async forward(serviceId) {
			const bridge = forwardingBridge();
			const service = get().services[serviceId];
			if (!bridge || !profile || !service) return;
			if (get().forwarding[serviceId] || inFlight.has(serviceId)) return;
			const remotePort = primaryPort(service);
			if (remotePort === undefined) return;
			const startEpoch = epoch;
			inFlight.add(serviceId);
			setBusy(serviceId, true);
			setActionError(serviceId, null);
			try {
				const mapping = await forwardWithFallback(bridge, {
					serverUrl: profile.serverUrl,
					credential: profile.credential,
					serviceId,
					remotePort,
				});
				const current = get().services[serviceId];
				if (startEpoch !== epoch || !current || !hasLivePort(current, remotePort)) {
					// The world moved while the listener was opening; it has no target now.
					await bridge.stop(mapping.requestId).catch(() => undefined);
					return;
				}
				set((state) => ({ forwarding: { ...state.forwarding, [serviceId]: mapping } }));
			} catch (error) {
				if (startEpoch === epoch) setActionError(serviceId, error);
			} finally {
				inFlight.delete(serviceId);
				if (startEpoch === epoch) setBusy(serviceId, false);
			}
		},

		async unforward(serviceId) {
			const bridge = forwardingBridge();
			const mapping = get().forwarding[serviceId];
			if (!bridge || !mapping || inFlight.has(serviceId)) return;
			const startEpoch = epoch;
			inFlight.add(serviceId);
			setBusy(serviceId, true);
			try {
				await bridge.stop(mapping.requestId);
			} catch (error) {
				if (startEpoch === epoch) setActionError(serviceId, error);
			} finally {
				inFlight.delete(serviceId);
				if (startEpoch === epoch) {
					set((state) => ({ forwarding: without(state.forwarding, serviceId) }));
					setBusy(serviceId, false);
				}
			}
		},

		async open(serviceId) {
			const bridge = forwardingBridge();
			if (!bridge) return;
			if (!get().forwarding[serviceId]) await get().forward(serviceId);
			const mapping = get().forwarding[serviceId];
			if (!mapping) return;
			try {
				await bridge.open(mapping);
			} catch (error) {
				setActionError(serviceId, error);
			}
		},

		dismissError() {
			set({ error: null });
		},
	};
});

/** Which local port, if any, each of a session's services is forwarded to. */
export function forwardedPortsFor(
	forwarding: Readonly<Record<string, ForwardedPort>>,
): Map<string, number> {
	return new Map(Object.entries(forwarding).map(([id, mapping]) => [id, mapping.localPort]));
}
