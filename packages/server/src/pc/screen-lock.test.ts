import { expect, test } from "bun:test";
import { SCREEN_IDLE_MS, ScreenLock, type ScreenUser } from "./screen-lock.ts";

function setup() {
	let now = 0;
	const lock = new ScreenLock(() => now, 0);
	const user = (sessionId: string) => {
		const state = { entitled: true };
		const user: ScreenUser = {
			sessionId,
			title: sessionId.toUpperCase(),
			isEntitled: () => state.entitled,
		};
		return { user, state };
	};
	const take = (who: { user: ScreenUser }, signal = new AbortController().signal) =>
		lock.take("vm", who.user, signal);
	return { lock, a: user("a"), b: user("b"), take, pass: (ms: number) => (now += ms) };
}

test("a thread keeps the screen between its calls, and the other one learns who has it", async () => {
	const { a, b, take, lock } = setup();
	expect(await take(a)).toHaveProperty("isNew");
	expect(await take(b)).toEqual({ holder: a.user });
	expect(await take(a)).toHaveProperty("isNew");
	lock.release("a");
	expect(await take(b)).toHaveProperty("isNew");
	expect(await take(a)).toEqual({ holder: b.user });
	expect(await lock.take("other vm", a.user, new AbortController().signal)).toHaveProperty("isNew");
});

test("a waiting thread gets the screen as soon as it is free", async () => {
	const lock = new ScreenLock(Date.now, 5_000);
	const { a, b } = setup();
	const signal = new AbortController().signal;
	expect(await lock.take("vm", a.user, signal)).toHaveProperty("isNew");
	const waited: string[] = [];
	const taken = lock.take("vm", b.user, signal, (holder) => waited.push(holder.title));
	lock.release("a");
	expect(await taken).toHaveProperty("isNew");
	expect(waited).toEqual(["A"]);
	const controller = new AbortController();
	const stopped = lock.take("vm", a.user, controller.signal);
	controller.abort();
	await expect(stopped).rejects.toThrow();
});

test("a turn that ended, access that was lost and a long pause all free the screen", async () => {
	for (const lose of ["entitlement", "time"] as const) {
		const { a, b, take, pass } = setup();
		expect(await take(a)).toHaveProperty("isNew");
		if (lose === "entitlement") a.state.entitled = false;
		else pass(SCREEN_IDLE_MS);
		expect(await take(b)).toHaveProperty("isNew");
	}
});

test("a long call keeps the screen no longer than others do, and learns that it was away", async () => {
	const { a, b, take, pass } = setup();
	expect(await take(a)).toEqual({ isNew: true });
	pass(SCREEN_IDLE_MS - 1);
	expect(await take(a)).toEqual({ isNew: false });
	pass(SCREEN_IDLE_MS);
	expect(await take(b)).toEqual({ isNew: true });
	expect(await take(a)).toEqual({ holder: b.user });
	b.state.entitled = false;
	expect(await take(a)).toEqual({ isNew: true });
});
