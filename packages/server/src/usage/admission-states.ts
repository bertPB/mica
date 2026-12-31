import type { SessionState } from "@mica/protocol";

type AdmissionEntry = NonNullable<SessionState["admission"]>[number];

export type AdmissionChange =
	| AdmissionEntry
	| { requestId: string; agentId?: string; status: "granted" }
	| { requestId: string; status: "ended" };

/*
 * A slot stays taken for up to a second after its request ended, while the coordinator waits
 * for the usage record, and then for one disk write. A wait has to outlast that handover, or
 * helpers sharing the limit flash a wait at nearly every turn.
 */
const SHOW_WAIT_AFTER_MS = 2_000;

/** What clients are told about requests that are held back or refused. */
export class AdmissionStates {
	#shown = new Map<string, AdmissionEntry[]>();
	#unshown = new Map<string, { entry: AdmissionEntry; timer: ReturnType<typeof setTimeout> }>();

	constructor(private readonly publish: (sessionId: string, entries: AdmissionEntry[]) => void) {}

	get(sessionId: string): AdmissionEntry[] {
		return this.#shown.get(sessionId) ?? [];
	}

	update(sessionId: string, change: AdmissionChange): void {
		const { requestId } = change;
		const unshown = this.#unshown.get(requestId);
		if (change.status === "waiting") {
			const shown = this.get(sessionId).find((entry) => entry.requestId === requestId);
			if (shown) {
				if (shown.reason !== change.reason) this.#replace(sessionId, change, change);
			} else if (unshown) unshown.entry = change;
			else {
				const timer = setTimeout(() => {
					const entry = this.#unshown.get(requestId)?.entry;
					this.#unshown.delete(requestId);
					if (entry) this.#replace(sessionId, entry, entry);
				}, SHOW_WAIT_AFTER_MS);
				timer.unref();
				this.#unshown.set(requestId, { entry: change, timer });
			}
			return;
		}
		clearTimeout(unshown?.timer);
		this.#unshown.delete(requestId);
		this.#replace(sessionId, change, change.status === "blocked" ? change : undefined);
	}

	#replace(sessionId: string, change: AdmissionChange, entry?: AdmissionEntry): void {
		const previous = this.get(sessionId);
		// An agent's refusal stands until a later request of that agent gets further.
		const entries = previous.filter(
			(shown) =>
				shown.requestId !== change.requestId &&
				!(
					change.status !== "ended" &&
					shown.status === "blocked" &&
					shown.agentId === change.agentId
				),
		);
		if (!entry && entries.length === previous.length) return;
		if (entry) entries.push(entry);
		this.#shown.set(sessionId, entries);
		this.publish(sessionId, entries);
	}
}
