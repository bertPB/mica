import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitHubWatch, ServiceInfo } from "@mica/protocol";
import { GitHubWatches } from "../github/watches.ts";
import { ServiceManager } from "./manager.ts";
import { serviceToolsFor } from "./tools.ts";

const managers: ServiceManager[] = [];
const roots: string[] = [];
const watchStores: GitHubWatches[] = [];

afterEach(async () => {
	await Promise.all(watchStores.splice(0).map((watches) => watches.stop()));
	await Promise.allSettled(managers.splice(0).map((manager) => manager.stopAll()));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function jobFixture({ clock = Date.now, intervalMs = 10_000 } = {}) {
	const root = await mkdtemp(join(tmpdir(), "mica-job-"));
	roots.push(root);
	const delivered: GitHubWatch[] = [];
	const notices: string[] = [];
	const host = { answer: "settled" as "settled" | "deferred" };
	const manager = new ServiceManager({
		stateDir: root,
		clock,
		portSweepMs: 0,
		onJobFinished: (id) => watches.pollJobSoon(id),
		noticeOwner: (_, text) => {
			notices.push(text);
		},
	});
	managers.push(manager);
	const watches = new GitHubWatches({
		path: join(root, "watches.json"),
		intervalMs,
		poll: async (target) => {
			if (target.kind !== "job") throw new Error("expected job");
			return manager.pollJob(target.serviceId);
		},
		changed: () => {},
		deliver: async (sessionId, watch) => {
			if (sessionId !== "owner") throw new Error("wrong recipient");
			if (host.answer === "settled") delivered.push(watch);
			return host.answer;
		},
	});
	watchStores.push(watches);
	await watches.start();
	const run = async (toolName: string, params: unknown, sessionId = "owner") => {
		const tool = serviceToolsFor(manager, { sessionId, cwd: root, watches }).find(
			({ name }) => name === toolName,
		);
		if (!tool) throw new Error(`Missing ${toolName}`);
		return tool.execute(params, new AbortController().signal);
	};
	const start = async (command: string, timeout?: number) => {
		const result = await run("start_job", { name: "test", command, timeout });
		if (typeof result === "string") throw new Error("missing job details");
		const job = result.details as ServiceInfo;
		if (!job.logPath) throw new Error("missing job log path");
		expect(result.output).toContain(job.logPath);
		expect(result.output).toContain("woken with the result");
		return job;
	};
	const delivery = async () => {
		for (let i = 0; i < 100 && !delivered.length; i++) await Bun.sleep(10);
		expect(delivered).toHaveLength(1);
		const [watch] = delivered;
		if (!watch) throw new Error("missing delivery");
		return watch;
	};
	return { root, host, manager, watches, delivered, notices, run, start, delivery };
}

async function until(check: () => boolean | Promise<boolean>) {
	for (let i = 0; i < 400 && !(await check()); i++) await Bun.sleep(5);
	expect(await check()).toBe(true);
}

/** A job that prints what it is told to, and ends when it is told to, under a clock the test sets. */
async function quietJob() {
	const clock = { now: 0 };
	const fixture = await jobFixture({ clock: () => clock.now, intervalMs: 5 });
	const job = await fixture.start(
		"until [ -e end ]; do [ -e say ] && cat say && rm say; sleep 0.01; done",
	);
	await until(() => fixture.manager.get(job.id)?.status === "running");
	return {
		...fixture,
		id: job.id,
		say: async (text: string) => {
			await Bun.write(join(fixture.root, "next"), `${text}\n`);
			await rename(join(fixture.root, "next"), join(fixture.root, "say"));
			await until(() => fixture.manager.get(job.id)?.output.endsWith(`${text}\n`) === true);
		},
		end: () => Bun.write(join(fixture.root, "end"), ""),
		/** Let minutes pass, and give the watch time to notice. */
		pass: async (minutes: number) => {
			clock.now += minutes * 60_000;
			await Bun.sleep(60);
		},
		/** What waits to be sent, which no list shows. */
		waiting: async () =>
			(await Bun.file(join(fixture.root, "watches.json")).json()).filter(
				({ target }: { target: { kind: string } }) => target.kind === "silence",
			).length,
	};
}

test("a silent job wakes its session once, a last time after an hour, and its result still follows", async () => {
	const { id, delivered, watches, say, pass, end } = await quietJob();
	await pass(9);
	await say("step 1");
	await pass(9);
	expect(delivered).toEqual([]);
	await pass(1);
	await until(() => delivered.length > 0);
	expect(delivered).toMatchObject([
		{
			job: true,
			label: "test",
			status: "pending",
			silent: { serviceId: id, since: 9 * 60_000 },
			detail: "step 1",
		},
	]);
	expect(delivered[0]?.id).not.toBe(id);
	expect(await watches.list("owner")).toMatchObject([{ id, status: "pending" }]);

	await pass(30);
	await say("step 2");
	await pass(59);
	expect(delivered).toHaveLength(1);
	await pass(1);
	await until(() => delivered.length === 2);
	expect(delivered[1]).toMatchObject({ silent: { since: 49 * 60_000 }, detail: "step 1\nstep 2" });
	await say("step 3");
	await pass(600);
	expect(delivered).toHaveLength(2);

	await end();
	await until(() => delivered.length === 3);
	expect(delivered[2]).toMatchObject({ id, status: "passed" });
	expect(delivered[2]).not.toHaveProperty("silent");
});

test.each(["ends", "is stopped", "is given up", "prints again"])(
	"nothing is said about silence when the job %s before the session could be told",
	async (what) => {
		const { id, host, manager, watches, delivered, waiting, say, pass, end } = await quietJob();
		host.answer = "deferred";
		await pass(10);
		await until(async () => (await waiting()) === 1);
		if (what === "ends") await end();
		else if (what === "is stopped") await manager.stop(id, { by: "user" });
		else if (what === "is given up") await watches.cancel("owner", id, { endingJob: true });
		else await say("still here");
		await until(async () => (await waiting()) === 0);
		host.answer = "settled";
		await pass(1);
		const expected = what === "ends" ? ["passed"] : what === "is stopped" ? ["stopped"] : [];
		await until(() => delivered.length === expected.length);
		expect(delivered.map(({ status }) => status as string)).toEqual(expected);
		if (what !== "prints again") return;
		await pass(10);
		await until(() => delivered.length > 0);
		expect(delivered).toMatchObject([{ silent: { serviceId: id }, detail: "still here" }]);
	},
);

test("a service may be silent", async () => {
	const clock = { now: 0 };
	const { manager, delivered, root, notices } = await jobFixture({
		clock: () => clock.now,
		intervalMs: 5,
	});
	await manager.start({
		sessionId: "owner",
		boundCwd: root,
		cwd: root,
		name: "web",
		command: "exec sleep 60",
	});
	clock.now += 24 * 60 * 60_000;
	await Bun.sleep(60);
	expect([delivered, notices]).toEqual([[], []]);
});

test.each([0, 1])("delivers a finished job with exit code %s", async (exitCode) => {
	const { manager, start, delivery, notices } = await jobFixture();
	const job = await start(`sleep 0.2; seq 1 50; exit ${exitCode}`);
	expect(manager.get(job.id)).toMatchObject({ kind: "job", logPath: job.logPath });
	expect(manager.get(job.id)?.finishedAt).toBeUndefined();
	const watch = await delivery();
	expect(watch).toMatchObject({ status: exitCode === 0 ? "passed" : "failed", job: true });
	expect(JSON.parse(watch.detail ?? "null")).toMatchObject({
		exitCode,
		elapsedMs: expect.any(Number),
		logPath: job.logPath,
		output: Array.from({ length: 40 }, (_, i) => i + 11).join("\n"),
	});
	expect(notices).toEqual([]);
});

test("an unknown job delivers a restart failure", async () => {
	const { watches, delivery } = await jobFixture();
	await watches.register("owner", {
		label: "test",
		target: { kind: "job", serviceId: "missing", command: "true" },
	});
	expect(await delivery()).toMatchObject({
		status: "failed",
		detail: "The job was cut off by a mica restart; it was not rerun.",
	});
});

test.each(["owner", "peer", "user"])("stops a job from %s", async (actor) => {
	const { manager, run, start, delivery, watches, delivered, notices } = await jobFixture();
	const { id } = await start("echo $$; exec sleep 60");
	while (!manager.get(id)?.output) await Bun.sleep(5);
	const pid = Number(manager.get(id)?.output);
	process.kill(pid, 0);
	await expect(run("restart_service", { serviceId: id })).rejects.toThrow(
		"only services can restart",
	);
	if (actor === "user") await manager.stop(id, { by: "user" });
	else await run("stop_service", { serviceId: id }, actor);
	expect(() => process.kill(pid, 0)).toThrow();
	if (actor === "owner") {
		while ((await watches.list("owner"))[0]?.status === "pending") await Bun.sleep(5);
		const [watch] = await watches.list("owner");
		expect(watch?.status).toBe("stopped");
		expect(watch).not.toHaveProperty("delivery");
		expect(delivered).toEqual([]);
	} else {
		const { status, detail } = await delivery();
		expect(status).toBe("stopped");
		expect(JSON.parse(detail ?? "null")).toMatchObject({
			stoppedBy: actor === "user" ? "the user" : "session peer",
		});
	}
	expect(notices).toEqual([]);
});

test("a job timeout fails the process and delivers timed_out", async () => {
	const { manager, start, delivery } = await jobFixture();
	const { id } = await start("sleep 60", 0.05);
	expect(await delivery()).toMatchObject({ status: "timed_out" });
	expect(manager.get(id)).toMatchObject({ status: "failed", error: "timed out after 0.05s" });
});

describe("service tools", () => {
	test.each([false, true])("resolves bound cwd (absolute: %s)", async (absolute) => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-tools-"));
		roots.push(root);
		await mkdir(join(root, "nested"));
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const tools = serviceToolsFor(manager, { sessionId: "session-a", cwd: root });
		expect(tools.map((tool) => tool.name)).toEqual([
			"start_service",
			"list_services",
			"stop_service",
			"restart_service",
			"service_logs",
		]);
		const startTool = tools[0];
		const listTool = tools[1];
		if (!startTool || !listTool) throw new Error("service tools did not register");

		const started = await startTool.execute(
			{ name: "build", command: "printf ready", cwd: absolute ? join(root, "nested") : "nested" },
			new AbortController().signal,
			{ agentId: "agent-child", cwd: root },
		);
		if (typeof started === "string" || !started.details) throw new Error("missing service details");
		const service = started.details as ServiceInfo;
		expect(service.cwd).toBe(join(root, "nested"));
		expect(service.sessionId).toBe("session-a");
		expect(service.agentId).toBe("agent-child");

		const listed = await listTool.execute({}, new AbortController().signal);
		if (typeof listed === "string") throw new Error("missing list details");
		expect(
			(listed.details as { services: ServiceInfo[] }).services.map((entry) => entry.id),
		).toEqual([service.id]);

		const otherSession = serviceToolsFor(manager, { sessionId: "session-b", cwd: root });
		const otherStopTool = otherSession[2];
		if (!otherStopTool) throw new Error("stop service tool did not register");
		await expect(
			otherStopTool.execute({ serviceId: service.id }, new AbortController().signal),
		).rejects.toMatchObject({ code: "invalid_state" });
	});

	test("lists compact recent records and searches logs from another session", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-tools-"));
		roots.push(root);
		let now = 0;
		const manager = new ServiceManager({ stateDir: root, clock: () => now, portSweepMs: 0 });
		managers.push(manager);
		const service = await manager.start({
			sessionId: "owner",
			boundCwd: root,
			cwd: root,
			name: "test",
			command: "printf 'first\\nsecond\\nthird\\n'",
		});
		for (let i = 0; i < 100 && manager.get(service.id)?.status !== "exited"; i++)
			await Bun.sleep(10);
		expect(manager.get(service.id)?.status).toBe("exited");
		const tools = serviceToolsFor(manager, { sessionId: "peer", cwd: root });
		const list = tools.find(({ name }) => name === "list_services");
		const logs = tools.find(({ name }) => name === "service_logs");
		if (!list || !logs) throw new Error("missing service tools");
		const signal = new AbortController().signal;
		expect(await logs.execute({ serviceId: service.id, tail: 2 }, signal)).toEqual({
			output: "second\nthird",
		});
		expect(await logs.execute({ serviceId: service.id, pattern: "^second$" }, signal)).toEqual({
			output: "2: second",
		});
		if (!service.logPath) throw new Error("missing log path");
		await Bun.write(service.logPath, `${"x".repeat(1_100_000)}\nnewest\n`);
		expect(await logs.execute({ serviceId: service.id, tail: 2 }, signal)).toEqual({
			output: "newest",
		});
		await Bun.write(service.logPath, `${"y".repeat(1_100_000)}\n`);
		const long = await logs.execute({ serviceId: service.id, tail: 1 }, signal);
		expect((long as { output: string }).output).toEndWith("yyy");
		const compact = await list.execute({}, signal);
		expect(compact).toMatchObject({ details: { services: [{ id: service.id, exitCode: 0 }] } });
		expect(JSON.stringify(compact)).not.toContain("third");
		now += 3_600_001;
		expect(await list.execute({}, signal)).toMatchObject({ details: { services: [] } });
		expect(await list.execute({ all: true }, signal)).toMatchObject({
			details: { services: [{ id: service.id }] },
		});
	});

	test("rejects invalid service input before spawning", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-tools-"));
		roots.push(root);
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "session-a", cwd: root })[0];
		if (!start) throw new Error("start service tool did not register");
		for (const params of [
			{ name: "", command: "true" },
			{ name: "ok", command: "   " },
			{ name: "ok", command: "true", ready: { port: 0 } },
		]) {
			await expect(start.execute(params, new AbortController().signal)).rejects.toMatchObject({
				code: "invalid_request",
			});
		}
		await expect(
			start.execute({ name: "ok", command: "true", cwd: "missing" }, new AbortController().signal),
		).rejects.toMatchObject({ code: "session_not_found" });
		expect(manager.list()).toEqual([]);
	});

	test.each(["url", "port", "log"] as const)("waits for %s readiness", async (kind) => {
		const reserved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
		const port = reserved.port;
		await reserved.stop();
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "ready", cwd: process.cwd() })[0];
		if (!start) throw new Error("start service tool did not register");
		const ready = {
			url: { url: `http://127.0.0.1:${port}` },
			port: { port },
			log: { log: "listening \\d+" },
		}[kind];
		const command = `bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: ${port}, fetch: () => new Response("wait", {status: 503}) }); console.log("listening", s.port)'`;
		const result = await start.execute(
			{ name: "test", command, ready: { ...ready, timeoutSeconds: 3 } },
			new AbortController().signal,
		);
		expect(result).toMatchObject({
			isError: false,
			output: expect.stringContaining("test: ready"),
			details: { ports: [port] },
		});
		if (kind === "port" && process.platform === "linux") {
			const [otherStart] = serviceToolsFor(manager, { sessionId: "other", cwd: process.cwd() });
			if (!otherStart) throw new Error("missing start tool");
			const signal = new AbortController().signal;
			expect(await otherStart.execute({ name: "reuse", command, ready }, signal)).toMatchObject({
				output: expect.stringContaining("Reused test"),
			});
			await expect(
				otherStart.execute({ name: "conflict", command: "exec sleep 30", ready }, signal),
			).rejects.toThrow("by test (session ready");
			expect(manager.list()).toHaveLength(1);
			const [holder] = manager.list();
			if (!holder) throw new Error("missing holder");
			const projectId = manager.projectId.bind(manager);
			manager.projectId = async (cwd) => {
				await manager.stop(holder.id);
				return projectId(cwd);
			};
			const fresh = await otherStart.execute({ name: "fresh", command, ready }, signal);
			expect(fresh).toMatchObject({ details: { name: "fresh", sessionId: "other" } });
		}
	});

	test.each(["port", "url"] as const)("rejects unrelated %s listeners", async (kind) => {
		const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "ready", cwd: process.cwd() })[0];
		if (!start) throw new Error("start service tool did not register");
		const ready =
			kind === "port" ? { port: other.port } : { url: `http://127.0.0.1:${other.port}` };
		try {
			await expect(
				start.execute(
					{ name: "test", command: "exec sleep 30", ready: { ...ready, timeoutSeconds: 0.3 } },
					new AbortController().signal,
				),
			).rejects.toThrow(process.platform === "linux" ? `PID ${process.pid}` : "already in use");
			expect(manager.list()).toEqual([]);
		} finally {
			await other.stop();
		}
	});

	test.each([
		["IPv6 ownership cannot satisfy an IPv4 URL", "::1", "ipv4", "not ready"],
		["localhost probes only its owned address", "::1", "localhost", "not ready"],
		["a trailing-dot localhost is still checked", "::1", "localhost.", "not ready"],
		["IPv4 wildcard owns the requested address", "0.0.0.0", "ipv4", "ready ("],
		[
			"unavailable ownership allows localhost URL",
			undefined,
			"localhost",
			"ready (ownership not verified)",
		],
		["unavailable ownership allows TCP probe", undefined, "port", "ready (ownership not verified)"],
	] as const)("%s", async (_label, ownedHost, kind, status) => {
		const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
		const port = reserve.port ?? 0;
		await reserve.stop();
		let other: typeof reserve | undefined;
		const manager = new ServiceManager({
			portSweepMs: 0,
			onUpdate: ({ status }) => {
				if (status === "running")
					other ??= Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
			},
			discoverTargets: () => (ownedHost === undefined ? undefined : [{ host: ownedHost, port }]),
		});
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "ready", cwd: process.cwd() })[0];
		if (!start) throw new Error("start service tool did not register");
		const ready =
			kind === "port"
				? { port }
				: { url: `http://${kind === "ipv4" ? "127.0.0.1" : kind}:${port}` };
		try {
			const result = await start.execute(
				{ name: "test", command: "exec sleep 30", ready: { ...ready, timeoutSeconds: 0.4 } },
				new AbortController().signal,
			);
			expect(result).toMatchObject({ output: expect.stringContaining(`test: ${status}`) });
		} finally {
			await other?.stop();
		}
	});

	test.each([
		["printf ended; exit 7", "exited before ready with code 7", true],
		["exec sleep 30", "not ready after 0.3 s", false],
	] as const)("reports readiness failure for %s", async (command, status, isError) => {
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "ready", cwd: process.cwd() })[0];
		if (!start) throw new Error("start service tool did not register");
		const result = await start.execute(
			{ name: "test", command, ready: { log: "never", timeoutSeconds: 0.3 } },
			new AbortController().signal,
		);
		expect(result).toMatchObject({ isError, output: expect.stringContaining(status) });
	});

	test("a service's buffered python output reaches the log readiness check", async () => {
		const inherited = process.env.PYTHONUNBUFFERED;
		delete process.env.PYTHONUNBUFFERED;
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "ready", cwd: process.cwd() })[0];
		if (!start) throw new Error("start service tool did not register");
		try {
			const result = await start.execute(
				{
					name: "test",
					command: `exec python3 -c "import time; print('listening'); time.sleep(30)"`,
					ready: { log: "listening", timeoutSeconds: 5 },
				},
				new AbortController().signal,
			);
			expect(result).toMatchObject({ output: expect.stringContaining(": ready") });
		} finally {
			if (inherited !== undefined) process.env.PYTHONUNBUFFERED = inherited;
		}
	});

	test("aborting readiness leaves the managed service running", async () => {
		const manager = new ServiceManager({ portSweepMs: 0 });
		managers.push(manager);
		const start = serviceToolsFor(manager, { sessionId: "ready", cwd: process.cwd() })[0];
		if (!start) throw new Error("start service tool did not register");
		const run = start.execute(
			{ name: "test", command: "exec sleep 30", ready: { log: "never" } },
			AbortSignal.timeout(200),
		);
		await expect(run).rejects.toMatchObject({ name: "AbortError" });
		expect(manager.list()).toMatchObject([{ status: "running" }]);
	});
});
