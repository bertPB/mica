/**
 * `mica-runner` against this server: the program itself, built for Linux with its commands and
 * dialogs faked (`packages/desktop/pc/src/fake.rs`). Needs cargo, which the server image lacks.
 */

import { heapStats } from "bun:jsc";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	setDefaultTimeout,
	test,
} from "bun:test";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { HostClient, HostSessionClient } from "@mica/agent-host/client";
import type {
	ClientCommand,
	DeviceListResult,
	ExecutionTarget,
	PcHostsResult,
	Project,
	ServiceInfo,
	SessionState,
} from "@mica/protocol";
import { DeviceAuthStore } from "../auth/device-store.ts";
import { createMicaServer, deviceAuthDbPath, type MicaServer } from "../server.ts";
import { HostPool, socketPathFor } from "../sessions/host-pool.ts";

const crate = join(import.meta.dir, "../../../desktop/runner");
const SESSION = "pc-runner";

setDefaultTimeout(60_000);

let program = "";
// Hashing without it is too slow for the large file.
const optimised = { ...process.env, CARGO_PROFILE_DEV_OPT_LEVEL: "2" };
beforeAll(async () => {
	if (!Bun.which("cargo")) return;
	const build = Bun.spawn(
		["cargo", "build", "--features", "fake-windows", "--message-format", "json-render-diagnostics"],
		{ cwd: crate, stdout: "pipe", stderr: "inherit", env: optimised },
	);
	for (const line of (await new Response(build.stdout).text()).split("\n"))
		if (line.startsWith("{")) program = JSON.parse(line).executable ?? program;
	expect(await build.exited).toBe(0);
}, 600_000);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
afterAll(() => expect(cleanup).toEqual([]));

async function until<T>(check: () => T | Promise<T>, timeoutMs = 20_000): Promise<NonNullable<T>> {
	const end = Date.now() + timeoutMs;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`never came true: ${check}`);
		await Bun.sleep(20);
	}
}

/** Agents whose tool calls the test makes, in place of real ones. */
function agent(root: string) {
	type OnToolCall = (call: { callId: string; name: string; arguments: unknown }) => void;
	const listeners = new Map<string, OnToolCall>();
	const results = new Map<string, { output: string; isError: boolean }>();
	const updates = new Map<string, string>();
	const session = () => {
		let sessionId = "";
		let sessionPath: string | undefined;
		let sessionName: string | undefined;
		const state = () =>
			({ sessionId, isStreaming: false, sessionPath, sessionName }) as SessionState;
		let onToolCall: OnToolCall = () => {};
		return new Proxy(
			{
				open: async (options: { sessionPath?: string }) => {
					sessionPath = options.sessionPath ?? join(root, "sessions", "coordinator.jsonl");
					sessionId = basename(sessionPath, ".jsonl");
					listeners.set(sessionId, (call) => onToolCall(call));
					return { state: state() };
				},
				send: async ({ type, title }: { type: string; title?: string }) => {
					if (type === "session.rename") {
						sessionName = title;
						return { kind: "rename", applied: true, title };
					}
					if (type === "session.state") return { kind: "state", state: state() };
					return type === "session.setHostTools"
						? { kind: "toolNames", names: [] }
						: { kind: "ok" };
				},
				onToolCall: (listener: OnToolCall) => {
					onToolCall = listener;
					return () => undefined;
				},
				updateToolCall: async (id: string, output: string) => void updates.set(id, output),
				resolveToolCall: async (id: string, output: string, isError = false) =>
					void results.set(id, { output, isError }),
				close: async () => undefined,
			} as Record<string, unknown>,
			{ get: (target, name) => target[String(name)] ?? (() => () => undefined) },
		) as unknown as HostSessionClient;
	};
	const client = (cwd: string) =>
		({
			connect: async () => ({ protocolVersion: 1, pid: 1, cwd, sessions: [SESSION] }),
			session,
			close: async () => undefined,
			onClosed: () => () => undefined,
		}) as unknown as HostClient;
	const repo = join(root, "repo");
	const [agentDir, runDir] = [join(root, "agent"), join(root, "run")];
	const hostPool = () =>
		new HostPool({
			agentDir,
			runDir,
			connect: async (path) => client(path === socketPathFor(repo, agentDir, runDir) ? repo : root),
			spawn: () => {
				throw new Error("nothing to spawn");
			},
			directoryExists: async () => true,
		});
	const start = (name: string, args: unknown, sessionId = SESSION) => {
		const callId = crypto.randomUUID();
		listeners.get(sessionId)?.({ callId, name, arguments: args });
		return {
			started: () => until(() => updates.get(callId)),
			result: (timeoutMs?: number) => until(() => results.get(callId), timeoutMs),
		};
	};
	return { hostPool, start };
}

async function setup() {
	const root = await mkdtemp(join(tmpdir(), "mica-runner-"));
	cleanup.push(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const sessionsRoot = join(root, "sessions");
	const drive = join(root, "drive");
	await mkdir(drive);
	const tools = agent(root);

	let server: MicaServer | undefined;
	const open = async (port = 0) => {
		server = await createMicaServer({
			port,
			sessionsRoot,
			agentDir,
			serverStateDir: agentDir,
			authDbPath: deviceAuthDbPath(agentDir),
			hostPool: tools.hostPool(),
			log: () => undefined,
		});
		return server;
	};
	const { url, port } = await open();
	const close = async () => {
		await server?.stop();
		server = undefined;
	};
	cleanup.push(close);

	const withAuth = <T>(use: (auth: DeviceAuthStore) => T) => {
		const auth = new DeviceAuthStore(deviceAuthDbPath(agentDir));
		try {
			return use(auth);
		} finally {
			auth.close();
		}
	};
	const browser = withAuth((auth) => {
		const paired = auth.pair({ code: auth.createPairingCode().code, deviceName: "Browser" });
		if (!paired.ok) throw new Error(paired.code);
		return paired.credential;
	});
	/** Sends one command as the user's browser. */
	const send = async (payload: ClientCommand) => {
		const ws = new WebSocket(`${url.replace("http", "ws")}/ws`);
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		ws.onerror = () => reject(new Error("no server"));
		ws.onmessage = ({ data }) => {
			const frame = JSON.parse(String(data));
			if (frame.kind === "hello")
				ws.send(JSON.stringify({ kind: "authenticate", credential: browser }));
			if (frame.kind === "authenticated") ws.send(JSON.stringify({ id: "1", payload }));
			if (frame.kind === "result") resolve(frame.data);
			if (frame.kind === "error") reject(new Error(frame.error.message));
		};
		return promise.finally(() => ws.close());
	};
	const pcs = () => send({ command: "listPcHosts" }) as Promise<PcHostsResult>;

	/** A PC whose program keeps its state in `home` and has its files in `drive`. */
	const machine = (name: string, home: string, drive: string) => {
		const spawn = (args: string[]) =>
			Bun.spawn([program, ...args], {
				cwd: drive,
				env: {
					LOCALAPPDATA: home,
					ProgramFiles: join(home, "programs"),
					USERPROFILE: "C:\\Users\\vm",
					USERDOMAIN: "VM",
					USERNAME: "u",
					PATH: process.env.PATH,
				},
				stdout: "pipe",
				stderr: "pipe",
			});
		/** Runs a command to its end, as a script does. */
		const cli = async (...args: string[]) => {
			const child = spawn(args);
			const [out, err, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { out, err, code };
		};
		/** Starts `run`, and collects what it prints. */
		const run = () => {
			const child = spawn(["run"]);
			const runner = {
				printed: "",
				pid: child.pid,
				stop: async () => {
					child.kill("SIGKILL");
					await child.exited;
				},
			};
			void (async () => {
				const reader = child.stderr.getReader();
				for (let part = await reader.read(); part.value; part = await reader.read())
					runner.printed += new TextDecoder().decode(part.value);
			})();
			cleanup.push(runner.stop);
			return runner;
		};
		const pair = async () => {
			const { code } = withAuth((auth) => auth.createPairingCode());
			const link = `mica://pair?code=${code}&server=${encodeURIComponent(url)}&name=NAS`;
			return cli("pair", link, "--name", name);
		};
		return { cli, run, pair, drive };
	};
	/** Attaches a session that works on `target`, or on the server in `cwd`. */
	const attachSession = async (
		id: string,
		title: string,
		{ cwd = root, target }: { cwd?: string; target?: ExecutionTarget },
	) => {
		const at = "2026-08-05T00:00:00.000Z";
		await mkdir(join(sessionsRoot, "pc"), { recursive: true });
		const entries = [
			{ type: "session", version: 3, id, timestamp: at, cwd },
			{
				type: "custom",
				customType: target ? "mica-target" : "none",
				id: "t",
				parentId: null,
				timestamp: at,
				data: target ?? {},
			},
			{
				type: "message",
				id: "m",
				parentId: "t",
				timestamp: at,
				message: { role: "user", content: [{ type: "text", text: title }], timestamp: 1 },
			},
		];
		await writeFile(
			join(sessionsRoot, "pc", `${id}.jsonl`),
			`${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
		);
		await send({ command: "subscribe", sessionId: id });
		await send({ command: "renameSession", sessionId: id, title });
	};
	/** Attaches a session that works on the paired runner. */
	const attach = async (title = "Fix the build") => {
		const host = await until(async () => (await pcs()).hosts[0]);
		const target = { deviceId: host.deviceId, deviceName: host.name, cwd: "C:\\src" };
		await attachSession(SESSION, title, { target: { kind: "pc", ...target } });
		return host;
	};
	const access = async () => (await pcs()).access[SESSION];
	return {
		root,
		url,
		port,
		open,
		close,
		projectsDir: join(agentDir, "mica", "projects"),
		withAuth,
		send,
		pcs,
		machine,
		...machine("Build VM", root, drive),
		attachSession,
		attach,
		access,
		...tools,
	};
}

/** A project on the server and two PCs, with a thread whose home is DESK and one on the server. */
async function setupProject() {
	const opened = await setup();
	const { root, attachSession, machine, pcs, send, start } = opened;
	const connect = async (name: string) => {
		const [home, drive] = [join(root, name), join(root, `${name}-drive`)];
		await Promise.all([mkdir(home), mkdir(drive)]);
		const pc = machine(name, home, drive);
		await pc.pair();
		await pc.cli("allow", "always");
		const runner = pc.run();
		const host = await until(async () => (await pcs()).hosts.find((host) => host.name === name));
		/** On Linux a Windows path is the name of one file. */
		const files = async () => (await readdir(drive)).map((path) => path.split("\\").at(-1));
		const folder = (cwd: string): ExecutionTarget => ({
			kind: "pc",
			deviceId: host.deviceId,
			deviceName: name,
			cwd,
		});
		return { ...pc, runner, files, folder, deviceId: host.deviceId };
	};
	const [desk, vm] = [await connect("DESK"), await connect("VM")];
	const repo = join(root, "repo");
	await mkdir(repo);
	Bun.spawnSync(["git", "-C", repo, "init", "-q"]);
	await attachSession("away", "Fix the build", { target: desk.folder("C:\\src") });
	await attachSession("local", "Test the app", { cwd: repo });
	const repositories = [repo, desk.folder("C:\\src"), vm.folder("C:\\Repos\\app")];
	const { project } = (await send({
		command: "createProject",
		name: "App",
		instructions: "",
		repositories,
	})) as { project: Project };
	for (const sessionId of ["away", "local"]) {
		await send({ command: "setSessionProject", sessionId, projectId: project.id });
		await send({ command: "subscribe", sessionId });
	}
	const dir = join(opened.projectsDir, project.id);
	const workFolders = async () =>
		JSON.parse(await readFile(join(dir, "project.json"), "utf8")).workFolders ?? [];
	const call = (sessionId: string, name: string, args: unknown) =>
		start(name, args, sessionId).result();
	const copy = (sessionId: string, from: [string, string], to: [string, string]) =>
		start(
			"copy_file",
			{ fromMachine: from[0], from: from[1], toMachine: to[0], to: to[1] },
			sessionId,
		);
	/** The file `name` in the thread's work folder on the VM. */
	const arrived = async (name: string) => {
		const found = (await readdir(vm.drive)).find((path) => path.endsWith(`\\${name}`));
		return found === undefined ? undefined : join(vm.drive, found);
	};
	return { ...opened, desk, vm, repo, project, dir, workFolders, call, copy, arrived };
}

const linux = process.platform === "linux" && Bun.which("cargo");

describe.skipIf(!linux)("a project on two PCs and the server", () => {
	test("a command runs on the machine it names, in the thread's own folder there", async () => {
		const { call, send, vm, workFolders } = await setupProject();
		const at = (path: string) => ({ isError: false, output: expect.stringContaining(path) });
		expect(await call("away", "powershell", { command: "echo" })).toMatchObject(
			at("C:\\src> echo"),
		);
		const away = await call("away", "powershell", { command: "echo", machine: "VM" });
		expect(away.output).toMatch(/^C:\\Repos\\app\\\.mica-threads\\fix-the-build-[^\\]+> echo/u);
		const local = await call("local", "powershell", { command: "echo", machine: "VM" });
		expect(local.output).toMatch(/^C:\\Repos\\app\\\.mica-threads\\test-the-app-[^\\]+> echo/u);
		expect(await call("local", "powershell", { command: "echo", machine: "DESK" })).toMatchObject(
			at("C:\\src\\.mica-threads\\test-the-app"),
		);
		expect(await call("away", "powershell", { command: "echo", machine: "server" })).toMatchObject({
			isError: true,
			output: expect.stringContaining("DESK, VM"),
		});
		expect(await vm.files()).toEqual(expect.arrayContaining([".gitignore", "mica-thread.txt"]));
		expect(await workFolders()).toHaveLength(3);

		const job = await call("local", "start_job", { name: "t", command: "wait", machine: "VM" });
		expect(job.isError).toBe(false);
		const { services } = (await send({ command: "listServices", sessionId: "local" })) as {
			services: ServiceInfo[];
		};
		expect(services).toMatchObject([{ kind: "job", status: "running", pc: { deviceName: "VM" } }]);
		const serviceId = services[0]?.id;
		await until(async () =>
			(await call("local", "service_logs", { serviceId })).output.includes("> wait"),
		);
		await call("local", "stop_service", { serviceId });
		await until(() => vm.runner.printed.includes("cancelled: "));
	});

	test("files arrive unchanged between any two machines, and nothing else on the server can be reached", async () => {
		const { copy, desk, vm, repo, dir, root, arrived, call } = await setupProject();
		const bytes = Buffer.from(crypto.getRandomValues(new Uint8Array(65_536)));
		const build = Buffer.concat([...Array(50).fill(bytes), Buffer.from("end")]);
		await writeFile(join(desk.drive, "C:\\src\\app.exe"), build);
		const first = await copy("away", ["DESK", "app.exe"], ["VM", "app.exe"]).result();
		expect(first).toMatchObject({ isError: false, output: expect.stringContaining("on VM") });
		const target = (await arrived("app.exe")) ?? "";
		expect((await readFile(target)).equals(build)).toBe(true);

		await writeFile(join(desk.drive, "C:\\src\\app.exe"), "");
		await copy("away", ["DESK", "app.exe"], ["VM", "app.exe"]).result();
		expect(await readFile(target, "utf8")).toBe("");

		await writeFile(join(repo, "in.zip"), build);
		await copy("local", ["server", "in.zip"], ["VM", "C:\\Repos\\in.zip"]).result();
		await copy("local", ["VM", "C:\\Repos\\in.zip"], ["server", "new/out.zip"]).result();
		expect((await readFile(join(repo, "new", "out.zip"))).equals(build)).toBe(true);

		await writeFile(join(root, "secret"), "secret");
		await symlink(join(root, "secret"), join(repo, "link"));
		await symlink(root, join(repo, "folder"));
		for (const path of ["../secret", join(root, "secret"), "link", "folder/secret", "folder/new"]) {
			const out = await copy("local", ["server", path], ["VM", "stolen"]).result();
			expect([path, out.isError]).toEqual([path, true]);
			const into = await copy("local", ["VM", "C:\\Repos\\in.zip"], ["server", path]).result();
			expect([path, into.isError]).toEqual([path, true]);
		}
		expect(await readFile(join(root, "secret"), "utf8")).toBe("secret");
		expect(await arrived("stolen")).toBeUndefined();

		// A thread on a PC has no checkout on the server, only the project's files.
		const out = ["server", join(repo, "in.zip")] as [string, string];
		expect(await copy("away", out, ["DESK", "x"]).result()).toMatchObject({ isError: true });
		const result = join(dir, "results", "app.exe");
		expect(
			await copy("away", ["VM", "C:\\Repos\\in.zip"], ["server", result]).result(),
		).toMatchObject({ isError: false });
		expect((await readFile(result)).equals(build)).toBe(true);
		expect(await copy("away", ["DESK", "none"], ["VM", "x"]).result()).toMatchObject({
			isError: true,
			output: expect.stringContaining("Cannot read"),
		});
		expect(await call("away", "read", { path: result })).toMatchObject({ isError: true });
		for (const files of [await vm.files(), await desk.files(), await readdir(repo)])
			expect(files.join()).not.toContain("mica-copy");
	});

	test("a PC that is away fails only the call that names it, and gives its folder up when it is back", async () => {
		const { call, copy, vm, pcs, send, workFolders, project } = await setupProject();
		await call("away", "powershell", { command: "echo", machine: "VM" });
		await vm.runner.stop();
		await until(async () => (await pcs()).hosts.length === 1);
		const missing = { isError: true, output: expect.stringContaining("VM is not connected") };
		expect(await call("away", "powershell", { command: "echo", machine: "VM" })).toMatchObject(
			missing,
		);
		expect(await copy("away", ["DESK", "a"], ["VM", "a"]).result()).toMatchObject(missing);
		expect(await call("away", "powershell", { command: "echo" })).toMatchObject({ isError: false });
		const now = await send({ command: "updateProject", projectId: project.id });
		expect(JSON.stringify(now)).not.toMatch(/queued|workFolders/u);

		await send({ command: "setSessionArchived", sessionId: "away", archived: true });
		await Bun.sleep(100);
		expect(await workFolders()).toHaveLength(1);
		// Its program forgot the approval with the restart, so the next use of the PC cleans up.
		vm.run();
		await until(async () => (await pcs()).hosts.length === 2);
		await call("local", "powershell", { command: "echo", machine: "VM" });
		await until(async () => (await workFolders()).length === 1);
		expect(JSON.stringify(await workFolders())).toContain("test-the-app");
	});

	test("a copy that is stopped, revoked or cut off leaves nothing behind, and commands go on meanwhile", async () => {
		const { call, copy, start, desk, vm, repo, send, project, arrived } = await setupProject();
		const size = 3_000_000_000;
		for (const path of [join(desk.drive, "C:\\src\\big"), join(repo, "big")]) {
			await writeFile(path, "");
			await truncate(path, size);
		}
		await call("away", "powershell", { command: "echo", machine: "VM" });
		const clean = (pc: typeof vm) =>
			until(async () => !(await pc.files()).join().includes("mica-copy"));
		const begin = async () => {
			const running = copy("away", ["DESK", "big"], ["VM", "big"]);
			expect(await running.started()).toEndWith("of 3000.0 MB");
			return running;
		};

		const stopped = await begin();
		const before = Date.now();
		for (const machine of ["DESK", "VM"])
			expect(await call("away", "powershell", { command: "echo", machine })).toMatchObject({
				isError: false,
			});
		expect(Date.now() - before).toBeLessThan(2_000);
		await send({ command: "abort", sessionId: "away" });
		expect(await stopped.result()).toMatchObject({ isError: true });
		await clean(vm);

		const revoked = await begin();
		const waiting = start("powershell", { command: "wait", machine: "VM" }, "away");
		await waiting.started();
		const access = { command: "setProjectPcAccess", projectId: project.id } as const;
		await send({ ...access, deviceId: vm.deviceId, allowed: false });
		for (const run of [revoked, waiting])
			expect(await run.result()).toMatchObject({ isError: true });
		await until(() => vm.runner.printed.includes("cancelled: "));
		await clean(vm);
		expect(await call("away", "powershell", { command: "echo", machine: "VM" })).toMatchObject({
			isError: true,
		});
		expect(await call("away", "powershell", { command: "echo" })).toMatchObject({ isError: false });
		await send({ ...access, deviceId: vm.deviceId, allowed: true });

		// The source goes away. The target is still there and has to clean up.
		await until(async () => {
			const { isError } = await call("away", "powershell", { command: "echo", machine: "VM" });
			return !isError;
		});
		const cut = await begin();
		await desk.runner.stop();
		expect(await cut.result()).toMatchObject({
			isError: true,
			output: expect.stringContaining("DESK"),
		});
		await clean(vm);
		expect(await arrived("big")).toBeUndefined();

		const out = copy("local", ["server", "big"], ["VM", "big"]);
		await out.started();
		process.kill(vm.runner.pid, "SIGSTOP");
		await Bun.sleep(1_500);
		process.kill(vm.runner.pid, "SIGCONT");
		await send({ command: "abort", sessionId: "local" });
		await out.result();
		await clean(vm);
	});

	test("a large file is copied without the server holding it in memory", async () => {
		const { copy, desk, repo, arrived } = await setupProject();
		const size = Number(process.env.MICA_COPY_STATS ?? 300_000_000);
		const source = join(desk.drive, "C:\\src\\setup.exe");
		const block = Buffer.from(crypto.getRandomValues(new Uint8Array(65_536)));
		const writer = Bun.file(source).writer();
		for (let at = 0; at < size; at += block.length) {
			block.writeUInt32LE(at / block.length);
			writer.write(block);
			await writer.flush();
		}
		await writer.end();
		// Not the memory of the process: that is mostly chunks nobody has collected yet.
		const inUse = () => {
			Bun.gc(true);
			const { heapSize, extraMemorySize } = heapStats();
			return heapSize + extraMemorySize;
		};
		const before = inUse();
		let most = 0;
		const timer = setInterval(() => {
			most = Math.max(most, inUse() - before);
		}, 250);
		try {
			for (const [from, to] of [
				["DESK", "VM"],
				["DESK", "server"],
			] as const) {
				const started = performance.now();
				const running = copy(
					to === "VM" ? "away" : "local",
					[from, "C:\\src\\setup.exe"],
					[to, "setup.exe"],
				);
				await Bun.sleep(200);
				// The whole server stands still, as it does when its disk hangs.
				const freezeMs = Number(process.env.MICA_FREEZE_MS ?? 500);
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, freezeMs);
				const done = await running.result(size / 2_000);
				expect(done).toMatchObject({ isError: false });
				if (process.env.MICA_COPY_STATS)
					console.log(
						from,
						to,
						`${((size / (performance.now() - started)) * 1e-3).toFixed(0)} MB/s`,
					);
			}
		} finally {
			clearInterval(timer);
		}
		if (process.env.MICA_COPY_STATS) console.log(`+${(most / 1e6).toFixed(0)} MB`);
		expect(most).toBeLessThan(100_000_000);
		for (const path of [(await arrived("setup.exe")) ?? "", join(repo, "setup.exe")])
			expect(Bun.spawnSync(["cmp", source, path]).exitCode).toBe(0);
	}, 900_000);
});

describe.skipIf(!linux)("mica-runner", () => {
	test("pairing saves this machine, and a bad code or no server says why", async () => {
		const { cli, pair, url, root, withAuth } = await setup();
		expect(await cli("status")).toEqual({
			out: "Paired: no\nConfirmation: ask\nRunning: no\nConnected: no\n",
			err: "",
			code: 1,
		});
		expect(await cli("run")).toMatchObject({ code: 1, err: expect.stringContaining("Not paired") });

		withAuth((auth) => auth.createPairingCode());
		const wrong = await cli("pair", "ZZZZ-ZZZZ", "--server", url);
		expect(wrong).toMatchObject({ code: 1, err: "That pairing code is not right\n" });
		const nobody = await cli("pair", "ZZZZ-ZZZZ", "--server", "http://127.0.0.1:1");
		expect(nobody).toMatchObject({ code: 1, err: expect.stringContaining("Cannot connect") });

		expect(await pair()).toMatchObject({ code: 0, out: `Paired with ${url} as Build VM.\n` });
		const status = await cli("status");
		expect(status).toMatchObject({
			out: `Paired: yes\nServer: ${url}\nDevice: Build VM\nConfirmation: ask\nRunning: no\nConnected: no\n`,
			code: 1,
		});
		const { credential } = JSON.parse(
			await readFile(join(root, "mica-runner", "pairing.bin"), "utf8"),
		);
		expect(credential).toStartWith("pch_");
	});

	test("always: approves at once, runs, streams, changes files and stops what is cancelled", async () => {
		const { pair, cli, run, attach, start, send, access, drive } = await setup();
		await pair();
		expect(await cli("allow", "always")).toMatchObject({ code: 0, out: "Confirmation: always\n" });
		const runner = run();
		expect(await attach()).toMatchObject({
			name: "Build VM",
			account: "VM\\u",
			allowed: true,
			home: "C:\\Users\\vm",
		});

		const hello = await start("powershell", { command: "echo hi" }).result();
		expect(hello).toMatchObject({
			output: expect.stringMatching(/^C:\\src> echo hi\s+\(exit code 0/u),
			isError: false,
		});
		expect(await access()).toBe("granted");
		expect(runner.printed).toContain('"Fix the build": approved without asking');

		const path = "C:\\note.txt";
		await start("write", { path, content: "one two" }).result();
		await start("edit", { path, oldText: "two", newText: "three" }).result();
		expect(await start("read", { path }).result()).toEqual({ output: "one three", isError: false });
		expect(await readFile(join(drive, path), "utf8")).toBe("one three");

		const waiting = start("powershell", { command: "wait for it" });
		expect(await waiting.started()).toContain("> wait for it");
		await send({ command: "abort", sessionId: SESSION });
		expect(await waiting.result()).toMatchObject({ isError: true });
		await until(() => runner.printed.includes("cancelled: "));
	});

	test("revoking in the UI stops what runs, and the next message is approved again", async () => {
		const { pair, cli, run, attach, start, send, access } = await setup();
		await pair();
		await cli("allow", "always");
		const runner = run();
		await attach();
		const waiting = start("powershell", { command: "wait" });
		await waiting.started();
		await send({ command: "revokePcAccess", sessionId: SESSION });
		expect((await waiting.result()).output).toContain("revoked");
		await until(() => runner.printed.includes("cancelled: "));
		expect(await start("powershell", { command: "echo" }).result()).toMatchObject({
			isError: true,
		});
		expect(await access()).toBe("ended");
		await send({ command: "prompt", sessionId: SESSION, text: "go on" });
		expect(await start("powershell", { command: "echo" }).result()).toMatchObject({
			isError: false,
		});
	});

	test("a server restart stops the run, and the runner is back with its access by itself", async () => {
		const { pair, cli, run, attach, start, access, close, open, port, pcs } = await setup();
		await pair();
		await cli("allow", "always");
		const runner = run();
		await attach();
		await start("powershell", { command: "wait" }).started();
		await close();
		await until(() => runner.printed.includes("cancelled: "));

		await open(port);
		await until(async () => (await pcs()).hosts.length > 0);
		expect(await access()).toBe("granted");
		expect(runner.printed.match(/approved without asking/g)).toHaveLength(1);

		await runner.stop();
		await until(async () => (await pcs()).hosts.length === 0);
		const again = run();
		await attach();
		expect(await start("powershell", { command: "echo" }).result()).toMatchObject({
			isError: false,
		});
		expect(again.printed).toContain("approved without asking");
	});

	test("a machine paired before devices could be limited is limited when a new runner connects", async () => {
		const { pair, cli, run, attach, start, root, url, withAuth } = await setup();
		await pair();
		await cli("allow", "always");
		const { credential } = JSON.parse(
			await readFile(join(root, "mica-runner", "pairing.bin"), "utf8"),
		);
		const status = async () =>
			(await fetch(`${url}/api/sessions`, { headers: { Authorization: `Bearer ${credential}` } }))
				.status;
		expect(await status()).toBe(200);

		const first = run();
		const { deviceId } = await attach();
		expect(await status()).toBe(401);
		expect(await start("powershell", { command: "echo" }).result()).toMatchObject({
			isError: false,
		});
		await first.stop();
		expect(await status()).toBe(401);
		const again = run();
		await until(async () => (await cli("status")).code === 0);
		expect(first.printed + again.printed).not.toContain("refused");
		expect(withAuth((auth) => auth.listDevices()).find(({ id }) => id === deviceId)?.pcOnly).toBe(
			true,
		);
	});

	test("status succeeds only while connected, and a second run leaves the first alone", async () => {
		const { pair, cli, run, close, open, port } = await setup();
		await pair();
		const runner = run();
		const connected = async () => (await cli("status")).code === 0;
		await until(connected);
		expect((await cli("status")).out).toEndWith("Running: yes\nConnected: yes\n");

		const before = runner.printed;
		expect(await cli("run")).toEqual({
			out: "mica-runner already runs for this user.\n",
			err: "",
			code: 0,
		});
		expect(await connected()).toBe(true);
		expect(runner.printed).toBe(before);

		await close();
		await until(async () => !(await connected()));
		expect((await cli("status")).out).toEndWith("Running: yes\nConnected: no\n");
		await open(port);
		await until(connected);

		await runner.stop();
		expect(await cli("status")).toMatchObject({
			out: expect.stringContaining("Running: no\nConnected: no\n"),
			code: 1,
		});
	});

	test("only a machine that was set up for agents offers its screen, and commands go on without", async () => {
		const { pair, cli, run, attach, start, root, send } = await setup();
		await pair();
		await cli("allow", "always");
		const plain = run();
		await attach();
		expect((await start("screen", {}).result()).isError).toBe(true);
		expect(await start("powershell", { command: "echo" }).result()).toMatchObject({
			isError: false,
		});
		await plain.stop();

		// As Setup-MicaVm.ps1 leaves it, with a script in place of the driver.
		const folder = join(root, "programs", "mica-screen");
		await mkdir(folder, { recursive: true });
		const driver = join(folder, "agent-desktop.exe");
		const windows = [
			{
				id: "w-1",
				title: "Files",
				app_name: "app.exe",
				pid: 1,
				bounds: { x: 0, y: 0, width: 9, height: 9 },
			},
		];
		const tree = { role: "window", bounds: { x: 0, y: 0, width: 9, height: 9 } };
		const pixel =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		await writeFile(
			driver,
			`#!/bin/sh
home=$(basename "$AGENT_DESKTOP_HOME")
case "$*" in
*menu*) echo '{"ok":false,"error":{"code":"NONE","message":"none"}}' ;;
snapshot*) echo '${JSON.stringify({ ok: true, data: { tree } })}' ;;
screenshot*) for file; do :; done; echo ${pixel} | base64 -d > "$file"; echo '{"ok":true}' ;;
*) echo '${JSON.stringify({ ok: true, data: windows }).replace("Files", "'$home'")}' ;;
esac
`,
			{ mode: 0o755 },
		);
		run();
		await until(async () => {
			await send({ command: "prompt", sessionId: SESSION, text: "look" });
			const { output } = await start("screen", {}).result();
			return output === `Open windows: w-1 "${SESSION}" app.exe`;
		});
		expect(await start("screen", { window: "w-1", picture: true }).result()).toMatchObject({
			isError: false,
			output: expect.stringContaining("Picture: 1x1."),
		});
		const { devices } = (await send({ command: "listDevices" })) as DeviceListResult;
		expect(devices.map(({ name, pcOnly }) => [name, pcOnly])).toEqual([
			["Browser", undefined],
			["Build VM", true],
		]);

		await send({ command: "revokePcAccess", sessionId: SESSION });
		expect(await start("screen", {}).result()).toMatchObject({
			isError: true,
			output: expect.stringContaining("ended"),
		});
	});

	test("ask: opens the dialog, and the server cannot answer it", async () => {
		const { pair, run, attach, start, access, send } = await setup();
		await pair();
		const runner = run();
		await attach("Please allow this");
		expect(await start("powershell", { command: "echo" }).result()).toMatchObject({
			isError: false,
		});
		expect(runner.printed).toContain('dialog: owner 0, "Please allow this", project false');

		await send({ command: "revokePcAccess", sessionId: SESSION });
		await send({ command: "renameSession", sessionId: SESSION, title: "Something else" });
		await send({ command: "prompt", sessionId: SESSION, text: "again" });
		const refused = start("powershell", { command: "echo" });
		await until(() => runner.printed.includes('dialog: owner 0, "Something else"'));
		expect(await access()).toBe("waiting");
		await send({ command: "revokePcAccess", sessionId: SESSION });
		expect(await refused.result()).toMatchObject({ isError: true });
	});

	test("going back to ask ends access nobody confirmed, while the runner runs", async () => {
		const { pair, cli, run, attach, start, access } = await setup();
		await pair();
		await cli("allow", "always");
		const runner = run();
		await attach();
		const waiting = start("powershell", { command: "wait" });
		await waiting.started();
		await cli("allow", "ask");
		await until(() => runner.printed.includes("cancelled: "));
		expect(await waiting.result()).toMatchObject({ isError: true });
		await until(async () => (await access()) === "none");
		void start("powershell", { command: "echo" });
		await until(() => runner.printed.includes("dialog: owner 0"));
	});

	test("a removed device stops trying until it is paired again", async () => {
		const { pair, cli, run, attach, start, withAuth, pcs, root } = await setup();
		await pair();
		await cli("allow", "always");
		const runner = run();
		const { deviceId } = await attach();
		await start("powershell", { command: "wait" }).started();
		withAuth((auth) => auth.revokeDevice(deviceId));
		await until(() => runner.printed.includes("cancelled: "));
		await until(() => runner.printed.includes("The server refused"));
		const before = runner.printed;
		await Bun.sleep(2_500);
		expect(runner.printed).toBe(before);

		await pair();
		await until(async () => (await pcs()).hosts.length > 0);
		const log = await readFile(join(root, "mica-runner", "runner.log"), "utf8");
		expect(log).toContain("Connected to");
		expect(log).not.toContain("pch_");
	});
});
