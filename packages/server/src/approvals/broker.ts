/**
 * ApprovalBroker — holds tool calls hostage until somebody decides.
 *
 * Per-call approval needs the bridge extension's `tool_call` hook, which fires before
 * the agent runs a tool and can block. The extension asks this broker over HTTP and
 * waits for the answer.
 *
 * Two rules matter more than anything else here:
 *
 *  1. **The gate is off by default.** With it off, requests are allowed immediately.
 *     That was written when omp sat underneath, resolving approvals from its own
 *     `tools.approvalMode`, so leaving the gate off meant falling back on omp's
 *     config. Base Pi has no approval setting, so today it means nothing asks.
 *  2. **With the gate on, it refuses to serve.** A timeout, a shutdown, or nobody
 *     watching all deny. Failing open would make the gate decorative, and the one
 *     thing worse than no gate is a gate that quietly lets things through.
 */
import type { SessionEvent } from "@mica/protocol";
import type { OperationPreview } from "../tools/prepared.ts";
import { needsDecision } from "./policy.ts";
import { RememberedApprovals, rememberedCallKey } from "./remembered.ts";

/**
 * omp's hard cap on an extension handler, from
 * `extensibility/extensions/runner.ts`. Only a test-only setter can change it, so
 * treat it as fixed.
 */
export const OMP_EXTENSION_HANDLER_TIMEOUT_MS = 30_000;

/**
 * How long a pending approval waits before it is denied.
 *
 * Must stay comfortably below omp's cap. Exceed it and omp kills the handler first,
 * which fails the tool with "Extension ... timed out after 30000ms" and leaves the
 * approval card on screen with nothing behind it — the user is asked to decide
 * something that has already failed. Verified the hard way: a 120s window did
 * exactly that.
 *
 * The margin covers the round trip in both directions plus the extension's own fetch
 * overhead, so our answer always wins the race and the user reads our reason.
 */
export const APPROVAL_TIMEOUT_MS = 20_000;

export type ApprovalDecision = { allow: boolean; reason?: string };

/** What a client sends back. `remember` only means anything alongside an allow. */
export type ApprovalAnswer = ApprovalDecision & { remember?: boolean };

type Pending = {
	approvalId: string;
	sessionId: string;
	toolName: string;
	toolInput?: unknown;
	preview?: OperationPreview;
	expiresAt: number;
	/** Forced approvals must never be satisfied by or create remembered decisions. */
	force: boolean;
	/** Identifies this exact call, so a decision can be applied to the next one like it. */
	key: string;
	settle: (decision: ApprovalDecision) => void;
	timer: ReturnType<typeof setTimeout>;
};

export type BrokerOptions = {
	onSessionEvent: (sessionId: string, event: SessionEvent) => void;
	/**
	 * Whether anyone is watching a session. With the gate on and no watchers, a
	 * request is denied rather than left hanging for the timeout — nobody could
	 * possibly answer it.
	 */
	hasWatchers: (sessionId: string) => boolean;
	readGate?: (sessionId: string) => boolean;
	timeoutMs?: number;
	clock?: () => number;
};

export class ApprovalBroker {
	#pending = new Map<string, Pending>();
	#gated = new Map<string, boolean>();
	#remembered = new RememberedApprovals();
	#options: BrokerOptions;
	#timeoutMs: number;
	#clock: () => number;
	#counter = 0;

	constructor(options: BrokerOptions) {
		this.#options = options;
		this.#timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
		this.#clock = options.clock ?? (() => Date.now());
	}

	isGated(sessionId: string): boolean {
		return this.#gated.get(sessionId) ?? this.#options.readGate?.(sessionId) ?? false;
	}

	/**
	 * Turn the gate on or off.
	 *
	 * Turning it *off* releases everything already pending: those calls are waiting
	 * on a decision that will now never be asked for, and leaving them to time out
	 * would strand the agent for two minutes.
	 */
	setGate(sessionId: string, enabled: boolean): void {
		this.#gated.set(sessionId, enabled);

		/*
		 * Switching the gate off drops what was remembered.
		 *
		 * Turning it back on is a deliberate act of supervision — a fresh look, often at
		 * different work — and inheriting decisions made before it was switched off would
		 * mean calls running unasked that this round never agreed to.
		 */
		if (!enabled) this.#remembered.forget(sessionId);

		this.#options.onSessionEvent(sessionId, {
			type: "approval.gate",
			enabled,
			remembered: this.#remembered.count(sessionId),
		});

		if (!enabled) {
			for (const pending of [...this.#pending.values()]) {
				if (pending.sessionId !== sessionId || pending.force) continue;
				this.#resolve(pending.approvalId, { allow: true, reason: "approval gate turned off" });
			}
		}
	}

	/** How many distinct calls this session may run without asking. */
	rememberedCount(sessionId: string): number {
		return this.#remembered.count(sessionId);
	}

	/**
	 * Forget every decision this session has remembered, without touching the gate.
	 *
	 * The way back from "I approved that too readily": the next call of every kind asks
	 * again, and the agent keeps running.
	 */
	forgetRemembered(sessionId: string): void {
		this.#remembered.forget(sessionId);
		this.#options.onSessionEvent(sessionId, {
			type: "approval.gate",
			enabled: this.isGated(sessionId),
			remembered: 0,
		});
	}

	/** Pending approvals for a session, for a client that just subscribed. */
	pendingFor(sessionId: string): Array<{
		approvalId: string;
		toolName: string;
		input?: unknown;
		preview?: OperationPreview;
		expiresAt: number;
	}> {
		return [...this.#pending.values()]
			.filter((pending) => pending.sessionId === sessionId)
			.map(({ approvalId, toolName, toolInput, preview, expiresAt }) => ({
				approvalId,
				toolName,
				...(toolInput !== undefined ? { input: toolInput } : {}),
				...(preview === undefined ? {} : { preview }),
				expiresAt,
			}));
	}

	/**
	 * Ask for a decision on a tool call.
	 *
	 * Returns immediately when the gate is off unless `force` is set. Otherwise
	 * announces the request and waits, denying on timeout.
	 */
	async request(input: {
		sessionId: string;
		toolName: string;
		toolInput?: unknown;
		scope?: string;
		effectiveOperation?: unknown;
		version?: unknown;
		preview?: OperationPreview;
		/** Require a fresh explicit decision regardless of gate or remembered state. */
		force?: boolean;
	}): Promise<ApprovalDecision> {
		const force = input.force === true;
		if (!force && !this.isGated(input.sessionId)) {
			return { allow: true };
		}

		/*
		 * Forced approvals are deliberately exempt from the read-only policy: project
		 * actions always create a fresh approval.
		 */
		if (!force && !needsDecision(input.toolName, input.toolInput)) {
			return { allow: true };
		}

		/*
		 * Forced approvals deliberately bypass remembered calls. A project action is a
		 * one-shot request and must never become an implicit allow for a later run.
		 */
		const key = rememberedCallKey(input.toolName, input.toolInput, {
			scope: input.scope,
			effectiveOperation: input.effectiveOperation,
		});
		if (!force && this.#remembered.has(input.sessionId, key)) {
			return {
				allow: true,
				reason: "allowed: you approved this exact call earlier in this session",
			};
		}

		if (!this.#options.hasWatchers(input.sessionId)) {
			// Fail closed: with the gate on and nothing connected, there is no one to
			// ask, so waiting out the timeout only delays the same answer.
			return { allow: false, reason: "denied: approval required but no client is connected" };
		}

		this.#counter += 1;
		const now = this.#clock();
		const approvalId = `apr_${now.toString(36)}_${this.#counter}`;
		const expiresAt = now + this.#timeoutMs;
		const preview: OperationPreview = input.preview ?? {
			status: "unavailable",
			reason: "This tool does not provide a file-change preview.",
		};

		const { promise, resolve } = Promise.withResolvers<ApprovalDecision>();

		const timer = setTimeout(() => {
			this.#resolve(approvalId, {
				allow: false,
				reason: `denied: no decision within ${Math.round(this.#timeoutMs / 1000)}s`,
			});
		}, this.#timeoutMs);
		// Never hold the process open just for a pending approval.
		if (typeof timer === "object" && "unref" in timer) timer.unref();

		this.#pending.set(approvalId, {
			approvalId,
			sessionId: input.sessionId,
			toolName: input.toolName,
			...(input.toolInput !== undefined ? { toolInput: input.toolInput } : {}),
			preview,
			expiresAt,
			force,
			key,
			settle: resolve,
			timer,
		});

		this.#options.onSessionEvent(input.sessionId, {
			type: "approval.requested",
			approvalId,
			toolName: input.toolName,
			...(input.toolInput !== undefined ? { input: input.toolInput } : {}),
			preview,
			expiresAt,
		});

		return promise;
	}

	/**
	 * Record a decision from a client.
	 *
	 * Returns false for an unknown id — already resolved, timed out, or from a
	 * different session. Callers should report that rather than pretending it landed.
	 *
	 * `remember` is honoured only alongside an allow. Remembering a denial would build a
	 * standing veto out of a "not right now", and the agent would keep being refused a
	 * call the user meant to reconsider.
	 */
	resolve(approvalId: string, answer: ApprovalAnswer): boolean {
		const pending = this.#pending.get(approvalId);
		if (!pending) return false;

		if (answer.allow && answer.remember && !pending.force) {
			this.#remembered.remember(pending.sessionId, pending.key);
			this.#options.onSessionEvent(pending.sessionId, {
				type: "approval.gate",
				enabled: this.isGated(pending.sessionId),
				remembered: this.#remembered.count(pending.sessionId),
			});
		}

		this.#resolve(approvalId, {
			allow: answer.allow,
			...(answer.reason ? { reason: answer.reason } : {}),
		});
		return true;
	}

	/** Deny everything pending for a session. Used when its child goes away. */
	denyAllFor(sessionId: string, reason: string): void {
		for (const pending of [...this.#pending.values()]) {
			if (pending.sessionId !== sessionId) continue;
			this.#resolve(pending.approvalId, { allow: false, reason });
		}
	}

	/** Deny everything. Used on shutdown, so no child is left waiting forever. */
	denyAll(reason: string): void {
		for (const pending of [...this.#pending.values()]) {
			this.#resolve(pending.approvalId, { allow: false, reason });
		}
	}

	#resolve(approvalId: string, decision: ApprovalDecision): void {
		const pending = this.#pending.get(approvalId);
		if (!pending) return;

		clearTimeout(pending.timer);
		this.#pending.delete(approvalId);

		this.#options.onSessionEvent(pending.sessionId, {
			type: "approval.resolved",
			approvalId,
			allowed: decision.allow,
			...(decision.reason ? { reason: decision.reason } : {}),
		});

		pending.settle(decision);
	}
}
