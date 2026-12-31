/**
 * One conversation at a time has a machine's mouse, keyboard and foreground.
 *
 * It keeps them between calls, because an open menu closes when another window comes to the front.
 * Whether it still has them is worked out when somebody else asks, from what is true at that
 * moment, so there is no release that a crash or a lost connection could skip. A server restart
 * forgets all of it.
 */
export type ScreenUser = {
	sessionId: string;
	title: string;
	/** Its turn still runs and it may still use the machine. */
	isEntitled(): boolean;
};

type Held = { user: ScreenUser; usedAt: number };

export const SCREEN_WAIT_MS = 8_000;
export const SCREEN_IDLE_MS = 2 * 60_000;
const POLL_MS = 100;

export class ScreenLock {
	readonly #held = new Map<string, Held>();

	constructor(
		private readonly clock: () => number = Date.now,
		private readonly waitMs = SCREEN_WAIT_MS,
	) {}

	holder(deviceId: string): ScreenUser | undefined {
		const held = this.#held.get(deviceId);
		if (!held) return undefined;
		if (held.user.isEntitled() && this.clock() - held.usedAt < SCREEN_IDLE_MS) return held.user;
		this.#held.delete(deviceId);
		return undefined;
	}

	/**
	 * Waits a moment for the screen. To be asked before each step that needs it, because a call can
	 * wait for minutes between two of them. `isNew` when others may have used it since the last time.
	 * Returns the one who has it when that takes too long.
	 */
	async take(
		deviceId: string,
		user: ScreenUser,
		signal: AbortSignal,
		onWait?: (holder: ScreenUser) => void,
	): Promise<{ isNew: boolean } | { holder: ScreenUser }> {
		const until = this.clock() + this.waitMs;
		for (let waited = false; ; waited = true) {
			signal.throwIfAborted();
			const holder = this.holder(deviceId);
			if (!holder || holder.sessionId === user.sessionId) {
				this.#held.set(deviceId, { user, usedAt: this.clock() });
				return { isNew: !holder };
			}
			if (this.clock() >= until) return { holder };
			if (!waited) onWait?.(holder);
			await Bun.sleep(POLL_MS);
		}
	}

	/** Its turn ended, so nothing it left open on the screen has to stay. */
	release(sessionId: string): void {
		for (const [deviceId, { user }] of this.#held)
			if (user.sessionId === sessionId) this.#held.delete(deviceId);
	}
}
