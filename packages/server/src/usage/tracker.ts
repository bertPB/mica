/**
 * Works out what each finished turn cost, and writes it to the ledger.
 */
import { randomUUID } from "node:crypto";
import type {
	DelegatedSpend,
	RequestUsageRecord,
	SessionEvent,
	SessionState,
	SessionStats,
	TurnCheckpoint,
	TurnTokenDelta,
} from "@mica/protocol";
import { type HelperSpend, helperSpendFrom } from "./delegated.ts";
import type { TurnUsageLedger } from "./ledger.ts";
import type { RequestUsageStore } from "./requests.ts";

/**
 * How many sessions keep a remembered total.
 *
 * Each entry is a handful of numbers. The cap only matters to a server that has served
 * thousands of different sessions without restarting, and a dropped entry costs one
 * turn its token figures, never a wrong one.
 */
const DEFAULT_MAX_SESSIONS = 1_024;

/** The part of a live agent this needs. `AgentRunner` already provides it. */
export type TurnUsageAgent = {
	getState: () => Promise<SessionState>;
	getStats: () => Promise<SessionStats>;
};

/** What the supervisor calls. It keeps the supervisor clear of the ledger itself. */
export type TurnUsageRecorder = {
	noteAttached: (sessionId: string, agent: TurnUsageAgent) => void;
	noteTurnStart: (sessionId: string, cwd: string) => void;
	noteTurnEnd: (
		sessionId: string,
		cwd: string,
		agent: TurnUsageAgent,
		checkpoint?: TurnCheckpoint,
	) => void;
	noteHelperSpend: (sessionId: string, event: SessionEvent) => undefined | Promise<boolean>;
	noteSessionDeleted: (sessionId: string, recoveredIds?: readonly string[]) => Promise<void>;
};

export type TurnUsageTrackerOptions = {
	ledger: TurnUsageLedger;
	requests?: RequestUsageStore;
	log?: (message: string) => void;
	clock?: () => number;
	newTurnId?: () => string;
	maxSessions?: number;
	/**
	 * A record has been written and can be read back.
	 *
	 * A turn ends, and the record for it is written a moment later, after the child has
	 * been asked what the turn spent. Anything that reads records off the back of the
	 * turn ending reads them too early and sees nothing.
	 */
	onRecorded?: (sessionId: string) => void;
};

/** Token counts, cost and premium requests, as running totals or as a difference. */
type Spend = {
	tokens: TurnTokenDelta;
	cost: number;
	premiumRequests: number;
};

type InFlightTurn = {
	turnId: string;
	startedAt: number;
	/**
	 * Helpers that reported during this turn, by the extension's id for each.
	 *
	 * Keyed rather than summed as it goes, because a helper can report twice: a
	 * backgrounded one that settles while its own turn is still open is named both on
	 * its finished call and in the notice that follows.
	 */
	helpers: Map<string, HelperSpend>;
	requests: Map<string, RequestUsageRecord>;
	origins: Set<string>;
};

export class TurnUsageTracker implements TurnUsageRecorder {
	readonly #ledger: TurnUsageLedger;
	readonly #requests: RequestUsageStore | undefined;
	readonly #log: ((message: string) => void) | undefined;
	readonly #clock: () => number;
	readonly #newTurnId: () => string;
	readonly #maxSessions: number;
	readonly #onRecorded: ((sessionId: string) => void) | undefined;
	#inFlight = new Map<string, InFlightTurn>();
	#totals = new Map<string, Spend>();
	#pending = new Set<Promise<void>>();
	#seenRequests = new Set<string>();

	constructor(options: TurnUsageTrackerOptions) {
		this.#ledger = options.ledger;
		this.#requests = options.requests;
		this.#log = options.log;
		this.#clock = options.clock ?? (() => Date.now());
		this.#newTurnId = options.newTurnId ?? (() => randomUUID());
		this.#maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MAX_SESSIONS);
		this.#onRecorded = options.onRecorded;
	}

	/**
	 * Take the first reading of a session's running totals.
	 *
	 * The child is idle at this point, so the answer describes the session before any
	 * turn this server runs. A session that already has a reading keeps it, because the
	 * end of its last turn is a better baseline than anything read now.
	 */
	noteAttached(sessionId: string, agent: TurnUsageAgent): void {
		if (this.#totals.has(sessionId)) return;
		this.#track(this.#seed(sessionId, agent));
	}

	/**
	 * A turn began.
	 *
	 * A session that somehow starts a second turn without ending the first drops the
	 * first. Without an end there is nothing to compare against, so there is nothing to
	 * write down.
	 */
	noteTurnStart(sessionId: string, _cwd: string): void {
		this.#inFlight.set(sessionId, {
			turnId: this.#newTurnId(),
			startedAt: this.#clock(),
			helpers: new Map(),
			requests: new Map(),
			origins: new Set(),
		});
	}

	/**
	 * A helper reported what it spent.
	 *
	 * Kept against the turn that is open, because that is the turn that started it. A
	 * report that arrives between turns is dropped rather than charged to whichever
	 * turn happens to run next.
	 *
	 * A backgrounded helper settles long after the turn that spawned it, and the turn
	 * it reports into is the one the notice itself starts. That is the honest place
	 * for it: it is when the money was spent as far as this conversation can tell.
	 */
	noteHelperSpend(sessionId: string, event: SessionEvent): undefined | Promise<boolean> {
		if (event.type === "usage.request") {
			return this.#requests
				? this.#recoverRequest(event.record, this.#inFlight.get(event.record.rootSessionId))
				: Promise.resolve(true);
		}
		if (event.type === "state") {
			for (const record of event.state.usageRequests ?? []) this.#recoverRequest(record);
			return;
		}
		if (this.#requests) return;
		const turn = this.#inFlight.get(sessionId);
		if (!turn) return;
		for (const spend of helperSpendFrom(event)) {
			const held = turn.helpers.get(spend.agentId);
			if (held === undefined) {
				turn.helpers.set(spend.agentId, spend);
				continue;
			}
			/*
			 * Merged field by field, not replaced.
			 *
			 * The two reports carry different things: a settled call has a cost and no
			 * tokens, a notice has tokens and sometimes a cost. Replacing on the later
			 * one let a notice without a cost erase the cost the call had already given,
			 * and the helper still counted as measured, so nothing said a figure had
			 * gone missing.
			 */
			turn.helpers.set(spend.agentId, {
				agentId: spend.agentId,
				...((spend.cost ?? held.cost) !== undefined ? { cost: spend.cost ?? held.cost } : {}),
				...((spend.tokens ?? held.tokens) !== undefined
					? { tokens: spend.tokens ?? held.tokens }
					: {}),
			});
		}
	}

	noteTurnEnd(
		sessionId: string,
		cwd: string,
		agent: TurnUsageAgent,
		checkpoint?: TurnCheckpoint,
	): void {
		const turn = this.#inFlight.get(sessionId);
		if (!turn) return;
		this.#inFlight.delete(sessionId);
		this.#track(
			Promise.allSettled([...this.#pending]).then(() =>
				this.#record(sessionId, cwd, turn, agent, checkpoint),
			),
		);
	}

	/** Wait for every record still being written. For shutdown and for tests. */
	async drain(): Promise<void> {
		while (this.#pending.size > 0) {
			await Promise.allSettled([...this.#pending]);
		}
	}

	async noteSessionDeleted(sessionId: string, recoveredIds?: readonly string[]): Promise<void> {
		await this.#requests?.deleteSession(sessionId, recoveredIds);
		this.#seenRequests.clear();
		this.#totals.delete(sessionId);
	}

	async #seed(sessionId: string, agent: TurnUsageAgent): Promise<void> {
		const state = await agent.getState().catch(() => undefined);
		for (const record of state?.usageRequests ?? []) this.#recoverRequest(record);
		if (this.#requests) return;
		const stats = await agent.getStats().catch(() => undefined);
		if (!stats) return;
		// A turn may have ended while this was in flight. Its reading is the newer one.
		if (this.#totals.has(sessionId)) return;
		this.#remember(this.#totals, sessionId, {
			tokens: { ...stats.tokens },
			cost: stats.cost,
			premiumRequests: stats.premiumRequests,
		});
	}

	async #record(
		sessionId: string,
		cwd: string,
		turn: InFlightTurn,
		agent: TurnUsageAgent,
		checkpoint?: TurnCheckpoint,
	): Promise<void> {
		const endedAt = this.#clock();
		const state = await agent.getState().catch(() => undefined);
		for (const record of state?.usageRequests ?? []) this.#recoverRequest(record);
		const stats = this.#requests ? undefined : await agent.getStats().catch(() => undefined);
		const activeModel = state?.activeModel ?? state?.model;

		const baseline = this.#totals.get(sessionId);
		const totals: Spend | undefined = stats
			? { tokens: { ...stats.tokens }, cost: stats.cost, premiumRequests: stats.premiumRequests }
			: undefined;
		if (totals) this.#remember(this.#totals, sessionId, totals);
		const spent = this.#requests
			? requestSpend([...turn.requests.values()].filter((record) => !record.childAgentId))
			: baseline && totals
				? spendBetween(baseline, totals)
				: undefined;

		await this.#ledger.append({
			turnId: turn.turnId,
			sessionId,
			cwd,
			startedAt: turn.startedAt,
			endedAt,
			...(activeModel ? { activeModel } : {}),
			...(state?.model ? { configuredModel: state.model } : {}),
			...(spent ?? {}),
			...(this.#requests
				? delegatedRequests(
						[...turn.requests.values()].filter(
							(record) => record.originTurnId && turn.origins.has(record.originTurnId),
						),
					)
				: (delegatedFrom(turn.helpers) ?? {})),
			...(checkpoint ? { checkpoint } : {}),
		});
		this.#onRecorded?.(sessionId);
	}

	#recoverRequest(record: RequestUsageRecord, turn?: InFlightTurn): Promise<boolean> {
		if (!this.#requests || this.#seenRequests.has(record.requestId)) return Promise.resolve(false);
		this.#seenRequests.add(record.requestId);
		if (this.#seenRequests.size > 1024) {
			const oldest = this.#seenRequests.values().next().value;
			if (oldest) this.#seenRequests.delete(oldest);
		}
		const work = this.#requests
			.append(record)
			.then((added) => {
				if (added && turn && record.originTurnId) {
					if (!record.childAgentId) turn.origins.add(record.originTurnId);
					turn.requests.set(record.requestId, record);
				}
				return added;
			})
			.catch((error) => {
				this.#seenRequests.delete(record.requestId);
				throw error;
			});
		this.#track(work.then(() => undefined));
		return work;
	}

	#remember<T>(map: Map<string, T>, sessionId: string, value: T): void {
		map.set(sessionId, value);
		if (map.size <= this.#maxSessions) return;
		for (const key of map.keys()) {
			if (map.size <= this.#maxSessions) break;
			if (key !== sessionId) map.delete(key);
		}
	}

	#track(work: Promise<void>): void {
		const tracked = work.catch((error: unknown) => {
			const reason = error instanceof Error ? error.message : String(error);
			this.#log?.(`[mica:turn-usage] ${reason}`);
		});
		this.#pending.add(tracked);
		void tracked.finally(() => this.#pending.delete(tracked));
	}
}

/**
 * The turn's helpers, as one figure.
 *
 * Absent when no helper reported, so a turn that delegated nothing carries nothing.
 * Tokens are summed only across helpers that gave a number, and how many did not is
 * said plainly rather than left to look like zero. Cost is the same: a helper that
 * reported none adds nothing rather than adding a zero that reads as free.
 */
function delegatedFrom(
	helpers: ReadonlyMap<string, HelperSpend>,
): { delegated: DelegatedSpend } | undefined {
	if (helpers.size === 0) return undefined;
	let cost = 0;
	let tokens = 0;
	let measured = 0;
	for (const spend of helpers.values()) {
		if (spend.cost !== undefined) cost += spend.cost;
		if (spend.tokens === undefined) continue;
		tokens += spend.tokens;
		measured += 1;
	}
	const unmeasured = helpers.size - measured;
	return {
		delegated: {
			helpers: helpers.size,
			cost,
			...(measured > 0 ? { tokens } : {}),
			...(unmeasured > 0 ? { unmeasuredHelpers: unmeasured } : {}),
		},
	};
}

/**
 * What the turn added.
 *
 * Any of these can be negative. Compaction and branching both shrink a session, and
 * reporting what the agent says beats hiding it behind a floor of zero.
 */
function spendBetween(before: Spend, after: Spend): Spend {
	return {
		tokens: {
			input: after.tokens.input - before.tokens.input,
			output: after.tokens.output - before.tokens.output,
			reasoning: after.tokens.reasoning - before.tokens.reasoning,
			cacheRead: after.tokens.cacheRead - before.tokens.cacheRead,
			cacheWrite: after.tokens.cacheWrite - before.tokens.cacheWrite,
			total: after.tokens.total - before.tokens.total,
		},
		cost: after.cost - before.cost,
		premiumRequests: after.premiumRequests - before.premiumRequests,
	};
}

function requestSpend(records: RequestUsageRecord[]) {
	if (records.length === 0) return undefined;
	const tokens: TurnTokenDelta = {
		input: 0,
		output: 0,
		reasoning: 0,
		cacheRead: 0,
		cacheWrite: 0,
		total: 0,
	};
	let measured = false;
	for (const record of records) {
		if (!record.tokens) continue;
		measured = true;
		for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const)
			tokens[key] += record.tokens[key];
		tokens.reasoning += record.tokens.reasoning ?? 0;
	}
	return {
		...(measured ? { tokens } : {}),
		...(records.every((record) => record.cost !== undefined)
			? { cost: records.reduce((sum, record) => sum + (record.cost ?? 0), 0) }
			: {}),
	};
}

function delegatedRequests(records: RequestUsageRecord[]): { delegated?: DelegatedSpend } {
	const children = records.filter((record) => record.childAgentId);
	if (children.length === 0) return {};
	const spent = requestSpend(children);
	const helpers = new Set(children.map((record) => record.childAgentId));
	const unmeasured = new Set(
		children.filter((record) => !record.tokens).map((record) => record.childAgentId),
	);
	return {
		delegated: {
			helpers: helpers.size,
			...(spent?.cost !== undefined ? { cost: spent.cost } : {}),
			...(spent?.tokens ? { tokens: spent.tokens.total } : {}),
			...(unmeasured.size > 0 ? { unmeasuredHelpers: unmeasured.size } : {}),
		},
	};
}
