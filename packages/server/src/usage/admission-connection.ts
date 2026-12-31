import type { AdmissionInfo, AdmissionPush, AdmissionReply } from "@mica/agent-host/wire";
import type { AdmissionSettings } from "@mica/protocol";
import type { AdmissionCoordinator, AdmissionPermit } from "./admission.ts";
import type { AdmissionChange } from "./admission-states.ts";
import type { RequestUsageStore } from "./requests.ts";

export function admissionConnection(
	coordinator: AdmissionCoordinator,
	usage: RequestUsageStore,
	settings: () => Promise<AdmissionSettings>,
	onState?: (rootSessionId: string, change: AdmissionChange) => void,
) {
	const hostId = crypto.randomUUID();
	const entries = new Map<
		string,
		{ controller: AbortController; rootSessionId: string; permit?: AdmissionPermit }
	>();
	let closed = false;
	return {
		onAdmission(frame: AdmissionPush, reply: (frame: AdmissionReply) => void): void {
			if (frame.type === "admission.reconcile") {
				closed = false;
				const previousIds = [...entries.keys()];
				const requests =
					(
						frame as typeof frame & {
							requests?: (AdmissionInfo & { requestId: string })[];
						}
					).requests ?? [];
				for (const request of requests) {
					if (entries.has(request.requestId)) continue;
					const permit = coordinator.adopt({
						...request,
						requestId: `${hostId}:${request.requestId}`,
						usageRequestId: request.requestId,
						hostId,
						maxOutputTokens: request.maxOutputTokens ?? 32768,
					});
					entries.set(request.requestId, {
						controller: new AbortController(),
						rootSessionId: request.rootSessionId,
						permit,
					});
				}
				void coordinator
					.reconcile(
						hostId,
						frame.requestIds.map((id) => `${hostId}:${id}`),
					)
					.then((unrecognized) => {
						if (unrecognized.length > 0)
							console.error("Unrecognized active admission requests", {
								hostId,
								requestIds: unrecognized,
							});
						for (const id of previousIds) {
							const entry = entries.get(id);
							if (entry)
								onState?.(entry.rootSessionId, { requestId: `${hostId}:${id}`, status: "ended" });
							if (!frame.requestIds.includes(id)) entries.delete(id);
						}
					})
					.catch((error) => console.error(error));
				return;
			}
			if (closed) return;
			if (frame.type === "admission.budget") {
				void Promise.all([settings(), usage.readRootAggregate(frame.rootSessionId)])
					.then(([limits, aggregate]) =>
						reply({
							type: "admission.budget",
							requestId: frame.requestId,
							total: limits.rootTokenLimit ?? null,
							spent: aggregate.tokens.total,
						}),
					)
					.catch((error) =>
						reply({
							type: "admission.denied",
							requestId: frame.requestId,
							reason: error instanceof Error ? error.message : String(error),
						}),
					);
				return;
			}
			if (frame.type !== "admission.acquire") {
				const entry = entries.get(frame.requestId);
				if (!entry) return;
				entry.controller.abort();
				entries.delete(frame.requestId);
				onState?.(entry.rootSessionId, {
					requestId: `${hostId}:${frame.requestId}`,
					status: "ended",
				});
				if (entry.permit)
					void (async () => {
						const record =
							frame.type === "admission.release" && frame.usageRequestId
								? (await usage.read(entry.rootSessionId)).find(
										(record) => record.requestId === frame.usageRequestId,
									)
								: undefined;
						await entry.permit?.release(
							record ?? {
								requestId:
									frame.type === "admission.release"
										? (frame.usageRequestId ?? frame.requestId)
										: frame.requestId,
								rootSessionId: entry.rootSessionId,
								kind: "failed",
								at: Date.now(),
							},
							frame.type === "admission.release"
								? (frame.usageRequestId ?? frame.requestId)
								: frame.requestId,
						);
					})().catch(() => coordinator.orphan(hostId));
				return;
			}
			if (entries.has(frame.requestId)) {
				reply({
					type: "admission.denied",
					requestId: frame.requestId,
					reason: "Duplicate admission request",
				});
				return;
			}
			const entry = {
				controller: new AbortController(),
				rootSessionId: frame.rootSessionId,
				permit: undefined as AdmissionPermit | undefined,
			};
			entries.set(frame.requestId, entry);
			void (async () => {
				coordinator.configure(await settings());
				entry.permit = await coordinator.acquire(
					{
						requestId: `${hostId}:${frame.requestId}`,
						usageRequestId: frame.requestId,
						hostId,
						rootSessionId: frame.rootSessionId,
						provider: frame.provider,
						credentialFingerprint: frame.credentialFingerprint,
						modelId: frame.modelId,
						maxOutputTokens: frame.maxOutputTokens ?? 32768,
						estimatedCost: frame.estimatedCost,
					},
					{
						signal: entry.controller.signal,
						onWaiting: (reason) => {
							onState?.(frame.rootSessionId, {
								requestId: `${hostId}:${frame.requestId}`,
								agentId: frame.agentId,
								status: "waiting",
								reason,
							});
							reply({ type: "admission.waiting", requestId: frame.requestId, reason });
						},
					},
				);
				if (closed || entry.controller.signal.aborted) {
					await entry.permit.release({
						requestId: entry.permit.requestId,
						rootSessionId: entry.rootSessionId,
						kind: "failed",
						at: Date.now(),
					});
					return;
				}
				onState?.(frame.rootSessionId, {
					requestId: `${hostId}:${frame.requestId}`,
					agentId: frame.agentId,
					status: "granted",
				});
				reply({ type: "admission.granted", requestId: frame.requestId });
			})().catch((error) => {
				if (entries.get(frame.requestId) === entry) entries.delete(frame.requestId);
				if (!entry.controller.signal.aborted)
					onState?.(frame.rootSessionId, {
						requestId: `${hostId}:${frame.requestId}`,
						agentId: frame.agentId,
						status: "blocked",
						reason: error instanceof Error ? error.message : String(error),
					});
				if (!closed)
					reply({
						type: "admission.denied",
						requestId: frame.requestId,
						reason: error instanceof Error ? error.message : String(error),
					});
			});
		},
		onAdmissionDisconnect(): void {
			closed = true;
			for (const [requestId, entry] of entries) {
				if (!entry.permit) entry.controller.abort();
				onState?.(
					entry.rootSessionId,
					entry.permit
						? {
								requestId: `${hostId}:${requestId}`,
								status: "waiting",
								reason: "Waiting: disconnected host stream settlement or confirmed termination",
							}
						: { requestId: `${hostId}:${requestId}`, status: "ended" },
				);
			}
			coordinator.orphan(hostId);
		},
		onAdmissionExit(): void {
			closed = true;
			for (const [id, entry] of entries) {
				entry.controller.abort();
				onState?.(entry.rootSessionId, { requestId: `${hostId}:${id}`, status: "ended" });
			}
			entries.clear();
			void coordinator.disconnect(hostId).catch((error) => console.error(error));
		},
	};
}
