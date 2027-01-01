import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ChatMessage,
	type GitHubWatch,
	MicaError,
	type Project,
	type ProjectFolder,
	projectPcKey,
	type SessionEvent,
} from "@mica/protocol";
import { ArtifactStore } from "../artifacts/store.ts";
import { type DispatchContext, setSessionArchived } from "../dispatch.ts";
import { GitHubWatches } from "../github/watches.ts";
import { PcAccessService } from "../pc/access.ts";
import { PcFixture } from "../pc/pc-fixture.ts";
import { ServiceManager } from "../services/manager.ts";
import { serviceToolsFor } from "../services/tools.ts";
import type { SessionSupervisor } from "../sessions/supervisor.ts";
import { Projects, type ProjectsOptions } from "./manager.ts";
import { type CodeProjectRecord, type ProjectRecord, ProjectStore } from "./store.ts";
import { coordinatorToolsFor } from "./tools.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until(predicate: () => boolean | Promise<boolean>) {
	const end = Date.now() + 1500;
	while (!(await predicate())) {
		if (Date.now() >= end) throw new Error("Condition not reached");
		await Bun.sleep(5);
	}
}

type Report = { title: string; status: string; detail: string };

/** Stands in for the sessions: a prompt starts a turn, and `finish` ends it. */
class Sessions {
	readonly prompts: string[] = [];
	readonly busy = new Set<string>();
	readonly background = new Set<string>();
	readonly replies = new Map<string, Partial<ChatMessage> & { text: string }>();
	readonly watches = new Map<string, GitHubWatch[]>();
	readonly reports: Report[] = [];
	readonly archived: string[] = [];
	readonly published: Project[] = [];
	readonly detached: string[] = [];
	/** Where on a PC each new session works. */
	readonly targets: (string | undefined)[] = [];
	/** What else needs a worktree that is to be removed. */
	workspaceUser: string | undefined;
	readonly askedForUser: string[] = [];
	/** The threads as last published. */
	get threads() {
		const project = this.published.at(-1);
		return project && project.experience !== "chat" ? project.threads : [];
	}
	failCreate: Error | undefined;
	/** Holds a prompt back while the session is being made ready for it. */
	ready: Promise<void> = Promise.resolve();
	preparing = false;
	/** Holds a turn back after its prompt was sent, where an abort does not reach it yet. */
	accepted: Promise<void> = Promise.resolve();
	projects!: Projects;
	onAbort: () => unknown = () => {};
	#operations = new Map<string, Promise<unknown>>();
	#created = 0;

	emit(sessionId: string, event: Partial<SessionEvent>) {
		this.projects.observe(sessionId, event as SessionEvent);
	}

	begin(sessionId: string) {
		this.busy.add(sessionId);
		this.emit(sessionId, { type: "agent.start" });
	}

	finish(sessionId: string, text: string, message: Partial<ChatMessage> = {}) {
		this.busy.delete(sessionId);
		this.replies.set(sessionId, { stopReason: "stop", ...message, text } as never);
		this.emit(sessionId, { type: "agent.end" });
	}

	readonly supervisor = {
		createSession: async (...[, , , target]: Parameters<SessionSupervisor["createSession"]>) => {
			if (this.failCreate) throw this.failCreate;
			this.targets.push(target?.cwd);
			this.#created += 1;
			return { sessionId: `s${this.#created}`, path: "" };
		},
		isBusy: (id: string) =>
			this.busy.has(id) || this.background.has(id) || this.#operations.has(id),
		get: (id: string) => ({
			isStreaming: this.busy.has(id),
			activeTreeLeafId: undefined,
			rename: async () => ({ applied: true }),
			steer: async (text: string) => void this.prompts.push(`steer ${id}: ${text}`),
			abort: async (options?: { continueQueue?: boolean }) => {
				// Only a person's Stop may go on with what is queued.
				expect(options?.continueQueue).toBeFalsy();
				await this.onAbort();
				if (this.busy.has(id)) this.finish(id, "", { stopReason: "aborted" } as never);
			},
			prompt: async (text: string) => {
				this.prompts.push(`${id}: ${text}`);
				await this.accepted;
				this.begin(id);
			},
		}),
		noteTitle() {},
		liveSessions: () => [],
		withSessionOperation: async (id: string, task: () => Promise<unknown>) => {
			const operation = (this.#operations.get(id) ?? Promise.resolve()).then(task, task);
			this.#operations.set(id, operation);
			try {
				return await operation;
			} finally {
				if (this.#operations.get(id) === operation) this.#operations.delete(id);
			}
		},
		assertCommandAllowed() {},
		touch() {},
		captureBeforePrompt: async () => {
			this.preparing = true;
			await this.ready;
		},
		isRecovering: () => false,
		cancelContinuation: () => false,
		detach: async (id: string) => {
			if (!this.supervisor.isBusy(id)) this.detached.push(id);
		},
		detachInOperation: async (id: string) => void this.detached.push(id),
		syncHostTools: async () => {},
		workspaceUser: async (worktree: ProjectFolder) => {
			this.askedForUser.push(typeof worktree === "string" ? worktree : worktree.cwd);
			return this.workspaceUser;
		},
	} as unknown as SessionSupervisor;
}

async function open(root: string, sessions: Sessions, options: Partial<ProjectsOptions> = {}) {
	const store = new ProjectStore(root);
	await store.load();
	const artifacts = new ArtifactStore(async (owner) => store.dir(owner));
	const projects = new Projects({
		store,
		artifacts,
		artifactShares: {
			forgetArtifact: async () => {},
			forgetSession: async () => {},
			move: async () => {},
		},
		sessions: {
			find: async (id: string) => ({ id, path: id }),
			readHistoryPage: async (id: string) => {
				const reply = sessions.replies.get(id);
				return {
					messages: reply
						? [{ ...reply, role: "assistant", content: [{ type: "text", text: reply.text }] }]
						: [],
				};
			},
		} as never,
		supervisor: () => sessions.supervisor,
		watches: {
			list: async (id) => sessions.watches.get(id) ?? [],
			report: async (_id, { thread, status, detail }) =>
				void sessions.reports.push({ title: thread.title, status, detail }),
			cancel: async () => undefined,
		},
		stopJob: async () => {},
		runsOnPc: () => true,
		pc: new PcAccessService(() => {}),
		waitingFor: () => undefined,
		sessionLeaf: () => undefined,
		archivedSessionIds: () => sessions.archived,
		archiveSession: async (id) => {
			sessions.archived.push(id);
			projects.refresh(id);
		},
		publish: (event) => {
			if (event.type === "project.changed") sessions.published.push(event.project);
		},
		warn: (message, error) => {
			throw new Error(message, { cause: error });
		},
		createWorktree: (async () => ({ cwd: "/checkout" })) as never,
		settleMs: 10,
		...options,
	});
	sessions.projects = projects;
	cleanups.push(() => projects.stop());
	return { store, projects, artifacts };
}

async function setup(options?: Partial<ProjectsOptions>) {
	const root = await mkdtemp(join(tmpdir(), "projects-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const sessions = new Sessions();
	const opened = await open(root, sessions, options);
	const record: ProjectRecord = {
		id: "p",
		name: "Billing",
		instructions: "",
		repositories: ["/repo", "/other"],
		coordinatorSessionId: "coordinator",
		createdAt: 1,
		threads: [],
	};
	await opened.store.prepareDir("p");
	await opened.store.add(record);
	await opened.projects.start(Promise.resolve());
	return { root, sessions, ...opened };
}

/** Real jobs and watches. `woken` gets each delivery, so also a report to the coordinator. */
async function setupJobs(deliver?: ConstructorParameters<typeof GitHubWatches>[0]["deliver"]) {
	const root = await mkdtemp(join(tmpdir(), "projects-jobs-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const woken: string[] = [];
	const services = new ServiceManager({
		stateDir: root,
		portSweepMs: 0,
		onJobFinished: (id) => watches.pollJobSoon(id),
	});
	cleanups.push(() => services.stopAll());
	const watches = new GitHubWatches({
		path: join(root, "watches.json"),
		intervalMs: 5,
		poll: async (target) =>
			target.kind === "job" ? services.pollJob(target.serviceId) : { status: "pending" },
		deliver:
			deliver ??
			(async (id) => {
				woken.push(id);
				return "settled";
			}),
		changed: (id) => projects.refresh(id),
	});
	cleanups.push(() => watches.stop());
	const opened = await setup({
		watches,
		stopJob: (id, actor) => services.stop(id, actor),
		runsOnPc: (id) => services.get(id)?.pc !== undefined,
	});
	const { projects, sessions } = opened;
	await watches.start();
	return { ...opened, root, woken, services, watches, projects, sessions };
}

function archiving(
	projects: Projects,
	sessions: Sessions,
	cleanup: (sessionId: string) => unknown,
): DispatchContext {
	return {
		projects,
		store: { find: async () => ({ cwd: "/checkout" }) },
		preferences: {
			setSessionArchived: async (sessionId: string) => sessions.archived.push(sessionId) > 0,
		},
		hub: { broadcastGlobalEvent() {} },
		supervisor: {
			liveSessions: () => [],
			cleanupArchivedWorkspace: async (sessionId: string) => cleanup(sessionId),
		},
	} as unknown as DispatchContext;
}

const start = (projects: Projects, title: string) =>
	projects.startThread("p", { title, prompt: `do ${title}` });

test("starts three threads at once and the fourth when one of them comes to rest", async () => {
	const { sessions, projects } = await setup();
	for (const title of ["a", "b", "c", "d", "e"]) await start(projects, title);
	await until(() => sessions.prompts.length === 3);
	await Bun.sleep(30);
	expect(sessions.prompts).toHaveLength(3);
	expect((await projects.threads("p")).map(({ state }) => state)).toEqual([
		"working",
		"working",
		"working",
		"queued",
		"queued",
	]);

	sessions.finish("s2", "b is done");
	await until(() => sessions.prompts.length === 4);
	expect(sessions.prompts[3]).toEndWith("do d");
	expect(sessions.reports).toEqual([{ title: "b", status: "passed", detail: "b is done" }]);
});

test("a follow-up starts a finished thread again and reaches a working one directly", async () => {
	const { sessions, projects } = await setup();
	const { id } = await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	await projects.messageThread("p", id, "also this");
	expect(sessions.prompts).toEqual(["s1: do a", "steer s1: also this"]);

	sessions.finish("s1", "first");
	await until(() => sessions.reports.length === 1);
	await projects.messageThread("p", id, "one more");
	await until(() => sessions.prompts.length === 3);
	sessions.finish("s1", "second");
	await until(() => sessions.reports.length === 2);
	expect(sessions.prompts[2]).toBe("s1: one more");
	expect(sessions.reports[1]?.detail).toBe("second");
});

test("waits for helpers, watches and retries before it reports, and reports once", async () => {
	const { sessions, projects } = await setup();
	await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	const watch = { id: "w", label: "CI", status: "pending", createdAt: 1 } as GitHubWatch;
	sessions.watches.set("s1", [watch]);
	sessions.background.add("s1");
	sessions.finish("s1", "waiting for CI");
	await Bun.sleep(40);
	sessions.background.delete("s1");
	sessions.emit("s1", { type: "state" });
	await until(() => sessions.threads[0]?.waitsFor === "CI");
	await Bun.sleep(40);
	expect(sessions.reports).toEqual([]);
	const [waiting] = await projects.threads("p");
	expect(waiting).toMatchObject({ state: "working", waitsFor: "CI" });
	expect(waiting).not.toHaveProperty("detail");
	await expect(projects.archiveThread("p", waiting?.id ?? "")).rejects.toThrow("waits for CI");

	sessions.watches.set("s1", [{ ...watch, status: "passed", delivery: "started" }]);
	sessions.begin("s1");
	expect((await projects.threads("p"))[0]).not.toHaveProperty("waitsFor");
	sessions.finish("s1", "CI passed");
	projects.refresh("s1");
	await until(() => sessions.reports.length === 1);
	projects.refresh("s1");
	await Bun.sleep(40);
	expect(sessions.reports).toEqual([{ title: "a", status: "passed", detail: "CI passed" }]);
});

test.each(["stopped", "archived"])(
	"a waiting thread that is %s takes its job along and stays quiet",
	async (end) => {
		const { root, woken, services, watches, sessions, projects } = await setupJobs();
		const { id } = await start(projects, "a");
		await until(() => sessions.prompts.length === 1);
		const wait = async (sessionId: string) => {
			const input = { sessionId, boundCwd: root, cwd: root, command: "sleep 60" };
			const job = await services.start({ ...input, name: "baseline", jobTimeoutMs: 60_000 });
			await watches.register(sessionId, {
				label: "baseline",
				target: { kind: "job", serviceId: job.id, command: input.command },
			});
			await watches.register(sessionId, {
				label: "deploy",
				target: { kind: "command", command: "false", cwd: root, everyMs: 5, timeoutMs: 60_000 },
			});
			return { job: job.id, web: (await services.start({ ...input, name: "web" })).id };
		};
		const own = await wait("s1");
		const ordinary = await wait("elsewhere");
		sessions.finish("s1", "the baseline is running");
		await until(async () => (await projects.threads("p"))[0]?.waitsFor === "baseline, deploy");
		await services.start({
			sessionId: "serving",
			boundCwd: root,
			cwd: root,
			command: "sleep 60",
			name: "web",
		});
		expect(await watches.awaitingSessionIds()).toEqual(["s1", "elsewhere"]);

		let jobAtCleanup: string | undefined;
		const ctx = archiving(projects, sessions, () => {
			jobAtCleanup ??= services.get(own.job)?.status;
		});
		if (end === "stopped") await projects.stopThread("p", id);
		else {
			await setSessionArchived("s1", true, ctx);
			expect(jobAtCleanup).toBe("stopped");
			await setSessionArchived("elsewhere", true, ctx);
		}

		expect(services.get(own.job)).toMatchObject({
			status: "stopped",
			stoppedBy: end === "stopped" ? { by: "session", sessionId: "coordinator" } : { by: "user" },
		});
		expect((await watches.list("s1")).map(({ status }) => status)).toEqual(["stopped", "stopped"]);
		expect((await watches.list("elsewhere")).map(({ status }) => status)).toEqual([
			"pending",
			"pending",
		]);
		expect(await watches.awaitingSessionIds()).toEqual(["elsewhere"]);
		for (const kept of [own.web, ordinary.job, ordinary.web])
			expect(services.get(kept)?.finishedAt).toBeUndefined();
		await Bun.sleep(60);
		expect(woken).toEqual([]);
		sessions.archived.length = 0;
		expect(await projects.threads("p")).toMatchObject([{ id, state: "idle" }]);
	},
);

test.each(["stopped", "archived"])(
	"a thread that is %s in mid-turn leaves no turn and no job that it was starting",
	async (end) => {
		const { root, woken, services, watches, sessions, projects } = await setupJobs();
		const { id } = await start(projects, "a");
		await until(() => sessions.busy.has("s1"));
		sessions.begin("elsewhere");

		const control = new AbortController();
		const startJob = serviceToolsFor(services, { sessionId: "s1", cwd: root, watches }).find(
			({ name }) => name === "start_job",
		);
		const startService = services.start.bind(services);
		const spawned = Promise.withResolvers<string>();
		const returned = Promise.withResolvers<void>();
		services.start = async (input) => {
			const job = await startService(input);
			spawned.resolve(job.id);
			await returned.promise;
			return job;
		};
		sessions.onAbort = () => {
			control.abort();
			returned.resolve();
		};
		const call = Promise.resolve(
			startJob?.execute({ name: "baseline", command: "sleep 60" }, control.signal),
		).catch((error: Error) => error.name);
		const job = await spawned.promise;

		const busyAtCleanup: boolean[] = [];
		const ctx = archiving(projects, sessions, (sessionId) =>
			busyAtCleanup.push(sessions.supervisor.isBusy(sessionId)),
		);
		if (end === "stopped") await projects.stopThread("p", id);
		else {
			await setSessionArchived("s1", true, ctx);
			await setSessionArchived("elsewhere", true, ctx);
			expect(busyAtCleanup).toEqual([false, true]);
		}

		expect(await call).toBe("AbortError");
		expect(services.get(job)?.status).toBe("stopped");
		expect(await watches.list("s1")).toEqual([]);
		expect([...sessions.busy]).toEqual(["elsewhere"]);
		await Bun.sleep(60);
		expect(woken).toEqual([]);
	},
);

test("a turn that was only being started is stopped once it has begun", async () => {
	const { sessions, projects } = await setup();
	const accepted = Promise.withResolvers<void>();
	sessions.accepted = accepted.promise;
	const { id } = await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	const stopping = projects.stopThread("p", id);
	await Bun.sleep(5);
	accepted.resolve();
	await stopping;
	expect([...sessions.busy]).toEqual([]);
	await Bun.sleep(40);
	expect(sessions.reports).toEqual([]);
});

test("a prompt that fails because its thread was stopped is not reported", async () => {
	const { sessions, projects } = await setup();
	const accepted = Promise.withResolvers<void>();
	sessions.accepted = accepted.promise;
	const { id } = await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	const stopping = projects.stopThread("p", id);
	accepted.reject(new Error("the agent host stopped answering"));
	await stopping;
	await Bun.sleep(40);
	expect(sessions.reports).toEqual([]);
	expect(await projects.threads("p")).toMatchObject([{ id, state: "idle" }]);
});

test("a result that was handed to a stopped turn is not sent again", async () => {
	let sent = 0;
	const { sessions, projects, watches } = await setupJobs(async () => {
		sent += 1;
		return "started";
	});
	const { id } = await start(projects, "a");
	await until(() => sessions.busy.has("s1"));
	await watches.register("s1", {
		label: "gone",
		target: { kind: "job", serviceId: "gone", command: "true" },
	});
	await until(async () => (await watches.list("s1"))[0]?.delivery === "started");
	await projects.stopThread("p", id);
	const before = sent;
	await Bun.sleep(60);
	expect(sent).toBe(before);

	let aborts = 0;
	sessions.onAbort = () => {
		aborts += 1;
	};
	await projects.stopThread("p", id);
	expect(aborts).toBe(1);
});

test("an abort that fails still ends what the thread waits for, and archiving does not wait for a slow one", async () => {
	const cancelled: string[] = [];
	const watch = { id: "w", label: "CI", status: "pending", createdAt: 1 } as GitHubWatch;
	const { sessions, projects } = await setup({
		watches: {
			list: async () => (cancelled.length ? [] : [watch]),
			report: async (_id, { detail }) => {
				throw new Error(`reported ${detail}`);
			},
			cancel: async (_session, id) => void cancelled.push(id),
		},
	});
	await start(projects, "a");
	await until(() => sessions.busy.has("s1"));
	const abort = Promise.withResolvers<void>();
	sessions.onAbort = () => abort.promise;
	let cleaned = false;
	const ctx = archiving(projects, sessions, () => {
		cleaned = true;
	});
	const sleep = Bun.sleep;
	const waited = spyOn(Bun, "sleep").mockImplementation((ms) => sleep(Number(ms) / 100));
	try {
		await setSessionArchived("s1", true, ctx);
	} finally {
		waited.mockRestore();
	}
	expect(cleaned).toBe(false);
	abort.reject(new Error("the agent host did not answer"));
	await until(() => cleaned);
	expect(cancelled).toEqual(["w"]);
	// The turn that could not be stopped ends by itself.
	sessions.finish("s1", "done after all");
	await Bun.sleep(40);
});

test("a job that has ended is not stopped again when its result was still to be delivered", async () => {
	const cancelled: string[] = [];
	const ended = { id: "j", label: "baseline", status: "passed", delivery: "queued", createdAt: 1 };
	const { sessions, projects } = await setup({
		watches: {
			list: async () => [{ ...ended, job: true } as GitHubWatch],
			report: async () => {},
			cancel: async (_session, id) => void cancelled.push(id),
		},
		stopJob: async (id) => {
			throw new Error(`no service with id ${id}`);
		},
	});
	const { id } = await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	sessions.finish("s1", "waiting");
	await projects.stopThread("p", id);
	expect(cancelled).toEqual(["j"]);
});

test("a stopped turn is not reported, a failed one is and needs the user", async () => {
	const { sessions, projects } = await setup();
	const { id } = await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	await projects.stopThread("p", id);
	await Bun.sleep(40);
	expect(sessions.reports).toEqual([]);

	await projects.messageThread("p", id, "again");
	await until(() => sessions.prompts.length === 2);
	sessions.finish("s1", "", { stopReason: "error", errorMessage: "overloaded" } as never);
	await until(() => sessions.reports.length === 1);
	expect(sessions.reports[0]).toMatchObject({ status: "failed", detail: "overloaded" });
	expect((await projects.threads("p"))[0]).toMatchObject({
		state: "waiting",
		detail: "overloaded",
	});
});

test("a thread that cannot start is reported, and a message tries it again", async () => {
	const { sessions, projects } = await setup();
	sessions.failCreate = new MicaError("invalid_request", "no such branch");
	const { id } = await start(projects, "a");
	await until(() => sessions.reports.length === 1);
	expect(sessions.reports[0]).toMatchObject({ status: "failed", detail: "no such branch" });
	sessions.failCreate = undefined;
	await projects.messageThread("p", id, "use main");
	await until(() => sessions.prompts.length === 1);
	expect(sessions.prompts).toEqual(["s1: do a\n\nuse main"]);
});

test("a restart keeps queued threads and unsent reports", async () => {
	const { root, sessions, projects } = await setup();
	for (const title of ["a", "b", "c", "d"]) await start(projects, title);
	await until(() => sessions.prompts.length === 3);
	await projects.stop();
	sessions.finish("s1", "finished during the restart");
	sessions.busy.clear();
	expect(sessions.reports).toEqual([]);

	const restarted = await open(root, sessions);
	await restarted.projects.start(Promise.resolve());
	await until(() => sessions.prompts.length === 4 && sessions.reports.length > 0);
	expect(sessions.prompts[3]).toEndWith("do d");
	expect(sessions.reports).toContainEqual({
		title: "a",
		status: "passed",
		detail: "finished during the restart",
	});
});

test("an archived thread leaves the project and comes back when it is restored", async () => {
	const { sessions, projects } = await setup();
	const { id } = await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	await expect(projects.archiveThread("p", id)).rejects.toThrow("Stop it first");
	sessions.finish("s1", "done");
	await until(() => sessions.reports.length === 1);
	await projects.archiveThread("p", id);
	expect(await projects.threads("p")).toEqual([]);
	expect(await projects.list()).toMatchObject([{ threads: [], archivedThreads: { [id]: "s1" } }]);
	await expect(projects.messageThread("p", id, "more")).rejects.toThrow("No thread");
	sessions.archived.length = 0;
	expect(await projects.threads("p")).toMatchObject([{ id, state: "idle" }]);
});

test("only takes repositories and files that belong to the project", async () => {
	const { projects, store } = await setup();
	await expect(
		projects.startThread("p", { title: "a", prompt: "a", repository: "/elsewhere" }),
	).rejects.toThrow("/repo, /other");
	const uploaded = join(projects.uploadDir("p"), "notes.md");
	await Bun.write(uploaded, "x");
	await expect(projects.deleteFile("p", join(store.dir("p"), "project.json"))).rejects.toThrow();
	expect((await projects.files("p")).uploads).toMatchObject([{ name: "notes.md" }]);
	await projects.deleteFile("p", uploaded);
	expect((await projects.files("p")).uploads).toEqual([]);

	const outside = await mkdtemp(join(tmpdir(), "outside-"));
	cleanups.push(() => rm(outside, { recursive: true, force: true }));
	await Bun.write(join(outside, "keep.md"), "x");
	await symlink(outside, join(projects.uploadDir("p"), "link"));
	expect((await projects.files("p")).uploads).toEqual([]);
	await expect(
		projects.deleteFile("p", join(projects.uploadDir("p"), "link", "keep.md")),
	).rejects.toThrow();
});

test("a thread stopped or deleted while it is being made ready is never prompted", async () => {
	for (const end of ["stop", "delete"]) {
		const { sessions, projects } = await setup();
		const ready = Promise.withResolvers<void>();
		sessions.ready = ready.promise;
		const { id } = await start(projects, "a");
		await until(async () => sessions.preparing);
		// A stop waits for the preparation, so it can only be awaited once that may go on.
		const stopping = end === "stop" ? projects.stopThread("p", id) : undefined;
		if (!stopping) await projects.remove("p");
		ready.resolve();
		await stopping;
		await Bun.sleep(30);
		expect(sessions.prompts).toEqual([]);
		expect(sessions.reports).toEqual([]);
	}
});

test("an artifact made by the coordinator is published with the project", async () => {
	const { sessions, artifacts } = await setup();
	const { manifest } = await artifacts.create("p", {
		title: "Mockup",
		type: "html",
		variations: [{ name: "One", source: "x" }],
	});
	sessions.emit("coordinator", { type: "tool.end", toolName: "artifact" });
	await until(() => sessions.published.at(-1)?.artifacts.length === 1);
	expect(sessions.published.at(-1)?.artifacts).toEqual([manifest]);
});

const moved = { id: "moved", experience: "chat" as const, cwd: "" };

async function setupChats() {
	const opened = await setup();
	const { projects, artifacts } = opened;
	const { id } = await projects.createChatProject({ name: "Japan", instructions: "" });
	const make = async (sessionId: string) => {
		const { manifest } = await artifacts.create(projects.artifactOwner(sessionId), {
			sessionId,
			title: sessionId,
			type: "html",
			variations: [{ name: "One", source: "x" }],
		});
		return manifest;
	};
	const sessionIds = async () =>
		(await projects.list()).flatMap((project) =>
			project.experience === "chat" ? project.sessionIds : [],
		);
	return { ...opened, id, make, sessionIds };
}

test("a chat takes the artifacts it made into a project and out of it again", async () => {
	const { sessions, projects, artifacts, id, make, sessionIds } = await setupChats();
	const { sessionId } = await projects.createChat(id);
	const own = await make(sessionId);
	const brought = await make("moved");
	expect(projects.contextFor(sessionId)?.role).toBe("chat");
	expect(projects.contextFor("moved")).toBeUndefined();

	await projects.setSessionProject(moved, id);
	expect(projects.contextFor("moved")?.id).toBe(id);
	expect(sessions.detached).toEqual(["moved"]);
	expect(await sessionIds()).toEqual([sessionId, "moved"]);
	expect(new Set(await artifacts.list(id))).toEqual(new Set([own, brought]));
	expect(await artifacts.list("moved")).toEqual([]);

	await projects.setSessionProject(moved, null);
	expect(await sessionIds()).toEqual([sessionId]);
	expect(await artifacts.list(id)).toEqual([own]);
	expect(await artifacts.list("moved")).toEqual([brought]);
});

test("a chat that is working stays where it is", async () => {
	const { sessions, projects, id, sessionIds } = await setupChats();
	sessions.busy.add("moved");
	await expect(projects.setSessionProject(moved, id)).rejects.toThrow("This chat is working");
	expect(await sessionIds()).toEqual([]);
});

test("a project with a working chat is not deleted", async () => {
	const { sessions, projects, artifacts, id, make, sessionIds } = await setupChats();
	const { sessionId } = await projects.createChat(id);
	const made = await make(sessionId);
	sessions.busy.add(sessionId);
	await expect(projects.remove(id)).rejects.toThrow("A chat in this project is working");
	expect(await sessionIds()).toEqual([sessionId]);
	expect(await artifacts.list(id)).toEqual([made]);
});

test("a project deleted while a chat moves into it returns that chat's artifacts", async () => {
	const { projects, artifacts, id, make } = await setupChats();
	const made = await make("moved");
	await Promise.all([projects.setSessionProject(moved, id), projects.remove(id)]);
	expect(projects.contextFor("moved")).toBeUndefined();
	expect(await artifacts.list("moved")).toEqual([made]);
});

test("an artifact deleted while its chat moves into a project is gone from both", async () => {
	const { projects, artifacts, id, make } = await setupChats();
	const made = await make("moved");
	const kept = await make("moved");
	await Promise.all([
		projects.setSessionProject(moved, id),
		projects.deleteArtifact("moved", made.id),
	]);
	expect(await artifacts.list("moved")).toEqual([]);
	expect((await artifacts.list(id)).map((artifact) => artifact.id)).toEqual([kept.id]);
});

test("an artifact whose links cannot be cleaned up is still reported as removed", async () => {
	const warnings: unknown[] = [];
	const events: unknown[] = [];
	const { projects, artifacts } = await setup({
		artifactShares: {
			forgetArtifact: async () => {
				throw new Error("disk full");
			},
			forgetSession: async () => {},
			move: async () => {},
		},
		warn: (_message, error) => void warnings.push(error),
		publish: (event) => void events.push(event),
	});
	const { manifest } = await artifacts.create("p", {
		title: "Mockup",
		type: "html",
		variations: [{ name: "One", source: "x" }],
	});
	await projects.deleteArtifact("coordinator", manifest.id);
	expect(await artifacts.list("p")).toEqual([]);
	expect(warnings).toEqual([new Error("disk full")]);
	expect(events).toContainEqual({
		type: "artifact.removed",
		ownerId: "p",
		artifactId: manifest.id,
	});
});

const own = { id: "own", cwd: "/repo/.worktrees/totals", repoRoot: "/repo", title: "Fix totals" };

test("chats and Code sessions do not mix", async () => {
	const { projects, id } = await setupChats();
	await expect(projects.setSessionProject(moved, "p")).rejects.toThrow("takes no chats");
	await expect(projects.setSessionProject(own, id)).rejects.toThrow("takes no Code sessions");
	await expect(projects.startThread(id, { title: "a", prompt: "a" })).rejects.toThrow("no threads");
});

test("a session added to a project reports on what it was sent, not on what the user does there", async () => {
	const { sessions, projects } = await setup();
	await projects.setSessionProject(own, "p");
	expect(projects.contextFor("own")?.role).toBe("added");
	expect(sessions.detached).toEqual(["own"]);
	const [thread] = await projects.threads("p");
	expect(thread).toMatchObject({ title: "Fix totals", repoRoot: "/repo", added: true });
	const id = thread?.id ?? "";

	sessions.begin("own");
	sessions.finish("own", "for the user");
	await Bun.sleep(40);
	expect(sessions.reports).toEqual([]);

	await projects.messageThread("p", id, "round up");
	await until(() => sessions.prompts.includes("own: round up"));
	sessions.finish("own", "rounded");
	await until(() => sessions.reports.length === 1);

	sessions.begin("own");
	await projects.messageThread("p", id, "and test it");
	sessions.finish("own", "tested");
	await until(() => sessions.reports.length === 2);
	sessions.begin("own");
	sessions.finish("own", "for the user");
	await Bun.sleep(40);
	expect(sessions.reports.map(({ detail }) => detail)).toEqual(["rounded", "tested"]);
});

test("only what the user added can leave a Code project, and only they archive it", async () => {
	const { sessions, projects } = await setup();
	await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	sessions.finish("s1", "done");
	await until(() => sessions.reports.length === 1);
	for (const id of ["coordinator", "s1"])
		await expect(projects.setSessionProject({ id, cwd: "/repo" }, null)).rejects.toThrow(
			"stay in it",
		);

	sessions.archived.push("own");
	await expect(projects.setSessionProject(own, "p")).rejects.toThrow("Restore this session");
	sessions.archived.length = 0;
	await projects.setSessionProject(own, "p");
	const id = (await projects.threads("p")).find((thread) => thread.added)?.id ?? "";
	await expect(projects.archiveThread("p", id)).rejects.toThrow("only they archive it");

	await projects.setSessionProject(own, null);
	expect(projects.contextFor("own")).toBeUndefined();
	expect(await projects.threads("p")).toMatchObject([{ sessionId: "s1" }]);
});

test("a session on a PC keeps the access its job runs under until that has ended", async () => {
	const { sessions, projects, pc, service, access } = await setupPc();
	const onPc = { ...own, target: pc.folder("C:\\app") };
	const job = { id: "j", label: "build", job: true, createdAt: 1 } as const;
	sessions.watches.set("own", [{ ...job, status: "pending" }]);
	await expect(projects.setSessionProject(onPc, "p")).rejects.toThrow("This chat is working");
	sessions.watches.set("own", [{ ...job, status: "passed" }]);
	await projects.setSessionProject(onPc, "p");

	sessions.watches.set("own", [{ ...job, status: "pending" }]);
	await until(async () => (await projects.threads("p"))[0]?.waitsFor === "build");
	expect((await projects.threads("p"))[0]?.state).toBe("working");
	await expect(projects.setSessionProject(onPc, null)).rejects.toThrow("This chat is working");
	await until(() => access() === "granted");
	projects.setPcAccess("p", pc.host.deviceId, false);
	expect(service.access(projects.pcSubject("own", onPc.target)?.id ?? "")).toBe("ended");
});

test("a session keeps work that is still queued for it from being lost in a move", async () => {
	const { sessions, projects } = await setup();
	await projects.setSessionProject(own, "p");
	const [added] = await projects.threads("p");
	for (const title of ["a", "b", "c"]) await start(projects, title);
	await until(() => sessions.prompts.length === 3);
	await projects.messageThread("p", added?.id ?? "", "round up");
	await expect(projects.setSessionProject(own, null)).rejects.toThrow("This chat is working");
});

test("an added session leaves once it has reported, also when its work could not be delivered", async () => {
	const { sessions, projects } = await setup();
	await projects.setSessionProject(own, "p");
	const id = (await projects.threads("p"))[0]?.id ?? "";
	sessions.watches.set("own", [{ id: "w", label: "CI", status: "pending" } as GitHubWatch]);
	await projects.messageThread("p", id, "round up");
	await until(() => sessions.prompts.length === 1);
	sessions.finish("own", "waiting for CI");
	await Bun.sleep(40);
	await expect(projects.setSessionProject(own, null)).rejects.toThrow("This chat is working");

	sessions.watches.clear();
	projects.refresh("own");
	await until(() => sessions.reports.length === 1);
	sessions.accepted = Promise.reject(new Error("its checkout is gone"));
	sessions.accepted.catch(() => {});
	await projects.messageThread("p", id, "and test it");
	await until(() => sessions.reports.length === 2);
	await until(() => !sessions.supervisor.isBusy("own"));

	const leaving = projects.setSessionProject(own, null);
	await expect(projects.messageThread("p", id, "too late")).rejects.toThrow("No thread");
	await leaving;
	expect(projects.contextFor("own")).toBeUndefined();
});

test("a deletion that is refused halfway leaves the other threads their work", async () => {
	let onFind = () => {};
	const { sessions, projects } = await setup({
		sessions: {
			find: async (id: string) => {
				onFind();
				return { ...own, id, path: id };
			},
			readHistoryPage: async () => ({ messages: [] }),
		} as never,
	});
	await projects.setSessionProject(own, "p");
	for (const title of ["a", "b", "c", "d"]) await start(projects, title);
	await until(() => sessions.prompts.length === 3);
	onFind = () => sessions.busy.add("own");
	await expect(projects.remove("p")).rejects.toThrow("This chat is working");

	sessions.busy.delete("own");
	onFind = () => {};
	sessions.finish("s1", "done");
	await until(() => sessions.prompts.length === 4);
	expect(sessions.prompts[3]).toEndWith("do d");
});

test("an added session takes along what it made before a plan gave it another id", async () => {
	const { store, projects, artifacts, make } = await setupChats();
	await store.prepareDir("q");
	await store.add({
		...(store.get("p") as CodeProjectRecord),
		id: "q",
		coordinatorSessionId: "c",
		threads: [],
	});
	const before = await make("own");
	await projects.setSessionProject(own, "p");
	expect(await artifacts.list("p")).toEqual([before]);
	projects.rekeySession("own", "execution");
	const after = await make("execution");
	const made = new Set([before.id, after.id]);
	const listed = async () => new Set((await artifacts.list("execution")).map(({ id }) => id));

	await projects.setSessionProject({ ...own, id: "execution" }, "q");
	expect(await artifacts.list("p")).toEqual([]);
	await projects.remove("q");
	expect(await listed()).toEqual(made);
});

test("a report names the checkout the thread is in now", async () => {
	const checkouts: unknown[] = [];
	const { sessions, projects } = await setup({
		sessions: {
			find: async (id: string) => ({ id, path: id, cwd: "/switched" }),
			readHistoryPage: async () => ({ messages: [] }),
		} as never,
		watches: {
			list: async () => [],
			report: async (_id, { thread }) => void checkouts.push(thread.checkout),
			cancel: async () => undefined,
		},
	});
	await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	sessions.finish("s1", "done");
	await until(() => checkouts.length === 1);
	expect(checkouts).toEqual(["/switched"]);
});

test("a deleted chat leaves its artifacts in the project, a deleted project returns them", async () => {
	const { projects, artifacts, id, make, sessionIds } = await setupChats();
	const { sessionId: gone } = await projects.createChat(id);
	const { sessionId: kept } = await projects.createChat(id);
	const [left, returned] = [await make(gone), await make(kept)];
	await projects.forgetSession(gone);
	expect(await sessionIds()).toEqual([kept]);
	expect(new Set(await artifacts.list(id))).toEqual(new Set([left, returned]));

	await projects.remove(id);
	expect(await artifacts.list(kept)).toEqual([returned]);
	expect(projects.contextFor(kept)).toBeUndefined();
});

test("a chat project keeps its name when a chat in it is renamed, also after a restart", async () => {
	const { root, sessions, projects, id } = await setupChats();
	const { sessionId } = await projects.createChat(id);
	await projects.update(id, { name: "Japan 2027" });
	await projects.noteRename(sessionId, "Hotels");
	await projects.stop();
	const restarted = await open(root, sessions);
	expect(await restarted.projects.list()).toMatchObject([
		{ id, experience: "chat", name: "Japan 2027", sessionIds: [sessionId] },
		{ id: "p", name: "Billing" },
	]);
});

/** The project with a repository and a folder without git, both on a PC whose app is open. */
async function setupPc(
	answer: boolean | Promise<boolean> = true,
	options?: Partial<ProjectsOptions>,
) {
	const pc = new PcFixture(await mkdtemp(join(tmpdir(), "projects-pc-")));
	cleanups.push(() => rm(pc.drive, { recursive: true, force: true }));
	const [app, notes] = [pc.folder("C:\\app"), pc.folder("C:\\notes")];
	for (const { cwd } of [app, notes]) await mkdir(pc.path(cwd));
	const git = ["git", "-C", pc.path(app.cwd), "-c", "user.name=t", "-c", "user.email=t@t"];
	Bun.spawnSync([...git, "init", "-q", "-b", "main"]);
	Bun.spawnSync([...git, "commit", "-q", "--allow-empty", "-m", "first"]);
	const service = new PcAccessService((event) => {
		if (event.type === "pc.hosts.changed") opened.projects.pcsChanged(event.hosts);
		else opened.projects.pcAccessChanged(event.sessionId, event.access);
	});
	const opened = await setup({ pc: service, ...options });
	const connect = () => pc.connect(service, (id) => opened.projects.pcOfSubject(id));
	const disconnect = connect();
	pc.answer = answer;
	await opened.projects.update("p", { repositories: [app, notes] });
	const access = () => service.access(projectPcKey("p", pc.host.deviceId));
	return { ...opened, pc, service, connect, disconnect, access, app, notes };
}

test("a thread on a PC starts once the user approves it there, in a worktree that is gone while it is archived", async () => {
	const approval = Promise.withResolvers<boolean>();
	const { sessions, projects, pc, app } = await setupPc(approval.promise);
	const thread = await start(projects, "a");
	expect(thread).toMatchObject({ state: "waiting", detail: "Approve access on DESK" });
	approval.resolve(true);
	await until(() => sessions.prompts.length === 1);
	expect(pc.asked).toEqual(["Billing"]);
	expect(sessions.targets).toEqual(["C:\\app\\.worktrees\\a"]);
	const worktree = pc.path("C:\\app\\.worktrees\\a");
	expect(existsSync(worktree)).toBe(true);

	sessions.finish("s1", "done");
	await until(() => sessions.reports.length === 1);
	await projects.archiveThread("p", thread.id);
	// A fork of its conversation works in the same worktree.
	sessions.workspaceUser = "another conversation uses it";
	projects.tidyThread("s1");
	await until(() => sessions.askedForUser.length === 1);
	await Bun.sleep(30);
	expect(sessions.askedForUser).toEqual(["C:\\app\\.worktrees\\a"]);
	expect(existsSync(worktree)).toBe(true);
	sessions.workspaceUser = undefined;
	projects.tidyThread("s1");
	await until(() => !existsSync(worktree));

	Bun.spawnSync(["git", "-C", pc.path(app.cwd), "branch", "-D", "a"]);
	await start(projects, "a");
	await until(() => sessions.targets.length === 2);
	expect(sessions.targets[1]).toBe("C:\\app\\.worktrees\\a-2");
	sessions.archived.length = 0;
	await projects.restorePcWorktree(pc.folder("c:\\app\\.worktrees\\a"), pc.run);
	expect(existsSync(worktree)).toBe(true);
});

test("threads in a folder without git work in the folder itself, one after the other", async () => {
	const { sessions, projects } = await setupPc();
	const repository = "C:\\notes on DESK";
	await projects.startThread("p", { title: "a", prompt: "do a", repository });
	await until(() => sessions.prompts.length === 1);
	await projects.startThread("p", { title: "b", prompt: "do b", repository });
	await until(() => sessions.threads[1]?.detail === "a works in this folder");
	expect(sessions.threads[1]?.state).toBe("queued");
	sessions.finish("s1", "done");
	await until(() => sessions.prompts.length === 2);
	expect(sessions.targets).toEqual(["C:\\notes", "C:\\notes"]);
});

test("a PC that was away is asked again for a waiting thread, and after a refusal only when the user goes on", async () => {
	const { sessions, projects, pc, connect, disconnect } = await setupPc();
	await until(() => pc.grants.length === 1);
	disconnect();
	expect(await start(projects, "a")).toMatchObject({
		state: "queued",
		detail: "DESK is not connected",
	});
	// Its app was closed, which forgets the approval.
	pc.grants.length = 0;
	pc.answer = false;
	const close = connect();
	await until(() => sessions.threads[0]?.detail === "Access to DESK was denied");
	close();
	connect();
	await Bun.sleep(30);
	expect(pc.asked).toHaveLength(2);

	pc.answer = true;
	projects.notePrompt("coordinator");
	await until(() => sessions.prompts.length === 1);
	expect(pc.asked).toHaveLength(3);
});

test("a project gives up a PC with its last folder or thread there", async () => {
	const { sessions, projects, pc, service, access, app } = await setupPc();
	await until(() => access() === "granted");
	const looks = () =>
		coordinatorToolsFor(projects, "p", service).find(({ name }) => name === "powershell");
	const look = async (folder: string) =>
		looks()?.execute(
			{ folder, command: "& git -C 'C:\\app' 'branch'" },
			new AbortController().signal,
		);
	expect(await look("C:\\app on DESK")).toMatchObject({
		output: expect.stringContaining("main"),
		isError: false,
	});
	await expect(look("C:\\")).rejects.toThrow("C:\\app on DESK, C:\\notes on DESK");

	await projects.update("p", { repositories: [pc.path(app.cwd)] });
	expect(access()).toBe("ended");
	expect(looks()).toBeUndefined();

	const session = { ...own, target: app };
	await projects.setSessionProject(session, "p");
	const [added] = await projects.threads("p");
	expect(added).toMatchObject({ target: app, added: true });
	projects.notePrompt("own");
	await projects.messageThread("p", added?.id ?? "", "round up");
	await until(() => sessions.prompts.length === 1);
	expect(access()).toBe("granted");
	expect(projects.pcSubject("own", app)).toMatchObject({ title: "Billing", project: true });
	sessions.finish("own", "done");
	await until(() => sessions.reports.length === 1);
	await projects.setSessionProject(session, null);
	await until(() => access() === "ended");
	expect(projects.pcSubject("own", app)).toBeUndefined();
});

test("a thread's work folder on another PC is outside the repository and goes with the thread", async () => {
	const { sessions, store, projects, pc, access, app, notes, connect, disconnect } =
		await setupPc();
	await until(() => access() === "granted");
	const sub = pc.folder("C:\\app\\packages\\ui");
	const workFolders = () => (store.get("p") as CodeProjectRecord).workFolders ?? [];
	await projects.setSessionProject(own, "p");
	const [first, second] = await Promise.all([
		projects.workFolder("own", sub, pc.run),
		projects.workFolder("own", sub, pc.run),
	]);
	expect(first).toMatch(/^C:\\\.mica-threads\\[^\\]+$/u);
	expect(second).toBe(first);
	expect(workFolders()).toHaveLength(1);
	expect(await readFile(pc.path("C:\\.mica-threads\\.gitignore"), "utf8")).toBe("*\n");
	expect(await readFile(join(pc.path(first), "mica-thread.txt"), "utf8")).toContain('"Billing"');
	expect(
		Bun.spawnSync(["git", "-C", pc.path(app.cwd), "status", "--porcelain"]).stdout.toString(),
	).toBe("");

	const machine = (name: string) => projects.machine("own", undefined, name);
	expect(machine(" desk ")).toMatchObject({ deviceId: pc.host.deviceId });
	expect(machine("server")).toBeUndefined();
	expect(() => machine("LAPTOP")).toThrow("server, DESK");

	// Something in it is still running, and later the PC is away.
	pc.inUse = true;
	sessions.archived.push("own");
	await expect(projects.workFolder("own", app, pc.run)).rejects.toThrow("not in the project");
	disconnect();
	projects.tidyThread("own");
	await Bun.sleep(30);
	expect(existsSync(pc.path(first))).toBe(true);
	expect(workFolders()).toHaveLength(1);
	pc.inUse = false;
	connect();
	await until(() => workFolders().length === 0);
	expect(existsSync(pc.path(first))).toBe(false);

	// A folder without git holds the work folders itself.
	sessions.archived.length = 0;
	expect(await projects.workFolder("own", notes, pc.run)).toStartWith("C:\\notes\\.mica-threads\\");
	await projects.update("p", { repositories: [pc.path(app.cwd)] });
	expect(() => projects.otherPcSubject("own", notes)).toThrow("no folder on DESK any more");
	expect(() => machine("DESK")).toThrow("Use one of: server");
});

test("deleting a project removes its work folders where it can, then ends the access", async () => {
	for (const away of [false, true]) {
		const warnings: unknown[] = [];
		const { projects, pc, service, access, app, disconnect } = await setupPc(true, {
			// Moving the chat out of the project tries once while the job still runs.
			warn: (message, detail) => void (message.includes("deleted") && warnings.push(detail)),
		});
		await until(() => access() === "granted");
		await projects.setSessionProject(own, "p");
		const folder = await projects.workFolder("own", app, pc.run);
		const job = pc.runUntilCancelled(service, projects.otherPcSubject("own", app), app);
		if (away) disconnect();
		await projects.remove("p");
		if (!away) expect(await job).toEqual({ status: "cancelled" });
		await until(() => (away ? warnings.length > 0 : access() === "ended"));
		expect(existsSync(pc.path(folder))).toBe(away);
		expect(warnings).toEqual(away ? [`${folder} on DESK`] : []);
	}
});

test("a listing never undoes a change that was published before it", async () => {
	const { sessions, projects } = await setup();
	await start(projects, "a");
	await until(() => sessions.prompts.length === 1);
	const listing = projects.list();
	sessions.finish("s1", "done");
	await listing;
	await until(() => sessions.threads[0]?.state === "idle");
	expect(await projects.list()).toEqual([sessions.published.at(-1) as Project]);
});
