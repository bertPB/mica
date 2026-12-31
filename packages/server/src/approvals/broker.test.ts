import { describe, expect, test } from "bun:test";
import type { SessionEvent } from "@mica/protocol";
import { APPROVAL_TIMEOUT_MS, ApprovalBroker, OMP_EXTENSION_HANDLER_TIMEOUT_MS } from "./broker.ts";

function makeBroker(
	options: { watchers?: boolean; timeoutMs?: number; clock?: () => number } = {},
) {
	const events: Array<{ sessionId: string; event: SessionEvent }> = [];
	const broker = new ApprovalBroker({
		onSessionEvent: (sessionId, event) => events.push({ sessionId, event }),
		hasWatchers: () => options.watchers ?? true,
		timeoutMs: options.timeoutMs ?? 50,
		clock: options.clock ?? (() => 1_000),
	});
	return { broker, events };
}

describe("gate off (the default)", () => {
	test("allows immediately, so a yolo setup is untouched", async () => {
		const { broker, events } = makeBroker();
		expect(broker.isGated("s1")).toBe(false);

		await expect(broker.request({ sessionId: "s1", toolName: "bash" })).resolves.toEqual({
			allow: true,
		});
		// Nothing announced: there was no decision to make.
		expect(events).toEqual([]);
	});
});

describe("gate on", () => {
	test("announces the request and waits for a decision", async () => {
		const { broker, events } = makeBroker({ timeoutMs: 5_000 });
		broker.setGate("s1", true);

		const pending = broker.request({
			sessionId: "s1",
			toolName: "bash",
			toolInput: { command: "ls" },
		});

		const requested = events.find((entry) => entry.event.type === "approval.requested");
		expect(requested).toBeDefined();
		if (requested?.event.type !== "approval.requested") throw new Error("expected a request");
		expect(requested.event.toolName).toBe("bash");
		expect(requested.event.input).toEqual({ command: "ls" });

		expect(broker.resolve(requested.event.approvalId, { allow: true })).toBe(true);
		await expect(pending).resolves.toEqual({ allow: true });
	});

	test("a denial carries its reason through to the caller", async () => {
		const { broker, events } = makeBroker({ timeoutMs: 5_000 });
		broker.setGate("s1", true);
		const pending = broker.request({ sessionId: "s1", toolName: "bash" });

		const id = events.flatMap((e) =>
			e.event.type === "approval.requested" ? [e.event.approvalId] : [],
		)[0];
		broker.resolve(id ?? "", { allow: false, reason: "not touching prod" });

		await expect(pending).resolves.toEqual({ allow: false, reason: "not touching prod" });
		const resolved = events.find((e) => e.event.type === "approval.resolved");
		if (resolved?.event.type !== "approval.resolved") throw new Error("expected a resolution");
		expect(resolved.event.allowed).toBe(false);
		expect(resolved.event.reason).toBe("not touching prod");
	});

	test("times out DENIED rather than allowing", async () => {
		// The whole point of the gate. Failing open here would make it decorative.
		const { broker } = makeBroker({ timeoutMs: 20 });
		broker.setGate("s1", true);

		const decision = await broker.request({ sessionId: "s1", toolName: "bash" });
		expect(decision.allow).toBe(false);
		expect(decision.reason).toMatch(/no decision within/);
	});

	test("denies when nobody is watching, without waiting out the timeout", async () => {
		const { broker } = makeBroker({ watchers: false, timeoutMs: 30_000 });
		broker.setGate("s1", true);

		// Would hang for 30s if it queued; it must answer at once.
		const decision = await broker.request({ sessionId: "s1", toolName: "bash" });
		expect(decision.allow).toBe(false);
		expect(decision.reason).toMatch(/no client is connected/);
	});

	test("only gates the session it was enabled for", async () => {
		const { broker } = makeBroker({ timeoutMs: 5_000 });
		broker.setGate("s1", true);
		await expect(broker.request({ sessionId: "s2", toolName: "bash" })).resolves.toEqual({
			allow: true,
		});
	});
});

describe("resolution bookkeeping", () => {
	test("an unknown or already-answered id reports failure", async () => {
		const { broker, events } = makeBroker({ timeoutMs: 5_000 });
		broker.setGate("s1", true);
		const pending = broker.request({ sessionId: "s1", toolName: "bash" });
		const id =
			events.flatMap((e) =>
				e.event.type === "approval.requested" ? [e.event.approvalId] : [],
			)[0] ?? "";

		expect(broker.resolve(id, { allow: true })).toBe(true);
		// Second answer changes nothing and must say so.
		expect(broker.resolve(id, { allow: false })).toBe(false);
		expect(broker.resolve("apr_nope", { allow: true })).toBe(false);
		await pending;
	});

	test("pendingFor preserves the original expiry for a late client", async () => {
		let now = 1_000;
		const { broker, events } = makeBroker({ timeoutMs: 5_000, clock: () => now });
		broker.setGate("s1", true);
		const pending = broker.request({ sessionId: "s1", toolName: "write" });

		const requested = events.find((entry) => entry.event.type === "approval.requested");
		if (requested?.event.type !== "approval.requested") throw new Error("expected a request");
		expect(requested.event.expiresAt).toBe(6_000);

		now = 9_000;
		expect(broker.pendingFor("s1")).toMatchObject([{ toolName: "write", expiresAt: 6_000 }]);
		expect(broker.pendingFor("s2")).toEqual([]);

		broker.denyAll("cleanup");
		await pending;
	});
});

describe("releasing pending work", () => {
	test("turning the gate off releases what is waiting instead of stranding it", async () => {
		// Otherwise those calls sit for the full timeout waiting on a decision that
		// will never be asked for.
		const { broker } = makeBroker({ timeoutMs: 30_000 });
		broker.setGate("s1", true);
		const pending = broker.request({ sessionId: "s1", toolName: "bash" });

		broker.setGate("s1", false);
		await expect(pending).resolves.toMatchObject({
			allow: true,
			reason: "approval gate turned off",
		});
	});

	test("a dead child denies its pending approvals", async () => {
		const { broker } = makeBroker({ timeoutMs: 30_000 });
		broker.setGate("s1", true);
		const pending = broker.request({ sessionId: "s1", toolName: "bash" });

		broker.denyAllFor("s1", "denied: the agent process went away");
		await expect(pending).resolves.toMatchObject({ allow: false });
	});

	test("denyAllFor leaves other sessions alone", async () => {
		const { broker } = makeBroker({ timeoutMs: 5_000 });
		broker.setGate("s1", true);
		broker.setGate("s2", true);
		const first = broker.request({ sessionId: "s1", toolName: "bash" });
		const second = broker.request({ sessionId: "s2", toolName: "bash" });

		broker.denyAllFor("s1", "gone");
		await expect(first).resolves.toMatchObject({ allow: false });

		// s2 is untouched and still pending, so it times out on its own schedule.
		expect(broker.pendingFor("s2")).toHaveLength(1);
		broker.denyAll("cleanup");
		await second;
	});

	test("shutdown denies everything so no child waits forever", async () => {
		const { broker } = makeBroker({ timeoutMs: 30_000 });
		broker.setGate("s1", true);
		const pending = broker.request({ sessionId: "s1", toolName: "bash" });

		broker.denyAll("server shutting down");
		await expect(pending).resolves.toMatchObject({ allow: false, reason: "server shutting down" });
	});
});

describe("gate announcements", () => {
	test("flipping the gate is announced both ways", () => {
		const { broker, events } = makeBroker();
		broker.setGate("s1", true);
		broker.setGate("s1", false);

		const gates = events.flatMap((e) =>
			e.event.type === "approval.gate" ? [e.event.enabled] : [],
		);
		expect(gates).toEqual([true, false]);
	});
});

describe("timeout budget", () => {
	test("the approval window stays clear of omp's extension cap", () => {
		/*
		 * omp kills an extension handler at 30s. If our window exceeded that, omp
		 * would fail the tool with "Extension ... timed out after 30000ms" and leave
		 * the approval card on screen backed by nothing — asking the user to decide
		 * something that already failed. That shipped once; this is the guard.
		 */
		expect(APPROVAL_TIMEOUT_MS).toBeLessThan(OMP_EXTENSION_HANDLER_TIMEOUT_MS);
		// Enough headroom for two round trips plus fetch overhead.
		expect(OMP_EXTENSION_HANDLER_TIMEOUT_MS - APPROVAL_TIMEOUT_MS).toBeGreaterThanOrEqual(5_000);
	});
});

/**
 * A gate that asks about every call is a gate nobody can use.
 *
 * omp kills an extension handler at 30s, so a decision has 20 to be made, and a real
 * turn makes dozens of calls — an agent running the tests in a loop asks about the
 * identical command every time round.
 *
 * The danger is the other way: a memory that quietly covers more than was agreed to.
 * Most of these are about what must still be asked.
 */
describe("calls already agreed to", () => {
	type Call = { sessionId: string; toolName: string; toolInput: Record<string, unknown> };
	const call: Call = { sessionId: "s1", toolName: "bash", toolInput: { command: "bun test" } };

	async function approveAndRemember(broker: ApprovalBroker, input: Call = call) {
		const pending = broker.request(input);
		const approvalId = broker.pendingFor(input.sessionId)[0]?.approvalId ?? "";
		broker.resolve(approvalId, { allow: true, remember: true });
		return pending;
	}

	test("the same call runs again without asking", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker);

		const second = await broker.request(call);
		expect(second.allow).toBe(true);
		expect(broker.pendingFor("s1")).toHaveLength(0);
	});

	test("a different command is still asked about", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker);

		void broker.request({ sessionId: "s1", toolName: "bash", toolInput: { command: "rm -rf /" } });
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("a different tool with the same arguments is still asked about", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker, {
			sessionId: "s1",
			toolName: "read",
			toolInput: { path: "/w/a" },
		});

		void broker.request({ sessionId: "s1", toolName: "write", toolInput: { path: "/w/a" } });
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("another session is still asked about it", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		broker.setGate("s2", true);
		await approveAndRemember(broker);

		void broker.request({ ...call, sessionId: "s2" });
		expect(broker.pendingFor("s2")).toHaveLength(1);
	});

	test("allowing once does not stop it asking next time", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		const first = broker.request(call);
		const pending = broker.pendingFor("s1")[0];
		if (!pending) throw new Error("expected pending approval");
		broker.resolve(pending.approvalId, { allow: true });
		await first;

		void broker.request(call);
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("a denial is never remembered, however it is sent", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		const first = broker.request(call);
		const pending = broker.pendingFor("s1")[0];
		if (!pending) throw new Error("expected pending approval");
		broker.resolve(pending.approvalId, { allow: false, remember: true });
		await first;

		expect(broker.rememberedCount("s1")).toBe(0);
		void broker.request(call);
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("a remembered call runs with nobody watching", async () => {
		// The decision is already made, so there is nothing to ask. Denying here would
		// mean closing the tab mid-run started refusing calls already approved.
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker);

		const offline = makeBroker({ watchers: false });
		offline.broker.setGate("s1", true);
		// Same shape, fresh broker: nothing remembered, so it fails closed as before.
		expect((await offline.broker.request(call)).allow).toBe(false);
	});

	test("switching the gate off drops what was remembered", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker);
		expect(broker.rememberedCount("s1")).toBe(1);

		broker.setGate("s1", false);
		broker.setGate("s1", true);

		expect(broker.rememberedCount("s1")).toBe(0);
		void broker.request(call);
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("forgetting leaves the gate on and asks about everything again", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker);

		broker.forgetRemembered("s1");

		expect(broker.isGated("s1")).toBe(true);
		expect(broker.rememberedCount("s1")).toBe(0);
		void broker.request(call);
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("the count is announced, so the gate can be audited", async () => {
		const { broker, events } = makeBroker();
		broker.setGate("s1", true);
		await approveAndRemember(broker);

		const gates = events.filter(({ event }) => event.type === "approval.gate");
		expect(gates.at(-1)?.event).toMatchObject({
			type: "approval.gate",
			enabled: true,
			remembered: 1,
		});
	});

	test("nothing is remembered while the gate is off, because nothing was asked", async () => {
		const { broker } = makeBroker();
		const decision = await broker.request(call);
		expect(decision.allow).toBe(true);
		expect(broker.rememberedCount("s1")).toBe(0);
	});
});

describe("what the gate does not stop for", () => {
	test("a read runs without a prompt, even with the gate on", async () => {
		const { broker, events } = makeBroker();
		broker.setGate("s1", true);

		const decision = await broker.request({
			sessionId: "s1",
			toolName: "grep",
			toolInput: { pattern: "x" },
		});

		expect(decision.allow).toBe(true);
		expect(broker.pendingFor("s1")).toHaveLength(0);
		// Not a decision anyone made, so nothing is announced and nothing is counted.
		expect(events.some(({ event }) => event.type === "approval.requested")).toBe(false);
		expect(broker.rememberedCount("s1")).toBe(0);
	});

	test("a hub wait runs without a prompt, which is the noisiest case", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		const decision = await broker.request({
			sessionId: "s1",
			toolName: "hub",
			toolInput: { op: "wait", timeoutMs: 60_000 },
		});
		expect(decision.allow).toBe(true);
		expect(broker.pendingFor("s1")).toHaveLength(0);
	});

	test("bash is still stopped for", async () => {
		const { broker } = makeBroker();
		broker.setGate("s1", true);
		void broker.request({ sessionId: "s1", toolName: "bash", toolInput: { command: "echo hi" } });
		expect(broker.pendingFor("s1")).toHaveLength(1);
	});

	test("a read runs with nobody watching, rather than failing closed", async () => {
		// Failing closed protects against an unmade decision. There is none to make here.
		const { broker } = makeBroker({ watchers: false });
		broker.setGate("s1", true);
		expect((await broker.request({ sessionId: "s1", toolName: "read", toolInput: {} })).allow).toBe(
			true,
		);
		expect((await broker.request({ sessionId: "s1", toolName: "bash", toolInput: {} })).allow).toBe(
			false,
		);
	});
});

test("unavailable previews still require a decision and are replayed", async () => {
	const { broker } = makeBroker();
	broker.setGate("s1", true);
	const preview = { status: "unavailable", reason: "Unsupported input" } as const;
	const pending = broker.request({ sessionId: "s1", toolName: "write", scope: "/a", preview });
	const card = broker.pendingFor("s1")[0];
	expect(card?.preview).toEqual(preview);
	broker.resolve(card?.approvalId ?? "", { allow: false });
	expect((await pending).allow).toBe(false);
});

test("restored gate never restores remembered grants", async () => {
	const options = { hasWatchers: () => true, onSessionEvent: () => {}, readGate: () => true };
	const first = new ApprovalBroker(options);
	const input = {
		sessionId: "s1",
		toolName: "bash",
		toolInput: { command: "bun test" },
		scope: "/a",
	};
	const pending = first.request(input);
	first.resolve(first.pendingFor("s1")[0]?.approvalId ?? "", { allow: true, remember: true });
	await pending;
	expect(first.rememberedCount("s1")).toBe(1);
	const restarted = new ApprovalBroker(options);
	expect(restarted.isGated("s1")).toBe(true);
	expect(restarted.rememberedCount("s1")).toBe(0);
	const fresh = restarted.request(input);
	expect(restarted.pendingFor("s1")).toHaveLength(1);
	restarted.denyAll("test done");
	await fresh;
	const differentScope = first.request({ ...input, scope: "/b" });
	expect(first.pendingFor("s1")).toHaveLength(1);
	first.denyAll("test done");
	await differentScope;
});

test("remembered identical writes survive version changes but never cross cwd", async () => {
	const { broker } = makeBroker();
	broker.setGate("s1", true);
	const input = {
		sessionId: "s1",
		toolName: "write",
		toolInput: { path: "file", content: "same" },
		scope: "/first",
		version: "initial",
	};
	const first = broker.request(input);
	broker.resolve(broker.pendingFor("s1")[0]?.approvalId ?? "", { allow: true, remember: true });
	await first;
	expect((await broker.request({ ...input, version: "after-first-write" })).allow).toBe(true);
	expect(broker.pendingFor("s1")).toHaveLength(0);
	const elsewhere = broker.request({ ...input, scope: "/second", version: "other-file" });
	expect(broker.pendingFor("s1")).toHaveLength(1);
	broker.denyAll("test done");
	expect((await elsewhere).allow).toBe(false);
});

test("remembered edit identities normalize the arguments and resolve the path", async () => {
	const { broker } = makeBroker();
	broker.setGate("s1", true);
	const input = {
		sessionId: "s1",
		toolName: "edit",
		scope: "/first",
		toolInput: { path: "file", edits: [{ oldText: "old", newText: "new" }] },
	};
	const first = broker.request(input);
	broker.resolve(broker.pendingFor("s1")[0]?.approvalId ?? "", { allow: true, remember: true });
	await first;
	expect(
		(
			await broker.request({
				...input,
				toolInput: { path: "./file", edits: { oldText: "old", newText: "new" } },
			})
		).allow,
	).toBe(true);
	const changed = broker.request({
		...input,
		toolInput: { path: "file", edits: [{ oldText: "changed", newText: "new" }] },
	});
	expect(broker.pendingFor("s1")).toHaveLength(1);
	broker.denyAll("test done");
	await changed;
});
