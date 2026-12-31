import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServiceInfo } from "@mica/protocol";
import { TerminalManager } from "../terminal/manager.ts";
import { ServiceManager } from "./manager.ts";

const managers: ServiceManager[] = [];
const terminals: TerminalManager[] = [];
const roots: string[] = [];

afterEach(async () => {
	await Promise.allSettled(managers.splice(0).map((manager) => manager.stopAll()));
	await Promise.allSettled(terminals.splice(0).map((terminal) => terminal.stopAll()));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function harness(options: ConstructorParameters<typeof ServiceManager>[0] = {}) {
	const root = await mkdtemp(join(tmpdir(), "mica-service-"));
	roots.push(root);
	const updates: ServiceInfo[] = [];
	const manager = new ServiceManager({
		stateDir: root,
		...options,
		onUpdate: (service) => {
			updates.push(service);
			options.onUpdate?.(service);
		},
	});
	managers.push(manager);
	return { root, manager, updates };
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function bunCommand(code: string): string {
	return `${shellQuote(process.execPath)} -e ${shellQuote(code)}`;
}

async function until(check: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error("timed out waiting for service");
		await Bun.sleep(10);
	}
}

function finalUpdate(updates: ServiceInfo[], id: string): ServiceInfo | undefined {
	return updates.findLast((service) => service.id === id && service.finishedAt !== undefined);
}

async function disposableListener(): Promise<{ server: Server; port: number }> {
	const server = createServer(() => undefined);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("listener did not get a port");
	return { server, port: address.port };
}

describe("ServiceManager", () => {
	test("persists live records across shutdown and restores only services that owned a port", async () => {
		let now = 100;
		const { root, manager } = await harness({ clock: () => now });
		const start = (name: string, command: string, jobTimeoutMs?: number) =>
			manager.start({
				sessionId: "owner",
				boundCwd: root,
				cwd: root,
				name,
				command,
				jobTimeoutMs,
			});
		const idle = bunCommand("setInterval(() => {}, 1000)");
		const web = await start(
			"web",
			bunCommand(
				'Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>new Response("ok")}); console.log("opened");',
			),
		);
		const watcher = await start("watcher", idle);
		const job = await start("migration", idle, 20_000);
		await until(() => Boolean(manager.get(web.id, true)?.ports.length));
		const file = Bun.file(join(root, "mica", "services", "running.json"));
		await until(() => existsSync(file.name ?? ""));
		await manager.stopAll();
		expect(await file.json()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: web.id, hadPort: true }),
				expect.objectContaining({ id: watcher.id }),
				expect.objectContaining({ id: job.id, jobTimeoutMs: 20_000 }),
			]),
		);
		now++;
		const notices: [string, string][] = [];
		const restored = new ServiceManager({
			stateDir: root,
			clock: () => now,
			noticeOwner: (id, text) => {
				notices.push([id, text]);
			},
		});
		managers.push(restored);
		await restored.restore();
		expect(restored.get(web.id)).toMatchObject({ status: "running", logPath: web.logPath });
		if (!web.logPath) throw new Error("missing log path");
		expect(await Bun.file(web.logPath).text()).toContain("\n=== Restart ===\n");
		expect(restored.get(watcher.id)).toMatchObject({ status: "interrupted", finishedAt: now });
		expect(restored.get(job.id)).toMatchObject({ status: "interrupted" });
		expect(await restored.pollJob(job.id)).toEqual({
			status: "failed",
			detail: "The job was cut off by a mica restart; it was not rerun.",
		});
		expect(notices).toEqual([
			["owner", "Services after mica restart:\nRestarted: web\nNot restarted: watcher"],
		]);
		expect(await file.json()).toEqual([expect.objectContaining({ id: web.id })]);
		expect((await restored.restart(watcher.id)).id).toBe(watcher.id);
	});

	test("reports a failed start record as not restarted", async () => {
		const notices: string[] = [];
		const { root, manager } = await harness({
			noticeOwner: (_, text) => {
				notices.push(text);
			},
		});
		const saved = { id: "web", sessionId: "owner", kind: "service", name: "Web", cwd: root };
		await Bun.write(
			join(root, "mica", "services", "running.json"),
			JSON.stringify([{ ...saved, hadPort: true }]),
		);
		manager.start = async () =>
			({ ...saved, status: "failed", error: "spawn failed" }) as ServiceInfo;
		await manager.restore();
		expect(notices).toEqual(["Services after mica restart:\nNot restarted: Web (spawn failed)"]);
	});

	test("persists crash output, notifies the owner and prunes the finished record and log", async () => {
		let now = 0;
		const notices: [string, string][] = [];
		const { root, manager } = await harness({
			clock: () => now,
			maxOutputBytes: 4,
			noticeOwner: (id, text) => {
				notices.push([id, text]);
			},
		});
		const service = await manager.start({
			sessionId: "owner",
			boundCwd: root,
			cwd: root,
			name: "crash",
			command: "printf 'first\\nlast'; exit 7",
		});
		await until(() => notices.length > 0);
		expect(notices).toEqual([["owner", expect.stringContaining("exited with code 7.\nlast")]]);
		if (!service.logPath) throw new Error("missing log path");
		const log = Bun.file(service.logPath);
		expect(await log.text()).toBe("first\nlast");
		await Bun.write(join(service.logPath, "..", "orphan.log"), "old");
		now = Date.now() + 86_400_001;
		await manager.sweep();
		expect(await Bun.file(join(service.logPath, "..", "orphan.log")).exists()).toBe(false);
		expect(manager.get(service.id)).toBeUndefined();
		expect(await log.exists()).toBe(false);
	});

	test("reports a job as finished only once its whole log can be read", async () => {
		const seen: string[] = [];
		const { root, manager } = await harness({
			onUpdate: ({ finishedAt, logPath }) => {
				if (finishedAt !== undefined && logPath) seen.push(readFileSync(logPath, "utf8"));
			},
		});
		const job = await manager.start({
			sessionId: "owner",
			boundCwd: root,
			cwd: root,
			name: "job",
			command: "seq 2000000",
			jobTimeoutMs: 20_000,
		});
		await until(() => seen.length > 0, 20_000);
		expect(seen[0]?.length).toBe(14_888_896);
		expect(seen[0]).toEndWith("\n1999999\n2000000\n");
		expect((await manager.pollJob(job.id)).detail).toContain("2000000");
	}, 30_000);

	test("a job whose log cannot be written still finishes with its output", async () => {
		const { root, manager } = await harness();
		await mkdir(join(root, "mica", "services", "logs", "job.log"), { recursive: true });
		await manager.start({
			id: "job",
			sessionId: "owner",
			boundCwd: root,
			cwd: root,
			name: "job",
			command: "echo done",
			jobTimeoutMs: 20_000,
		});
		await until(() => manager.get("job")?.finishedAt !== undefined);
		expect(manager.get("job")).toMatchObject({ status: "exited", output: "done\n" });
		expect(await manager.pollJob("job")).toMatchObject({
			status: "passed",
			detail: expect.stringContaining("done"),
		});
	});

	test("shares services across worktrees and records a peer stop", async () => {
		const notices: [string, string][] = [];
		const { root, manager } = await harness({
			noticeOwner: (id, text) => {
				notices.push([id, text]);
			},
		});
		const worktree = `${root}-worktree`;
		roots.push(worktree);
		for (const args of [
			["init"],
			[
				"-c",
				"user.name=Test",
				"-c",
				"user.email=test@example.com",
				"commit",
				"--allow-empty",
				"-m",
				"initial",
			],
			["worktree", "add", "--detach", worktree],
		]) {
			const git = Bun.spawnSync(["git", ...args], { cwd: root });
			if (git.exitCode !== 0) throw new Error(git.stderr.toString());
		}
		const service = await manager.start({
			sessionId: "owner",
			boundCwd: root,
			cwd: root,
			name: "shared",
			command: "exec sleep 30",
		});
		await until(() => manager.get(service.id)?.status === "running");
		expect(await manager.listVisible("peer", worktree)).toMatchObject([{ id: service.id }]);
		expect(await manager.listVisible("unrelated", tmpdir())).toEqual([]);
		expect(await manager.listVisible("owner", tmpdir())).toMatchObject([{ id: service.id }]);
		expect(await manager.stop(service.id, { by: "session", sessionId: "peer" })).toMatchObject({
			stoppedBy: { by: "session", sessionId: "peer" },
		});
		expect(notices).toEqual([["owner", expect.stringContaining("stopped by session peer")]]);
	});
	test("runs through the shared PTY, including input and resize", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-"));
		roots.push(root);
		const terminal = new TerminalManager({
			hub: { sendTo: () => undefined, subscriberCount: () => 0 },
			sweepIntervalMs: 0,
		});
		terminals.push(terminal);
		const updates: ServiceInfo[] = [];
		const manager = new ServiceManager({
			terminal,
			portSweepMs: 0,
			onUpdate: (service) => updates.push(service),
		});
		managers.push(manager);
		const service = await manager.start({
			sessionId: "session-a",
			boundCwd: root,
			name: "interactive",
			command: bunCommand(
				"process.stdin.on('data', d => { process.stdout.write(d); if (d[0] === 3) process.exit(130); })",
			),
			cwd: root,
		});
		expect(service.terminalId).toBe(service.id);
		await until(() => manager.get(service.id)?.status === "running");
		terminal.resize({ terminalId: service.id, cols: 100, rows: 30 });
		terminal.write({ terminalId: service.id, data: "hello\n" });
		await until(() => manager.get(service.id)?.output.includes("hello") === true);
		terminal.write({ terminalId: service.id, data: "\u0003" });
		await until(() => manager.get(service.id)?.finishedAt !== undefined);
		expect(manager.get(service.id)).toMatchObject({ status: "failed", exitCode: 130 });
		expect(updates.some((entry) => entry.terminalId === service.id)).toBe(true);
	});

	test("strips control output for service cards but keeps raw PTY output attachable", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-"));
		roots.push(root);
		const terminal = new TerminalManager({
			hub: { sendTo: () => undefined, subscriberCount: () => 0 },
			sweepIntervalMs: 0,
		});
		terminals.push(terminal);
		let now = 0;
		const manager = new ServiceManager({
			terminal,
			stateDir: root,
			clock: () => now,
			portSweepMs: 0,
		});
		managers.push(manager);
		const service = await manager.start({
			sessionId: "session-a",
			boundCwd: root,
			name: "output",
			command: bunCommand(
				"process.stdout.write('\\u001b[31mred\\u001b[0m\\u0007'); process.exit(0)",
			),
			cwd: root,
		});
		await until(() => manager.get(service.id)?.finishedAt !== undefined);
		expect(manager.get(service.id)?.output).toBe("red");
		const attached = terminal.attach({
			socket: { send: () => undefined },
			terminalId: service.terminalId ?? service.id,
			cols: 80,
			rows: 24,
		});
		expect(attached.backlog).toContain("\u001b[31m");
		expect(attached.backlog).toContain("\u0007");
		now += 86_400_001;
		await manager.sweep();
		expect(terminal.list(service.sessionId)).toEqual([]);
		expect(() =>
			terminal.attach({
				socket: { send: () => undefined },
				terminalId: service.id,
				cols: 80,
				rows: 24,
			}),
		).toThrow();
	});

	test("stops a service PTY once and clears its ports even when the terminal is shut down again", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-"));
		roots.push(root);
		const terminal = new TerminalManager({
			hub: { sendTo: () => undefined, subscriberCount: () => 0 },
			sweepIntervalMs: 0,
		});
		terminals.push(terminal);
		const updates: ServiceInfo[] = [];
		const manager = new ServiceManager({
			terminal,
			portSweepMs: 0,
			discoverTargets: () => [{ host: "127.0.0.1", port: 43123 }],
			onUpdate: (service) => updates.push(service),
		});
		managers.push(manager);
		const service = await manager.start({
			sessionId: "session-a",
			boundCwd: root,
			name: "running",
			command: bunCommand("setInterval(()=>{},10000)"),
			cwd: root,
		});
		await until(() => manager.get(service.id)?.status === "running");
		expect(manager.get(service.id)?.ports).toEqual([43123]);
		await manager.stopAll();
		await terminal.stopAll();
		expect(manager.get(service.id)).toMatchObject({ status: "stopped", ports: [] });
		expect(
			updates.filter((entry) => entry.id === service.id && entry.finishedAt !== undefined),
		).toHaveLength(1);
	});

	test("session deletion stops each service once before terminal cleanup", async () => {
		const root = await mkdtemp(join(tmpdir(), "mica-service-"));
		roots.push(root);
		const terminal = new TerminalManager({
			hub: { sendTo: () => undefined, subscriberCount: () => 0 },
			sweepIntervalMs: 0,
		});
		terminals.push(terminal);
		const updates: ServiceInfo[] = [];
		const manager = new ServiceManager({
			terminal,
			portSweepMs: 0,
			discoverTargets: () => [{ host: "127.0.0.1", port: 43124 }],
			onUpdate: (service) => updates.push(service),
		});
		managers.push(manager);
		const service = await manager.start({
			sessionId: "session-a",
			boundCwd: root,
			name: "running",
			command: bunCommand("setInterval(()=>{},10000)"),
			cwd: root,
		});
		await until(() => manager.get(service.id)?.status === "running");
		await manager.stopSession("session-a");
		await terminal.killSession("session-a");
		expect(manager.get(service.id)).toMatchObject({ status: "stopped", ports: [] });
		expect(
			updates.filter((entry) => entry.id === service.id && entry.finishedAt !== undefined),
		).toHaveLength(1);
	});

	test("launches a service, keeps bounded rolling output, and records exit", async () => {
		const h = await harness({ maxOutputBytes: 32, portSweepMs: 0 });
		const service = await h.manager.start({
			sessionId: "session-a",
			boundCwd: h.root,
			name: "output",
			command: bunCommand("process.stdout.write('prefix-' + 'x'.repeat(100)); process.exit(3)"),
			cwd: h.root,
		});
		expect(service.status).toBe("starting");
		await until(() => finalUpdate(h.updates, service.id) !== undefined);

		const finished = h.manager.get(service.id);
		expect(finished).toMatchObject({ status: "failed", exitCode: 3, truncated: true });
		expect(finished?.output).toBe("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
		expect(finished?.finishedAt).toEqual(expect.any(Number));
	});

	test("stops the process group even when a descendant ignores SIGTERM", async () => {
		const h = await harness({ portSweepMs: 0, stopGraceMs: 100 });
		const service = await h.manager.start({
			sessionId: "session-a",
			boundCwd: h.root,
			name: "tree",
			command: bunCommand(
				"const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{}); process.stdout.write('ready'); setInterval(()=>{},10000)\"],{stdio:['ignore','pipe','ignore']}); child.stdout.once('data',()=>process.stdout.write(String(child.pid))); setInterval(()=>{},10000)",
			),
			cwd: h.root,
		});
		await until(() => h.manager.get(service.id)?.status === "running");
		await until(() => (h.manager.get(service.id)?.output.length ?? 0) > 0);
		const childPid = Number(h.manager.get(service.id)?.output);
		expect(Number.isInteger(childPid)).toBe(true);

		const actor = { by: "session", sessionId: service.sessionId } as const;
		const stopped = await h.manager.stop(service.id, actor);
		expect(stopped).toMatchObject({ status: "stopped", stoppedBy: actor });
		await until(() => {
			try {
				process.kill(childPid, 0);
				return false;
			} catch {
				return true;
			}
		});
	});

	test("restarts a finished service under the same id and refuses a live one", async () => {
		const notices: string[] = [];
		const h = await harness({
			portSweepMs: 0,
			outputFlushMs: 5,
			noticeOwner: (_, text) => {
				notices.push(text);
			},
		});
		const service = await h.manager.start({
			sessionId: "session-a",
			agentId: "agent-1",
			boundCwd: h.root,
			name: "flaky",
			command: bunCommand("process.stdout.write('first run'); process.exit(1)"),
			cwd: h.root,
		});
		await until(() => finalUpdate(h.updates, service.id) !== undefined);
		expect(h.manager.get(service.id)).toMatchObject({ status: "failed", exitCode: 1 });

		const restarted = await h.manager.restart(service.id, { by: "user" });
		expect(notices).toContain(`Service flaky (${service.id}) restarted by the user.`);
		expect(restarted).toMatchObject({
			id: service.id,
			sessionId: "session-a",
			agentId: "agent-1",
			name: "flaky",
			command: service.command,
			cwd: h.root,
			status: "starting",
			output: "",
		});
		expect(restarted.exitCode).toBeUndefined();
		expect(restarted.finishedAt).toBeUndefined();
		expect(h.manager.list("session-a").map((entry) => entry.id)).toEqual([service.id]);

		await until(() => h.manager.get(service.id)?.status === "failed");
		expect(h.manager.get(service.id)?.output).toBe("first run");

		const live = await h.manager.start({
			sessionId: "session-a",
			boundCwd: h.root,
			name: "steady",
			command: bunCommand("setInterval(()=>{},10000)"),
			cwd: h.root,
		});
		await until(() => h.manager.get(live.id)?.status === "running");
		const again = await h.manager.restart(live.id);
		expect(again).toMatchObject({ id: live.id, status: "starting" });
		await until(() => h.manager.get(live.id)?.status === "running");
		expect(h.manager.list("session-a").filter(({ id }) => id === live.id)).toHaveLength(1);
		await expect(h.manager.restart("missing")).rejects.toThrow(/no service/);
	});

	test("discovers owned listeners and rejects an unrelated listener", async () => {
		const external = await disposableListener();
		try {
			const h = await harness({ portSweepMs: 25, outputFlushMs: 5 });
			const service = await h.manager.start({
				sessionId: "session-a",
				boundCwd: h.root,
				name: "web",
				command: bunCommand(
					"const net=require('node:net'); const server=net.createServer(); server.listen(0,'127.0.0.1',()=>process.stdout.write(String(server.address().port))); setInterval(()=>{},10000)",
				),
				cwd: h.root,
			});
			await until(() => (h.manager.get(service.id)?.ports.length ?? 0) > 0);
			const port = h.manager.get(service.id)?.ports[0];
			expect(port).toEqual(expect.any(Number));
			if (port === undefined) return;
			expect(port).not.toBe(external.port);
			expect(h.manager.isServicePort(service.id, port)).toBe(true);
			expect(h.manager.isServicePort(service.id, external.port)).toBe(false);

			const stopped = await h.manager.stop(service.id);
			expect(stopped.ports).toEqual([]);
			expect(h.manager.isServicePort(service.id, port)).toBe(false);
		} finally {
			await new Promise<void>((resolve) => external.server.close(() => resolve()));
		}
	});

	test("limits active services and lists all or one session", async () => {
		const h = await harness({ maxServicesTotal: 1, portSweepMs: 0 });
		const command = bunCommand("setInterval(()=>{},10000)");
		const first = await h.manager.start({
			sessionId: "session-a",
			boundCwd: h.root,
			name: "one",
			command,
			cwd: h.root,
		});
		await until(() => h.manager.get(first.id)?.status === "running");
		await expect(
			h.manager.start({
				sessionId: "session-b",
				boundCwd: h.root,
				name: "two",
				command,
				cwd: h.root,
			}),
		).rejects.toMatchObject({ code: "capacity_exhausted" });
		expect(h.manager.list({ sessionId: "session-a" }).map((entry) => entry.id)).toEqual([first.id]);
		expect(h.manager.list({ sessionId: "session-b" })).toEqual([]);
	});

	test("revalidates the loopback destination before forwarding and fails closed on discovery errors", async () => {
		let discoverFails = false;
		const h = await harness({
			portSweepMs: 0,
			discoverTargets: () => {
				if (discoverFails) throw new Error("proc unavailable");
				return [{ host: "::1", port: 41001 }];
			},
		});
		const service = await h.manager.start({
			sessionId: "parent",
			agentId: "child",
			boundCwd: h.root,
			cwd: h.root,
			name: "web",
			command: bunCommand("setInterval(()=>{},10000)"),
		});
		await until(() => h.manager.get(service.id)?.status === "running");
		expect(h.manager.get(service.id)).toMatchObject({ sessionId: "parent", agentId: "child" });
		expect(h.manager.serviceHost(service.id, 41001, true)).toBe("::1");
		discoverFails = true;
		expect(h.manager.serviceHost(service.id, 41001, true)).toBeUndefined();
		expect(h.manager.get(service.id)?.ports).toEqual([]);
	});
});
