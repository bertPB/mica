import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cancelWatchToolFor } from "./tools.ts";
import { GitHubWatches } from "./watches.ts";

const prepared = {
	target: { kind: "run" as const, owner: "org", repo: "repo", runId: 10, attempt: 1 },
	url: "https://github.com/org/repo/actions/runs/10",
	label: "CI",
};
const stores: GitHubWatches[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const store of stores.splice(0)) await store.stop();
	for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function path() {
	const dir = await mkdtemp(join(tmpdir(), "github-watches-"));
	directories.push(dir);
	return join(dir, "watches.json");
}

function store(options: ConstructorParameters<typeof GitHubWatches>[0]) {
	const watches = new GitHubWatches({ intervalMs: 5, ...options });
	stores.push(watches);
	return watches;
}

async function until(predicate: () => boolean | Promise<boolean>) {
	const end = Date.now() + 1500;
	while (!(await predicate())) {
		if (Date.now() >= end) throw new Error("Watch condition not reached");
		await Bun.sleep(5);
	}
}

test("dedupes pending registrations after restart and shares polling across sessions", async () => {
	let polls = 0;
	const delivered: string[] = [];
	const options: ConstructorParameters<typeof GitHubWatches>[0] = {
		path: await path(),
		poll: async () => {
			polls++;
			return { status: "passed" };
		},
		deliver: async (session, watch) => {
			delivered.push(`${session}:${watch.id}`);
			return "settled";
		},
		changed() {},
	};
	const first = store(options);
	const [original, duplicate] = await Promise.all([
		first.register("a", prepared),
		first.register("a", prepared),
	]);
	expect(duplicate).toEqual(original);
	await first.stop();
	const restarted = store(options);
	expect(await restarted.register("a", prepared)).toEqual(original);
	const other = await restarted.register("b", prepared);
	await restarted.start();
	await until(() => delivered.length === 2);
	expect(polls).toBe(1);
	expect(delivered.sort()).toEqual([`a:${original.id}`, `b:${other.id}`]);
	expect((await restarted.list("a"))[0]).not.toHaveProperty("target");
});

test("the cancellation tool lists and stops only the calling session's watches", async () => {
	const watches = store({
		path: await path(),
		poll: async () => ({ status: "passed" }),
		deliver: async () => "settled",
		changed() {},
	});
	const own = await watches.register("a", prepared);
	const other = await watches.register("b", prepared);
	const tool = cancelWatchToolFor(watches, "a");
	const signal = new AbortController().signal;
	expect(await tool.execute({}, signal)).toEqual({
		output: JSON.stringify([{ id: own.id, label: own.label, status: "pending" }]),
	});
	await expect(tool.execute({ watchId: other.id }, signal)).rejects.toThrow("No watch");
	await tool.execute({ watchId: own.id }, signal);
	expect((await watches.list("a"))[0]?.status).toBe("stopped");
	expect((await watches.list("b"))[0]?.status).toBe("pending");
});

test("the cancellation tool refuses both in-flight and settled delivery", async () => {
	let delivering = false;
	const finish = Promise.withResolvers<void>();
	const watches = store({
		path: await path(),
		poll: async () => ({ status: "passed" }),
		deliver: async () => {
			delivering = true;
			await finish.promise;
			return "settled";
		},
		changed() {},
	});
	const watch = await watches.register("a", prepared);
	const tool = cancelWatchToolFor(watches, "a");
	const signal = new AbortController().signal;
	await watches.start();
	try {
		await until(() => delivering);
		await expect(
			Promise.race([tool.execute({ watchId: watch.id }, signal), Bun.sleep(200)]),
		).rejects.toThrow("already started");
	} finally {
		finish.resolve();
	}
	await until(async () => (await watches.list("a"))[0]?.delivery === "started");
	await expect(tool.execute({ watchId: watch.id }, signal)).rejects.toThrow("already started");
});

test("cancel and service stop discard in-flight poll results without delivery", async () => {
	const result = Promise.withResolvers<{ status: "passed" }>();
	let started = false;
	let deliveries = 0;
	const watches = store({
		path: await path(),
		poll: () => {
			started = true;
			return result.promise;
		},
		deliver: async () => {
			deliveries++;
			return "settled";
		},
		changed() {},
	});
	const cancelled = await watches.register("a", prepared);
	await watches.register("b", prepared);
	await watches.start();
	await until(() => started);
	expect((await watches.cancel("a", cancelled.id))?.status).toBe("stopped");
	await watches.stop();
	result.resolve({ status: "passed" });
	await Bun.sleep(15);
	expect((await watches.list("a"))[0]?.status).toBe("stopped");
	expect((await watches.list("b"))[0]?.status).toBe("pending");
	expect(deliveries).toBe(0);
});

test("provider failures back off and become unavailable, while a hung poll expires", async () => {
	let now = 100;
	let failures = 0;
	const statuses: string[] = [];
	const watches = store({
		path: await path(),
		now: () => now,
		expiryMs: 100,
		poll: async (target) => {
			if (target.kind === "run" && target.runId === 11) return new Promise(() => {});
			failures++;
			throw new Error("provider offline");
		},
		deliver: async (_, watch) => {
			statuses.push(watch.status);
			return "settled";
		},
		changed() {},
	});
	await watches.register("a", prepared);
	await watches.register("b", { ...prepared, target: { ...prepared.target, runId: 11 } });
	await watches.start();
	await until(() => failures === 1);
	await Bun.sleep(20);
	expect(failures).toBe(1);
	for (const [attempt, time] of [
		[2, 110],
		[3, 130],
		[4, 170],
	] as const) {
		now = time;
		await until(() => failures === attempt);
		await watches.list("a");
	}
	await until(() => statuses.includes("unavailable"));
	now = 200;
	await until(() => statuses.includes("timed_out"));
	expect(statuses).toEqual(["unavailable", "timed_out"]);
});

test("failed completion delivery survives restart and acknowledgement prevents repeat delivery", async () => {
	let now = 100;
	const delivered: string[] = [];
	const options: ConstructorParameters<typeof GitHubWatches>[0] = {
		path: await path(),
		now: () => now,
		poll: async () => ({ status: "neutral" }),
		deliver: async (_, watch) => {
			delivered.push(watch.id);
			throw new Error("offline");
		},
		changed() {},
	};
	const first = store(options);
	const watch = await first.register("a", prepared);
	await first.start();
	await until(() => delivered.length === 1);
	await first.stop();
	await first.list("a");
	now += 100;
	const restarted = store({
		...options,
		deliver: async (_, watch) => {
			delivered.push(watch.id);
			return "settled";
		},
	});
	await restarted.start();
	await until(() => delivered.length === 2);
	await restarted.stop();
	await restarted.list("a");
	const acknowledged = store(options);
	await acknowledged.start();
	await Bun.sleep(25);
	expect(delivered).toEqual([watch.id, watch.id]);
});

test("voluntary delivery deferral retries at the regular cadence", async () => {
	let now = 100;
	let attempts = 0;
	const watches = store({
		path: await path(),
		now: () => now,
		poll: async () => ({ status: "passed" }),
		deliver: async () => (++attempts === 3 ? "settled" : "deferred"),
		changed() {},
	});
	await watches.register("a", prepared);
	await watches.start();
	for (const attempt of [1, 2, 3]) {
		await until(() => attempts === attempt);
		await watches.list("a");
		now += 5;
	}
	await Bun.sleep(15);
	expect(attempts).toBe(3);
	expect((await watches.list("a"))[0]?.status).toBe("passed");
});

test("a completed result can be stopped while queued but not after the host claims it", async () => {
	const awaiting = Promise.withResolvers<"deferred" | "started">();
	const requested = new Set<string>();
	const watches = store({
		path: await path(),
		intervalMs: 100,
		poll: async () => ({ status: "passed" }),
		deliver: async (sessionId) => {
			requested.add(sessionId);
			return sessionId === "busy" ? awaiting.promise : "started";
		},
		changed() {},
	});
	const busy = await watches.register("busy", prepared);
	const starting = await watches.register("idle", prepared);
	await watches.start();
	await until(() => requested.size === 2);
	const duplicate = await watches.register("busy", prepared);
	expect(duplicate).toMatchObject({ id: busy.id, delivery: "queued" });
	const stop = watches.cancel("busy", busy.id);
	awaiting.resolve("deferred");
	expect(await stop).toMatchObject({ status: "stopped" });
	expect(await watches.cancel("idle", starting.id)).toMatchObject({
		status: "passed",
		delivery: "started",
	});
});

test("Stop after an uncertain dispatch only probes for a receipt after restart", async () => {
	const attempted = Promise.withResolvers<void>();
	const filename = await path();
	const first = store({
		path: filename,
		intervalMs: 100,
		poll: async () => ({ status: "passed" }),
		deliver: async () => {
			attempted.resolve();
			throw new Error("Disconnected before receiving a response");
		},
		changed() {},
	});
	const watch = await first.register("session", prepared);
	await first.start();
	await attempted.promise;
	await first.stop();
	const probes: boolean[] = [];
	const restarted = store({
		path: filename,
		poll: async () => ({ status: "passed" }),
		deliver: async (_, __, probe) => {
			probes.push(probe);
			return "deferred";
		},
		changed() {},
	});
	expect(await restarted.cancel("session", watch.id)).toMatchObject({ delivery: "stopping" });
	await restarted.start();
	await until(async () => (await restarted.list("session"))[0]?.status === "stopped");
	expect(probes).toEqual([true]);
});

test("command watches dedupe, poll on their own interval, and deliver output at completion or expiry", async () => {
	let now = 100;
	const calls: string[] = [];
	const results: unknown[] = [];
	const watches = store({
		path: await path(),
		now: () => now,
		expiryMs: 1,
		poll: async (target) => {
			if (target.kind !== "command") throw new Error("Expected a command");
			calls.push(target.command);
			return target.command === "ready" && now >= 130
				? { status: "passed", detail: "ready" }
				: { status: "pending", detail: "not ready" };
		},
		deliver: async (_, watch) => {
			results.push(watch);
			return "settled";
		},
		changed() {},
	});
	const command = {
		label: "Deployment",
		target: { kind: "command" as const, cwd: "/tmp", command: "ready", everyMs: 30, timeoutMs: 50 },
	};
	const first = await watches.register("a", command);
	expect(await watches.register("a", { ...command, label: "Duplicate" })).toEqual(first);
	await watches.register("a", { ...command, target: { ...command.target, command: "waiting" } });
	await watches.start();
	await until(() => calls.length >= 2);
	await watches.list("a");
	now = 129;
	await Bun.sleep(20);
	expect(calls).toEqual(["ready", "waiting"]);
	now = 130;
	await until(() => results.length === 1 && calls.length === 4);
	expect(results[0]).toMatchObject({
		command: "ready",
		status: "passed",
		detail: "ready",
		delivery: "queued",
	});
	now = 150;
	await until(() => results.length === 2);
	expect(results[1]).toMatchObject({
		command: "waiting",
		status: "timed_out",
		detail: "not ready",
	});
});

test("a job is watched until it ends, by whichever session runs it then", async () => {
	let now = 100;
	let polls = 0;
	let running = true;
	const delivered: string[] = [];
	const watches = store({
		path: await path(),
		now: () => now,
		expiryMs: 1,
		poll: async () => {
			polls++;
			return running ? { status: "pending" } : { status: "passed", detail: "{}" };
		},
		deliver: async (session, watch) => {
			delivered.push(`${session}:${watch.id}:${watch.status}`);
			return "settled";
		},
		changed() {},
	});
	const { id } = await watches.register("planning", {
		label: "baseline",
		target: { kind: "job", serviceId: "job", command: "bun test" },
	});
	await expect(watches.cancel("planning", id)).rejects.toThrow("Stop the job instead");
	await watches.rekeySession("planning", "execution");
	now += 7 * 24 * 60 * 60_000;
	await watches.start();
	await until(() => polls === 1);
	expect(await watches.list("planning")).toEqual([]);
	expect(await watches.list("execution")).toMatchObject([{ id, status: "pending" }]);
	running = false;
	watches.pollJobSoon("job");
	await until(() => delivered.length === 1);
	expect(delivered).toEqual(["execution:job:passed"]);
});

test("a result that still waits for delivery moves to the session that runs the plan", async () => {
	const delivered: string[] = [];
	const watches = store({
		path: await path(),
		poll: async () => ({ status: "passed" }),
		deliver: async (session) => {
			if (session === "planning") return "deferred";
			delivered.push(session);
			return "settled";
		},
		changed() {},
	});
	await watches.register("planning", prepared);
	await watches.start();
	await until(async () => (await watches.list("planning"))[0]?.delivery === "queued");
	await until(async () => {
		await watches.rekeySession("planning", "execution");
		return delivered.length === 1;
	});
	expect(await watches.list("planning")).toEqual([]);
});

test("a thread report survives a restart, is retried, and stays out of the watch list", async () => {
	let attempts = 0;
	const delivered: unknown[] = [];
	const options: ConstructorParameters<typeof GitHubWatches>[0] = {
		path: await path(),
		poll: async () => {
			throw new Error("a report has nothing to poll");
		},
		deliver: async (session, watch) => {
			attempts++;
			if (attempts === 1) throw new Error("host is restarting");
			delivered.push([session, watch.thread?.threadId, watch.status, watch.detail]);
			return "settled";
		},
		changed() {},
	};
	const thread = { threadId: "t1", title: "Invoices", sessionId: "s1" };
	const first = store(options);
	await first.report("coordinator", { thread, status: "passed", detail: "opened a PR" });
	expect(await first.list("coordinator")).toEqual([]);
	const restarted = store(options);
	await restarted.start();
	await until(() => delivered.length === 1);
	expect(delivered).toEqual([["coordinator", "t1", "passed", "opened a PR"]]);
	await until(async () => JSON.parse(await Bun.file(options.path).text()).length === 0);
	expect(attempts).toBe(2);
});
