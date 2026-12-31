import { createHash } from "node:crypto";
import {
	type AdmissionSettings,
	AdmissionSettingsSchema,
	type RequestUsageRecord,
	type RootUsageAggregate,
	type UsageReport,
} from "@mica/protocol";
import type { RequestUsageStore } from "./requests.ts";

export type { AdmissionSettings } from "@mica/protocol";

export type AdmissionRequest = {
	requestId: string;
	usageRequestId?: string;
	hostId: string;
	rootSessionId: string;
	provider: string;
	accountId?: string;
	credentialFingerprint?: string;
	modelId: string;
	maxOutputTokens: number;
	estimatedCost?: number;
};

export type AdmissionPermit = {
	requestId: string;
	release: (usage: RequestUsageRecord, usageRequestId?: string) => Promise<void>;
};

type Waiting = {
	request: AdmissionRequest;
	signal?: AbortSignal;
	resolve: (permit: AdmissionPermit) => void;
	reject: (error: Error) => void;
	abort: () => void;
	onWaiting?: (reason: string) => void;
};

export class AdmissionCoordinator {
	#active = new Map<string, AdmissionRequest>();
	#waiting: Waiting[] = [];
	#pump: Promise<void> = Promise.resolve();
	#timer?: ReturnType<typeof setTimeout>;
	#reports: UsageReport[] = [];
	#orphans = new Set<string>();
	#settings: AdmissionSettings;
	#fingerprints = new Map<string, Set<string>>();

	constructor(
		private readonly usage: RequestUsageStore,
		settings: AdmissionSettings = { maxConcurrentRequests: 4 },
		private readonly now: () => number = Date.now,
	) {
		this.#settings = this.#validate(settings);
	}

	configure(settings: AdmissionSettings): void {
		this.#settings = this.#validate(settings);
		this.#drain();
	}

	updateQuota(reports: UsageReport[]): void {
		this.#reports = structuredClone(reports);
		this.#drain();
	}

	get unmappedQuotaReports(): UsageReport[] {
		return structuredClone(
			this.#reports.filter(
				(report) =>
					!report.metadata?.credentialFingerprint &&
					!report.metadata?.accountId &&
					this.#fingerprints.get(report.provider)?.size !== 1,
			),
		);
	}

	acquire(
		request: AdmissionRequest,
		options: { signal?: AbortSignal; onWaiting?: (reason: string) => void } = {},
	): Promise<AdmissionPermit> {
		if (options.signal?.aborted) return Promise.reject(new Error("Admission cancelled"));
		if (
			!Number.isFinite(request.maxOutputTokens) ||
			request.maxOutputTokens <= 0 ||
			(request.estimatedCost !== undefined &&
				(!Number.isFinite(request.estimatedCost) || request.estimatedCost < 0))
		)
			return Promise.reject(new Error("Admission requires a bounded output reservation"));
		if (
			this.#active.has(request.requestId) ||
			this.#waiting.some((entry) => entry.request.requestId === request.requestId)
		)
			return Promise.reject(new Error("Duplicate admission request"));
		const fingerprints = this.#fingerprints.get(request.provider) ?? new Set<string>();
		fingerprints.add(request.credentialFingerprint ?? request.accountId ?? "");
		this.#fingerprints.set(request.provider, fingerprints);
		return new Promise((resolve, reject) => {
			const entry: Waiting = {
				request: { ...request },
				signal: options.signal,
				onWaiting: options.onWaiting,
				resolve,
				reject,
				abort: () => {
					this.#remove(entry);
					reject(new Error("Admission cancelled"));
					this.#drain();
				},
			};
			this.#waiting.push(entry);
			options.signal?.addEventListener("abort", entry.abort, { once: true });
			this.#drain();
		});
	}

	async release(
		requestId: string,
		hostId: string,
		record: RequestUsageRecord,
		usageRequestId = requestId,
	): Promise<void> {
		const request = this.#active.get(requestId);
		if (!request || request.hostId !== hostId) return;
		if (record.requestId !== usageRequestId || record.rootSessionId !== request.rootSessionId)
			throw new Error("Usage does not match admission reservation");
		if (!record.tokens && record.cost === undefined && request.usageRequestId) {
			const deadline = Date.now() + 1_000;
			while (this.#active.get(requestId) === request) {
				const settled = (await this.usage.read(request.rootSessionId)).find(
					(row) => row.requestId === usageRequestId,
				);
				if (settled) {
					record = settled;
					break;
				}
				if (Date.now() >= deadline) break;
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
		}
		if (this.#active.get(requestId) !== request) return;
		await this.usage.append(record);
		if (this.#active.get(requestId) === request) this.#active.delete(requestId);
		await this.#drain();
	}

	orphan(hostId: string): void {
		for (const entry of [...this.#waiting]) {
			if (entry.request.hostId === hostId) entry.abort();
		}
		this.#orphans.add(hostId);
		this.#drain();
	}

	#clearOrphan(hostId: string): void {
		this.#orphans.delete(hostId);
	}
	async disconnect(hostId: string): Promise<void> {
		this.#clearOrphan(hostId);
		for (const entry of [...this.#waiting]) {
			if (entry.request.hostId === hostId) entry.abort();
		}
		await Promise.all(
			[...this.#active.values()]
				.filter((request) => request.hostId === hostId)
				.map((request) =>
					this.release(
						request.requestId,
						hostId,
						{
							requestId: request.usageRequestId ?? request.requestId,
							rootSessionId: request.rootSessionId,
							kind: "failed",
							at: this.now(),
						},
						request.usageRequestId ?? request.requestId,
					),
				),
		);
	}

	async reconcile(hostId: string, requestIds: readonly string[]): Promise<string[]> {
		this.#clearOrphan(hostId);
		const reported = new Set(requestIds);
		for (const request of [...this.#active.values()]) {
			if (request.hostId !== hostId || reported.has(request.requestId)) continue;
			await this.release(
				request.requestId,
				hostId,
				{
					requestId: request.usageRequestId ?? request.requestId,
					rootSessionId: request.rootSessionId,
					kind: "failed",
					at: this.now(),
				},
				request.usageRequestId ?? request.requestId,
			);
		}
		return requestIds.filter((id) => this.#active.get(id)?.hostId !== hostId);
	}

	adopt(request: AdmissionRequest): AdmissionPermit {
		const existing = this.#active.get(request.requestId);
		if (existing && existing.hostId !== request.hostId)
			throw new Error("Duplicate admission request");
		this.#active.set(request.requestId, existing ?? { ...request });
		const fingerprints = this.#fingerprints.get(request.provider) ?? new Set<string>();
		fingerprints.add(request.credentialFingerprint ?? request.accountId ?? "");
		this.#fingerprints.set(request.provider, fingerprints);
		return {
			requestId: request.requestId,
			release: (usage, usageRequestId) =>
				this.release(request.requestId, request.hostId, usage, usageRequestId),
		};
	}

	#validate(settings: AdmissionSettings): AdmissionSettings {
		return AdmissionSettingsSchema.parse(settings);
	}

	#scope(request: AdmissionRequest): string {
		return JSON.stringify([
			request.provider,
			request.credentialFingerprint ?? request.accountId ?? "",
		]);
	}

	#remove(entry: Waiting): void {
		this.#waiting = this.#waiting.filter((candidate) => candidate !== entry);
		entry.signal?.removeEventListener("abort", entry.abort);
	}

	#budget(
		request: AdmissionRequest,
		aggregate: RootUsageAggregate,
		includeReservations = true,
	): string | undefined {
		const reserved = includeReservations
			? [...this.#active.values()].filter(
					(active) => active.rootSessionId === request.rootSessionId,
				)
			: [];
		const { rootTokenLimit, rootCostLimit } = this.#settings;
		if (rootTokenLimit !== undefined) {
			if (aggregate.unknownUsageRequests > 0)
				return "Blocked: token usage unknown under a token limit";
			if (
				aggregate.tokens.total +
					request.maxOutputTokens +
					reserved.reduce((sum, active) => sum + active.maxOutputTokens, 0) >
				rootTokenLimit
			)
				return `Blocked: root token limit ${rootTokenLimit.toLocaleString()} reached`;
		}
		if (rootCostLimit !== undefined) {
			if (
				aggregate.unknownCostRequests > 0 ||
				request.estimatedCost === undefined ||
				reserved.some((active) => active.estimatedCost === undefined)
			)
				return "Blocked: cost unknown under a cost limit";
			if (
				aggregate.knownCost +
					request.estimatedCost +
					reserved.reduce((sum, active) => sum + (active.estimatedCost ?? 0), 0) >
				rootCostLimit
			)
				return `Blocked: root cost limit $${rootCostLimit.toFixed(2)} reached`;
		}
		return undefined;
	}

	#quota(request: AdmissionRequest): { reason: string; wakeAt: number } | undefined {
		const now = this.now();
		for (const report of this.#reports) {
			if (report.provider !== request.provider || report.fetchedAt > now) continue;
			const accountId = report.metadata?.accountId;
			const fingerprint =
				report.metadata?.credentialFingerprint ??
				(typeof accountId === "string"
					? createHash("sha256")
							.update(JSON.stringify([report.provider, `oauth:${accountId}`]))
							.digest("hex")
					: undefined);
			if (fingerprint !== undefined) {
				if (fingerprint !== request.credentialFingerprint) continue;
			} else if (this.#fingerprints.get(request.provider)?.size !== 1) continue;
			for (const limit of report.limits) {
				if (limit.scope.modelId && limit.scope.modelId !== request.modelId) continue;
				if (
					limit.scope.accountId &&
					createHash("sha256")
						.update(JSON.stringify([report.provider, `oauth:${limit.scope.accountId}`]))
						.digest("hex") !== request.credentialFingerprint
				)
					continue;
				if (limit.scope.projectId || limit.scope.orgId) continue;
				const reset = limit.window?.resetsAt;
				if (reset !== undefined && reset <= now) continue;
				if (reset === undefined && now - report.fetchedAt >= 60_000) continue;
				if (
					limit.status === "exhausted" ||
					limit.amount.remaining === 0 ||
					limit.amount.remainingFraction === 0 ||
					(limit.amount.usedFraction ?? 0) >= 1
				)
					return {
						reason:
							reset === undefined
								? `Paused: quota exhausted (${limit.label}), reset unknown`
								: `Paused until ${new Date(reset).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}: quota exhausted (${limit.label})`,
						wakeAt: reset ?? report.fetchedAt + 60_000,
					};
			}
		}
		return undefined;
	}

	#drain(): Promise<void> {
		const run = this.#pump.then(async () => {
			if (this.#timer) clearTimeout(this.#timer);
			this.#timer = undefined;
			let wakeAt = Infinity;
			const waitingScopes = new Set<string>();
			for (const entry of [...this.#waiting]) {
				try {
					const aggregate = await this.usage.readRootAggregate(entry.request.rootSessionId);
					if (!this.#waiting.includes(entry)) continue;
					const blocked = this.#budget(entry.request, aggregate);
					if (blocked) {
						if (this.#budget(entry.request, aggregate, false)) {
							this.#remove(entry);
							entry.reject(new Error(blocked));
						} else {
							entry.onWaiting?.(
								[...this.#active.values()].some(
									(active) =>
										active.rootSessionId === entry.request.rootSessionId &&
										this.#orphans.has(active.hostId),
								)
									? "Waiting: root budget held until disconnected host streams settle or terminate"
									: "Waiting: root budget reserved by requests in flight",
							);
						}
						continue;
					}
					const scope = this.#scope(entry.request);
					const quota = this.#quota(entry.request);
					const count = [...this.#active.values()].filter(
						(active) => this.#scope(active) === scope,
					).length;
					if (quota || waitingScopes.has(scope) || count >= this.#settings.maxConcurrentRequests) {
						waitingScopes.add(scope);
						if (quota) wakeAt = Math.min(wakeAt, quota.wakeAt);
						entry.onWaiting?.(
							quota?.reason ??
								([...this.#active.values()].some(
									(active) => this.#scope(active) === scope && this.#orphans.has(active.hostId),
								)
									? "Waiting: capacity held until disconnected host streams settle or terminate"
									: `Waiting: ${count} of ${this.#settings.maxConcurrentRequests} requests in flight for ${entry.request.provider}`),
						);
						continue;
					}
					this.#remove(entry);
					this.#active.set(entry.request.requestId, entry.request);
					entry.resolve({
						requestId: entry.request.requestId,
						release: (usage, usageRequestId) =>
							this.release(entry.request.requestId, entry.request.hostId, usage, usageRequestId),
					});
				} catch (error) {
					this.#remove(entry);
					entry.reject(error instanceof Error ? error : new Error(String(error)));
				}
			}
			if (Number.isFinite(wakeAt)) {
				this.#timer = setTimeout(
					() => {
						this.#drain();
					},
					Math.max(1, wakeAt - this.now()),
				);
				this.#timer.unref();
			}
		});
		this.#pump = run.catch(() => undefined);
		return run;
	}
}
