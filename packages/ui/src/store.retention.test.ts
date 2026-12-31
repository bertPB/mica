import { afterEach, beforeEach, expect, test } from "bun:test";
import { emptyTimeline } from "./lib/timeline.ts";
import { useStore } from "./store.ts";

const pristine = useStore.getState();
const page = { messages: [], hasOlder: false, totalMessages: 0 };
let sent: Record<string, unknown>[];
let held: Promise<typeof page> | undefined;
let heldRelease: Promise<unknown> | undefined;

beforeEach(() => {
	sent = [];
	held = undefined;
	heldRelease = undefined;
	useStore.setState({
		...pristine,
		status: "open",
		client: {
			send: async (request: Record<string, unknown>) => {
				sent.push(request);
				const releasing =
					request.command === "unsubscribe" ||
					(request.command === "subscribe" && request.passive === true);
				if (releasing && request.sessionId === "first" && heldRelease) return heldRelease;
				if (request.command === "getMessages") {
					if (request.sessionId === "held" && held) return held;
					return page;
				}
				if (request.command === "getBranchPoints") return [];
				if (request.command === "subscribe") return { subscribed: true };
				return {};
			},
		} as never,
	});
});
afterEach(() => useStore.setState(pristine));

async function visitMany() {
	for (let i = 0; i < 8; i++) await useStore.getState().selectSession(`s${i}`);
}

test("oldest viewed transcript is forgotten and opening it reads again", async () => {
	await visitMany();
	const state = useStore.getState();
	for (const key of [
		"timelines",
		"historyLoaded",
		"timelineRevisions",
		"sessionEventLog",
		"compactedHistory",
		"hasOlder",
		"activeHasOlder",
		"historyAgentRuns",
		"branchPoints",
		"sessionLoadStates",
	] as const) {
		expect(Object.hasOwn(state[key], "s0")).toBe(false);
	}
	expect(state.historyLoaded.s1).toBe(true);
	await state.selectSession("s0");
	expect(sent.filter((r) => r.command === "getMessages" && r.sessionId === "s0")).toHaveLength(2);
	expect(useStore.getState().historyLoaded.s0).toBe(true);
	expect(useStore.getState().timelines.s0).toBeDefined();
	expect(useStore.getState().sessionLoadStates.s0).toBe("ready");
});

test("busy, streaming and asking sessions do not spend the idle budget", async () => {
	await useStore.getState().selectSession("busy");
	await useStore.getState().selectSession("streaming");
	await useStore.getState().selectSession("asking");
	useStore.setState((state) => ({
		activity: { busy: true },
		timelines: { ...state.timelines, streaming: { ...emptyTimeline(), streaming: true } },
		asks: { asking: { requestId: "ask" } as never },
	}));
	await visitMany();
	for (const id of ["busy", "streaming", "asking"])
		expect(useStore.getState().historyLoaded[id]).toBe(true);
	expect(useStore.getState().historyLoaded.s0).toBeUndefined();
});

test("eviction unsubscribes a passive follower", async () => {
	await useStore.getState().selectSession("followed", { attach: "immediate" });
	useStore.setState({ attachments: { followed: "attached" } });
	await visitMany();
	await Promise.resolve();
	expect(
		sent.some((r) => r.command === "subscribe" && r.sessionId === "followed" && r.passive === true),
	).toBe(true);
	expect(sent.some((r) => r.command === "unsubscribe" && r.sessionId === "followed")).toBe(true);
});

test("an abandoned history response cannot restore an evicted transcript", async () => {
	const deferred = Promise.withResolvers<typeof page>();
	held = deferred.promise;
	const opening = useStore.getState().selectSession("held");
	await Promise.resolve();
	await visitMany();
	deferred.resolve(page);
	await opening;
	expect(useStore.getState().timelines.held).toBeUndefined();
	expect(useStore.getState().historyLoaded.held).toBeUndefined();
});

test("a selection still releasing the last one cannot restore its transcript once evicted", async () => {
	await useStore.getState().selectSession("first", { attach: "immediate" });
	expect(useStore.getState().subscribedSessionId).toBe("first");
	const release = Promise.withResolvers<unknown>();
	heldRelease = release.promise;
	const late = useStore.getState().selectSession("late");
	while (!sent.some((r) => r.command === "subscribe" && r.passive === true))
		await new Promise((resolve) => setTimeout(resolve, 0));
	await visitMany();
	expect(sent.some((r) => r.command === "getMessages" && r.sessionId === "late")).toBe(false);
	release.resolve({});
	await late;
	expect(sent.some((r) => r.command === "getMessages" && r.sessionId === "late")).toBe(true);
	expect(useStore.getState().timelines.late).toBeUndefined();
	expect(useStore.getState().historyLoaded.late).toBeUndefined();
});
