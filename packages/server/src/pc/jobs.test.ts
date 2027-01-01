import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	GitHubWatch,
	PcGrantRef,
	PcOperation,
	PcRunResult,
	ServerFrame,
	ServiceInfo,
} from "@mica/protocol";
import { type DispatchContext, setSessionArchived } from "../dispatch.ts";
import { GitHubWatches } from "../github/watches.ts";
import { MAX_JOBS_PER_PC, ServiceManager } from "../services/manager.ts";
import { serviceToolsFor } from "../services/tools.ts";
import { PcAccessService } from "./access.ts";
import { powershellSleeps } from "./tools.ts";

const target = { kind: "pc", deviceId: "desk", deviceName: "DESK", cwd: "C:\\app" } as const;
const host = {
	deviceId: target.deviceId,
	name: target.deviceName,
	account: "DESK\\user",
	allowed: true,
	home: "C:\\Users\\user",
	roots: [],
};

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function until(check: () => boolean) {
	for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
	expect(check()).toBe(true);
}

/** The desktop app as installed today: what it runs goes on when the connection drops. */
class Desktop {
	readonly runs = new Map<string, Extract<PcOperation, { op: "shell" }>>();
	readonly started: string[] = [];
	grants: PcGrantRef[] = [];
	answers = true;
	socket: { send(data: string): unknown } = { send() {} };
	#seq = new Map<string, number>();

	connect(access: PcAccessService) {
		const reply = (requestId: string, result: PcRunResult) => {
			if (this.socket === socket) access.resolveRun(socket, requestId, result);
		};
		const receive = (frame: ServerFrame) => {
			if (frame.kind === "pc-grant-request") {
				const { sessionId, grantId } = frame;
				this.grants.push({ sessionId, grantId });
				access.resolveGrant(socket, { sessionId, grantId }, true);
			}
			if (frame.kind === "pc-run-request" && frame.operation.op === "shell") {
				this.runs.set(frame.requestId, frame.operation);
				this.started.push(frame.requestId);
			}
			if (frame.kind === "pc-run-cancel" && this.answers && this.runs.delete(frame.requestId))
				reply(frame.requestId, { status: "cancelled" });
			if (frame.kind === "pc-grant-revoke") {
				this.grants = this.grants.filter(({ grantId }) => grantId !== frame.grantId);
				this.runs.clear();
			}
		};
		const socket = { send: (data: string) => queueMicrotask(() => receive(JSON.parse(data))) };
		this.socket = socket;
		this.output = (id, chunk) => {
			const seq = this.#seq.get(id) ?? 0;
			this.#seq.set(id, seq + 1);
			access.output(socket, id, seq, chunk);
		};
		this.finish = (id, result) => {
			this.runs.delete(id);
			reply(id, result);
		};
		access.register(socket, host, this.grants, () => target);
		return () => {
			this.socket = { send() {} };
			access.disconnect(socket);
		};
	}

	/** Quitting the app ends what it runs and forgets its approvals. */
	quit() {
		this.runs.clear();
		this.grants = [];
	}

	output: (id: string, chunk: string) => void = () => {};
	finish: (id: string, result: PcRunResult) => void = () => {};
}

const exited = (exitCode: number | null): PcRunResult => ({
	status: "ok",
	op: "shell",
	exitCode,
	output: "",
	truncated: false,
	durationMs: 1,
});

/** One run of the server on the state under `root`. */
async function server(root: string, desktop: Desktop, clock = Date.now) {
	const delivered: GitHubWatch[] = [];
	const session = { reachable: true };
	const updates: ServiceInfo[] = [];
	const access = new PcAccessService(() => {});
	const services = new ServiceManager({
		stateDir: root,
		clock,
		portSweepMs: 0,
		stopGraceMs: 20,
		outputFlushMs: 1,
		onJobFinished: (id) => watches.pollJobSoon(id),
		onPcJobLost: (...lost) => access.abandon(...lost),
		onUpdate: (service) => updates.push(service),
	});
	const watches = new GitHubWatches({
		path: join(root, "watches.json"),
		intervalMs: 20,
		poll: async (entry) => {
			if (entry.kind !== "job") throw new Error("expected a job");
			return services.pollJob(entry.serviceId);
		},
		changed: () => {},
		deliver: async (_, watch) => {
			if (!session.reachable) return "deferred";
			delivered.push(watch);
			return "settled";
		},
	});
	const stop = async () => {
		await watches.stop();
		await services.stopAll();
	};
	cleanup.push(stop);
	await services.restore();
	await watches.start();
	const subject = { id: "s1", title: "Session" };
	const tools = (sessionId: string) =>
		serviceToolsFor(services, {
			sessionId,
			cwd: root,
			watches,
			pc: {
				target,
				prepare: async (signal) => {
					await access.ensureGrant(subject, target, signal);
					return target.cwd;
				},
				access: () => "granted" as const,
				dropCopy: () => {},
				run: (operation, signal, job) =>
					access.run(subject, target, operation, signal, undefined, job),
			},
		});
	const call = async (name: string, params: unknown, sessionId = "s1") => {
		const tool = tools(sessionId).find((entry) => entry.name === name);
		return tool?.execute(params, new AbortController().signal);
	};
	const start = async (params = {}) => {
		const result = await call("start_job", { name: "build", command: "cargo build", ...params });
		if (!result || typeof result === "string") throw new Error("no job");
		const job = result.details as ServiceInfo;
		await until(() => desktop.started.includes(job.id));
		return job;
	};
	const wake = async () => {
		await until(() => delivered.length > 0);
		await Bun.sleep(30);
		expect(delivered).toHaveLength(1);
		const [watch] = delivered as [GitHubWatch];
		const detail = watch.detail?.startsWith("{") ? JSON.parse(watch.detail) : watch.detail;
		return { status: watch.status, detail };
	};
	return { access, services, session, watches, delivered, updates, tools, call, start, wake, stop };
}

async function setup(clock?: () => number) {
	const root = await mkdtemp(join(tmpdir(), "mica-pc-jobs-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const desktop = new Desktop();
	const opened = await server(root, desktop, clock);
	const disconnect = desktop.connect(opened.access);
	return { ...opened, root, desktop, disconnect };
}

test("a job runs on the PC, shows its output while it runs, and wakes the session with the end of it", async () => {
	const { desktop, services, watches, updates, call, start, wake, delivered } = await setup();
	const job = await start({ cwd: "src", timeout: 120 });
	expect(desktop.runs.get(job.id)).toEqual({
		op: "shell",
		command: "cargo build",
		cwd: "C:\\app\\src",
		timeoutMs: 120_000,
	});
	expect(job).toMatchObject({
		kind: "job",
		status: "running",
		pc: { deviceId: "desk", deviceName: "DESK" },
	});
	expect(job.projectId).toBeUndefined();
	desktop.output(job.id, "Compiling a\r\nCompi");
	desktop.output(job.id, "ling b\r\n");
	await until(() => updates.at(-1)?.output === "Compiling a\nCompiling b\n");
	expect(await call("service_logs", { serviceId: job.id })).toEqual({
		output: "Compiling a\nCompiling b",
	});
	await Bun.sleep(60);
	expect(delivered).toEqual([]);
	expect(await watches.list("s1")).toMatchObject([{ id: job.id, job: true, status: "pending" }]);

	desktop.output(job.id, "Finished\r\n");
	desktop.finish(job.id, exited(0));
	expect(await wake()).toMatchObject({
		status: "passed",
		detail: { exitCode: 0, output: "Compiling a\nCompiling b\nFinished" },
	});
	expect(services.get(job.id)).toMatchObject({ status: "exited", exitCode: 0 });
});

test.each([
	[exited(101), "failed", { exitCode: 101 }],
	[exited(null), "failed", { exitCode: null }],
	[{ status: "timeout" }, "timed_out", { error: "timed out after 3600s" }],
	[{ status: "busy" }, "failed", { error: expect.stringContaining("too many commands") }],
	[{ status: "no-grant" }, "failed", { error: expect.stringContaining("no access") }],
	[{ status: "failed" }, "failed", { error: "The PC could not run this." }],
] as [PcRunResult, string, object][])(
	"a job that ends as %j is not passed",
	async (result, status, detail) => {
		const { desktop, start, wake } = await setup();
		const { id } = await start();
		desktop.finish(id, result);
		expect(await wake()).toMatchObject({ status, detail });
	},
);

test("the end of the output that the result overtook still reaches the log and the wake-up", async () => {
	const { desktop, services, start, wake } = await setup();
	const [short, long] = [await start(), await start()];
	desktop.output(short.id, "running 2 tests\r\n");
	desktop.finish(short.id, {
		...exited(101),
		output: "running 2 tests\r\ntest b failed\r\n",
	} as PcRunResult);
	expect(await wake()).toMatchObject({
		detail: { exitCode: 101, output: "running 2 tests\ntest b failed" },
	});
	const lines = Array.from({ length: 900 }, (_, i) => `line ${i}\n`);
	desktop.output(long.id, lines.slice(0, 800).join(""));
	desktop.finish(long.id, {
		...exited(0),
		output: lines.slice(300).join(""),
		truncated: true,
	} as PcRunResult);
	await until(() => services.get(long.id)?.finishedAt !== undefined);
	expect(services.get(long.id)?.output).toBe(lines.join(""));
});

test("the user stops a job on the PC, and only its own session can", async () => {
	const { desktop, services, call, start, wake } = await setup();
	const { id } = await start();
	expect(call("stop_service", { serviceId: id }, "s2")).rejects.toThrow("no visible service");
	expect(call("service_logs", { serviceId: id }, "s2")).rejects.toThrow("no visible service");
	expect(await services.stop(id, { by: "user" })).toMatchObject({ status: "stopped" });
	expect(desktop.runs.size).toBe(0);
	expect(await wake()).toMatchObject({ status: "stopped", detail: { stoppedBy: "the user" } });
});

test("a session that stops its own job is not woken for it", async () => {
	const { desktop, delivered, watches, call, start } = await setup();
	const { id } = await start();
	await call("stop_service", { serviceId: id });
	expect(desktop.runs.size).toBe(0);
	await Bun.sleep(60);
	expect(await watches.list("s1")).toMatchObject([{ status: "stopped" }]);
	expect(delivered).toEqual([]);
});

test("a job whose PC disconnects has an unknown outcome, and is stopped there once the PC is back", async () => {
	const { access, desktop, services, disconnect, start, wake } = await setup();
	const { id } = await start();
	desktop.output(id, "halfway\n");
	disconnect();
	expect(await wake()).toMatchObject({
		status: "failed",
		detail: {
			exitCode: null,
			error: expect.stringContaining("DESK disconnected while this ran. The outcome is unknown"),
			output: "halfway",
		},
	});
	expect(services.get(id)?.status).toBe("interrupted");
	expect(desktop.runs.has(id)).toBe(true);
	desktop.connect(access);
	await until(() => desktop.runs.size === 0);
	expect(desktop.started).toEqual([id]);
	expect(services.get(id)?.status).toBe("interrupted");
});

test("closing the app ends its jobs, and the next one asks for access again", async () => {
	const { access, desktop, disconnect, start, wake } = await setup();
	await start();
	desktop.quit();
	disconnect();
	expect((await wake()).status).toBe("failed");
	await expect(start()).rejects.toThrow("DESK is not connected");
	desktop.connect(access);
	expect(access.access("s1")).toBe("none");
	await start();
	expect(desktop.started).toHaveLength(2);
});

test("a PC that does not confirm a stop leaves the outcome unknown", async () => {
	const { desktop, services, disconnect, start } = await setup();
	const { id } = await start();
	desktop.answers = false;
	const stopping = services.stop(id, { by: "user" });
	await Bun.sleep(20);
	expect(services.get(id)?.status).toBe("running");
	disconnect();
	expect((await stopping).status).toBe("interrupted");
});

test("a server restart reports the job as cut off and stops it on the PC, also after a second restart", async () => {
	const { root, desktop, start, delivered, disconnect, stop } = await setup();
	const { id } = await start();
	await Bun.sleep(30);
	// The PC sleeps through both restarts, so nothing reaches it.
	desktop.answers = false;
	disconnect();
	await stop();
	delivered.length = 0;
	const second = await server(root, desktop);
	expect(second.services.get(id)).toMatchObject({
		status: "interrupted",
		pc: { deviceId: "desk" },
	});
	await second.stop();
	const third = await server(root, desktop);
	desktop.answers = true;
	expect(desktop.runs.has(id)).toBe(true);
	desktop.connect(third.access);
	await until(() => desktop.runs.size === 0);
	expect(desktop.started).toEqual([id]);
});

test("a job still running when the server stops is cancelled on the PC and never passed", async () => {
	const { root, desktop, start, stop, delivered } = await setup();
	const { id } = await start();
	await Bun.sleep(30);
	await stop();
	expect(desktop.runs.size).toBe(0);
	expect(delivered).toEqual([]);
	const { wake, services } = await server(root, desktop);
	expect(await wake()).toEqual({
		status: "failed",
		detail: expect.stringContaining("mica restart while it ran on DESK. The outcome is unknown"),
	});
	expect(services.get(id)?.status).toBe("interrupted");
});

test("a silent job on the PC wakes its session and goes on", async () => {
	let now = Date.now();
	const { desktop, services, delivered, start } = await setup(() => now);
	const { id } = await start();
	now += 9 * 60_000;
	desktop.output(id, "slow2 passed\r\n");
	await until(() => services.get(id)?.output !== "");
	now += 9 * 60_000;
	await Bun.sleep(60);
	expect(delivered).toEqual([]);
	now += 60_000;
	await until(() => delivered.length === 1);
	await Bun.sleep(60);
	expect(delivered).toMatchObject([
		{ label: "build", silent: { serviceId: id, since: now - 600_000 }, detail: "slow2 passed" },
	]);
	expect(desktop.runs.has(id)).toBe(true);
	desktop.finish(id, exited(0));
	await until(() => delivered.length === 2);
	expect(delivered[1]).toMatchObject({ id, status: "passed" });
});

test("after a server restart a job that was silent is only reported as cut off", async () => {
	let now = Date.now();
	const { root, desktop, session, watches, start, stop, delivered } = await setup(() => now);
	await start();
	session.reachable = false;
	now += 10 * 60_000;
	const stored = () => Bun.file(join(root, "watches.json")).text();
	for (let i = 0; i < 100 && !(await stored()).includes('"silence"'); i++) await Bun.sleep(5);
	await watches.stop();
	expect(await stored()).toContain('"silence"');
	await stop();
	expect(delivered).toEqual([]);
	const { wake } = await server(root, desktop, () => now);
	expect(await wake()).toMatchObject({
		status: "failed",
		detail: expect.stringContaining("mica restart while it ran on DESK"),
	});
	expect(await stored()).not.toContain('"silence"');
});

test("access that ends takes the job along, and a wake-up does not bring it back", async () => {
	const { access, desktop, start, wake } = await setup();
	await start();
	access.revoke("s1", target);
	await until(() => desktop.runs.size === 0);
	expect(await wake()).toMatchObject({
		status: "failed",
		detail: { error: "PC access was revoked." },
	});
	await expect(start()).rejects.toThrow("Access to DESK was ended");
});

test("revoking the device ends its jobs before the connection goes", async () => {
	const { access, desktop, services, start } = await setup();
	const { id } = await start();
	access.revokeHost(desktop.socket);
	await until(() => desktop.runs.size === 0);
	await until(() => services.get(id)?.status === "failed");
	expect(access.access("s1")).toBe("ended");
});

test("archiving ends a job without a turn in the archived conversation", async () => {
	const { access, desktop, services, watches, delivered, start } = await setup();
	const { id } = await start();
	await setSessionArchived("s1", true, {
		pc: access,
		services,
		github: { watches },
		store: { find: async () => ({ cwd: "/x", target }) },
		preferences: { setSessionArchived: async () => true },
		hub: { broadcastGlobalEvent() {} },
		supervisor: { liveSessions: () => [], cleanupArchivedWorkspace: async () => {} },
	} as unknown as DispatchContext);
	await until(() => services.get(id)?.finishedAt !== undefined);
	expect(desktop.runs.size).toBe(0);
	await Bun.sleep(60);
	expect(delivered).toEqual([]);
});

test("a job does not follow a plan into the session that carries it out", async () => {
	const { desktop, services, start } = await setup();
	const { id } = await start();
	services.rekeySession("s1", "s2");
	await until(() => services.get(id)?.status === "stopped");
	expect(services.get(id)?.sessionId).toBe("s2");
	expect(desktop.runs.size).toBe(0);
});

test("jobs leave room on the PC for commands, and have its longest run time", async () => {
	const { desktop, call, start } = await setup();
	const jobs: string[] = [];
	for (let i = 0; i < MAX_JOBS_PER_PC; i++) jobs.push((await start()).id);
	await expect(start()).rejects.toThrow(`DESK already runs ${MAX_JOBS_PER_PC} jobs`);
	desktop.finish(jobs[0] ?? "", exited(0));
	await Bun.sleep(20);
	await start();
	const long = { name: "x", command: "x", timeout: 4 * 3600 + 1 };
	await expect(call("start_job", long)).rejects.toThrow("at most 14400 seconds");
	const share = { name: "x", command: "x", cwd: "\\\\server\\share" };
	await expect(call("start_job", share)).rejects.toThrow("a folder on the PC");
});

test("waiting by sleeping is refused, a short pause is not", () => {
	for (const command of [
		"Start-Sleep 30",
		"gh run view 1; Start-Sleep -Seconds 60",
		"while ($true) { gh run view 1; Start-Sleep -s 15 }",
		"1..20 | ForEach-Object { sleep 20 }",
		"1..20 | % { sleep 20 }",
		"Start-Sleep -Milliseconds 45000",
		"do {\n\tStart-Sleep -Seconds:10\n} until (Test-Path x)",
	])
		expect([command, powershellSleeps(command)]).toEqual([command, true]);
	for (const command of [
		"npm start; Start-Sleep 5",
		"foreach ($f in 1..2) { $f }; Start-Sleep 10; npm test",
		"while (-not (Test-Path x)) { Start-Sleep -Milliseconds 500 }",
		"Write-Output 'Start-Sleep 60'",
		"# Start-Sleep 60\nnpm test",
		"Set-Content a.ps1 @'\nStart-Sleep 60\n'@",
	])
		expect([command, powershellSleeps(command)]).toEqual([command, false]);
});
