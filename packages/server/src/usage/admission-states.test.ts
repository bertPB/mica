import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdmissionReply } from "@mica/agent-host/wire";
import type { AdmissionSettings, SessionState } from "@mica/protocol";
import { AdmissionCoordinator } from "./admission.ts";
import { admissionConnection } from "./admission-connection.ts";
import { AdmissionStates } from "./admission-states.ts";
import { RequestUsageStore } from "./requests.ts";

type Entries = NonNullable<SessionState["admission"]>;

let directory: string;
let settings: AdmissionSettings;
let published: Entries[];
let states: AdmissionStates;
let connection: ReturnType<typeof connect>;
let coordinator: AdmissionCoordinator;
let usage: RequestUsageStore;

function connect() {
	return admissionConnection(
		coordinator,
		usage,
		async () => settings,
		(sessionId, change) => states.update(sessionId, change),
	);
}

/** Sends a request and resolves with the first reply of each kind. */
function acquire(requestId: string, agentId?: string) {
	const replies = {
		"admission.granted": Promise.withResolvers<void>(),
		"admission.waiting": Promise.withResolvers<void>(),
		"admission.denied": Promise.withResolvers<void>(),
		"admission.budget": Promise.withResolvers<void>(),
	};
	connection.onAdmission(
		{
			type: "admission.acquire",
			requestId,
			rootSessionId: "root",
			provider: "test",
			modelId: "test",
			kind: "turn",
			maxOutputTokens: 10,
			...(agentId ? { agentId } : {}),
		},
		(reply: AdmissionReply) => replies[reply.type].resolve(),
	);
	return {
		granted: replies["admission.granted"].promise,
		waiting: replies["admission.waiting"].promise,
		denied: replies["admission.denied"].promise,
	};
}

async function release(requestId: string) {
	await usage.append({
		requestId,
		rootSessionId: "root",
		kind: "assistant",
		at: Date.now(),
		tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
	});
	connection.onAdmission(
		{ type: "admission.release", requestId, usageRequestId: requestId },
		() => {},
	);
}

/** Lets rejected and queued requests settle through a real disk read, then passes the delay. */
async function pastDelay() {
	await readdir(directory);
	jest.advanceTimersByTime(2_000);
}

beforeEach(async () => {
	jest.useFakeTimers();
	directory = await mkdtemp(join(tmpdir(), "admission-states-"));
	settings = { maxConcurrentRequests: 1 };
	published = [];
	usage = new RequestUsageStore({ agentDir: directory });
	coordinator = new AdmissionCoordinator(usage, settings);
	states = new AdmissionStates((_, entries) => published.push(entries));
	connection = connect();
});

afterEach(async () => {
	connection.onAdmissionExit();
	jest.useRealTimers();
	await usage.read("root");
	await rm(directory, { recursive: true, force: true });
});

test("a request granted at once publishes nothing, then or when it ends", async () => {
	await acquire("one").granted;
	await release("one");
	await acquire("two").granted;
	await pastDelay();
	expect(published).toEqual([]);
});

test("a wait that ends before the delay publishes nothing", async () => {
	await acquire("one").granted;
	const two = acquire("two");
	await two.waiting;
	await release("one");
	await two.granted;
	await pastDelay();
	expect(published).toEqual([]);
});

test("a wait that lasts is published once, kept for a new client, and cleared when granted", async () => {
	await acquire("one").granted;
	const two = acquire("two", "child");
	await two.waiting;
	expect(states.get("root")).toEqual([]);
	await pastDelay();
	const shown = [
		expect.objectContaining({
			agentId: "child",
			status: "waiting",
			reason: "Waiting: 1 of 1 requests in flight for test",
		}),
	];
	expect(states.get("root")).toEqual(shown);
	coordinator.updateQuota([]);
	await pastDelay();
	expect(published).toEqual([shown]);
	await release("one");
	await two.granted;
	expect(published).toEqual([shown, []]);
});

test("a refusal is published at once and stands until that agent's next request is granted", async () => {
	settings = { maxConcurrentRequests: 2, rootTokenLimit: 5 };
	await acquire("one").denied;
	const refusal = [expect.objectContaining({ status: "blocked" })];
	expect(published).toEqual([refusal]);
	settings = { maxConcurrentRequests: 2 };
	await acquire("two", "child").granted;
	expect(published).toEqual([refusal]);
	await acquire("three").granted;
	expect(published).toEqual([refusal, []]);
});

const endings = {
	cancel: () => connection.onAdmission({ type: "admission.cancel", requestId: "two" }, () => {}),
	disconnect: () => connection.onAdmissionDisconnect(),
	exit: () => connection.onAdmissionExit(),
};
test.each([
	["cancel", false],
	["cancel", true],
	["disconnect", false],
	["disconnect", true],
	["exit", false],
	["exit", true],
] as const)("a wait ended by %s leaves nothing behind (already shown: %p)", async (how, shown) => {
	await acquire("one").granted;
	await acquire("two", "child").waiting;
	if (shown) await pastDelay();
	const ofChild = () => states.get("root").filter((entry) => entry.agentId === "child");
	expect(ofChild()).toHaveLength(shown ? 1 : 0);
	endings[how]();
	await pastDelay();
	expect(ofChild()).toEqual([]);
	if (!shown) expect(published.flat().filter((entry) => entry.agentId === "child")).toEqual([]);
});
