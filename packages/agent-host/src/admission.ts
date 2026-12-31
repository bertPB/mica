import { type Api, calculateCost, type Model } from "@earendil-works/pi-ai";
import type { CreateAgentSessionOptions, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { admissionCredentialFingerprint } from "./credential-fingerprint.ts";
import type { AdmissionInfo, AdmissionPush, AdmissionReply } from "./wire.ts";

const activeRequests = new Map<string, AdmissionInfo>();

export function activeAdmissionRequestIds(): string[] {
	return [...activeRequests.keys()];
}

export function activeAdmissionRequests(): (AdmissionInfo & { requestId: string })[] {
	return [...activeRequests].map(([requestId, info]) => ({ ...info, requestId }));
}

export class AdmissionClient {
	private connected = true;
	private budgets = new Map<
		string,
		{
			resolve(value: { total: number | null; spent: number }): void;
			reject(error: Error): void;
			cleanup(): void;
		}
	>();

	readBudget(
		rootSessionId: string,
		signal?: AbortSignal,
	): Promise<{ total: number | null; spent: number }> {
		const requestId = crypto.randomUUID();
		return new Promise((resolve, reject) => {
			const fail = (error: Error) => {
				this.budgets.delete(requestId);
				cleanup();
				reject(error);
			};
			const timer = setTimeout(() => fail(new Error("Admission budget request timed out")), 10_000);
			const abort = () => fail(new Error("Admission budget request cancelled"));
			const cleanup = () => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
			};
			if (signal?.aborted) return abort();
			signal?.addEventListener("abort", abort, { once: true });
			this.budgets.set(requestId, { resolve, reject, cleanup });
			try {
				this.send({ type: "admission.budget", requestId, rootSessionId });
			} catch (error) {
				this.budgets.delete(requestId);
				cleanup();
				reject(error);
			}
		});
	}
	private pending = new Map<
		string,
		{
			info: AdmissionInfo;
			resolve: (permit: { release(usageRequestId?: string): void }) => void;
			reject: (error: Error) => void;
			cleanup(): void;
		}
	>();
	constructor(private send: (frame: AdmissionPush) => void) {}

	requestAdmission(
		info: AdmissionInfo,
		signal?: AbortSignal,
		requestId: string = crypto.randomUUID(),
	): Promise<{ release(usageRequestId?: string): void }> {
		if (signal?.aborted) return Promise.reject(new Error("Admission cancelled"));
		return new Promise((resolve, reject) => {
			const abort = () => {
				this.send({ type: "admission.cancel", requestId });
				this.pending.delete(requestId);
				signal?.removeEventListener("abort", abort);
				reject(new Error("Admission cancelled"));
			};
			this.pending.set(requestId, {
				info: { ...info },
				resolve,
				reject,
				cleanup: () => signal?.removeEventListener("abort", abort),
			});
			signal?.addEventListener("abort", abort, { once: true });
			try {
				this.send({ type: "admission.acquire", requestId, ...info });
			} catch (error) {
				this.pending.delete(requestId);
				signal?.removeEventListener("abort", abort);
				reject(error);
			}
		});
	}

	receive(frame: AdmissionReply): void {
		if (frame.type === "admission.budget") {
			this.budgets.get(frame.requestId)?.cleanup();
			this.budgets.get(frame.requestId)?.resolve({ total: frame.total, spent: frame.spent });
			this.budgets.delete(frame.requestId);
			return;
		}
		if (frame.type === "admission.denied" && this.budgets.has(frame.requestId)) {
			this.budgets.get(frame.requestId)?.cleanup();
			this.budgets.get(frame.requestId)?.reject(new Error(frame.reason));
			this.budgets.delete(frame.requestId);
			return;
		}
		const pending = this.pending.get(frame.requestId);
		if (!pending || frame.type === "admission.waiting") return;
		this.pending.delete(frame.requestId);
		pending.cleanup();
		if (frame.type === "admission.denied") pending.reject(new Error(frame.reason));
		else {
			activeRequests.set(frame.requestId, pending.info);
			let released = false;
			pending.resolve({
				release: (usageRequestId) => {
					if (released) return;
					released = true;
					activeRequests.delete(frame.requestId);
					(this.connected ? this : current)?.send({
						type: "admission.release",
						requestId: frame.requestId,
						usageRequestId,
					});
				},
			});
		}
	}

	disconnect(): void {
		this.connected = false;
		if (current === this) current = undefined;
		for (const pending of this.pending.values()) {
			pending.cleanup();
			pending.reject(new Error("Admission connection disconnected"));
		}
		this.pending.clear();
		for (const pending of this.budgets.values()) {
			pending.cleanup();
			pending.reject(new Error("Admission connection disconnected"));
		}
		this.budgets.clear();
	}
}

let current: AdmissionClient | undefined;
export function setAdmissionClient(client: AdmissionClient | undefined): void {
	current = client;
}
export function requestAdmission(
	info: AdmissionInfo,
	signal?: AbortSignal,
	requestId?: string,
): Promise<{ release(usageRequestId?: string): void }> {
	return current
		? current.requestAdmission(info, signal, requestId)
		: Promise.reject(new Error("Admission connection unavailable"));
}

export function readRootBudget(
	rootSessionId: string,
	signal?: AbortSignal,
): Promise<{ total: number | null; spent: number }> {
	return current
		? current.readBudget(rootSessionId, signal)
		: Promise.reject(new Error("Admission connection unavailable"));
}

export type RequestGate = NonNullable<CreateAgentSessionOptions["requestGate"]>;

const rootGates = new WeakMap<object, RequestGate>();
export function setRootAdmissionGate(sessionManager: object, gate: RequestGate): void {
	rootGates.set(sessionManager, gate);
}
export function rootAdmissionGate(sessionManager: object): RequestGate | undefined {
	return rootGates.get(sessionManager);
}

export function estimatedRequestCost(
	model: Model<Api> | undefined,
	input: number,
	output: number,
): number | undefined {
	const cost = model?.cost;
	if (
		!model ||
		!cost ||
		![cost.input, cost.output, cost.cacheRead, cost.cacheWrite].some((rate) => rate > 0)
	)
		return undefined;
	return calculateCost(model, {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	}).total;
}
export function admissionGate(
	rootSessionId: string,
	agentId?: string,
	runtime?: Pick<ModelRuntime, "checkAuth">,
): RequestGate {
	return async (info) => {
		const entryId = crypto.randomUUID();
		const usageRequestId = `${info.sessionId}:${entryId}`;
		const permit = await requestAdmission(
			{
				rootSessionId,
				...(agentId === undefined ? {} : { agentId }),
				provider: info.provider,
				credentialFingerprint: await admissionCredentialFingerprint(info.provider, runtime),
				modelId: info.modelId,
				kind: info.kind,
				maxOutputTokens: info.maxOutputTokens,
				estimatedCost: estimatedRequestCost(
					info.model,
					info.estimatedInputTokens ?? 0,
					info.maxOutputTokens,
				),
			},
			info.signal,
			usageRequestId,
		).catch((error) => {
			throw new Error(
				`Provider request not started: ${error instanceof Error ? error.message : String(error)}`,
			);
		});
		return {
			release: (message) => {
				if (message?.usage)
					Object.defineProperty(message.usage, Symbol.for("mica.admissionEntryId"), {
						value: entryId,
					});
				permit.release(usageRequestId);
			},
		};
	};
}
