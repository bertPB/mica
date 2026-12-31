import { expect, spyOn, test } from "bun:test";
import {
	TinyTitleService,
	type TinyTitleWorkerFactory,
	type TinyTitleWorkerRequest,
} from "./tiny-title.ts";

test("cold concurrent titles share a load before generating", async () => {
	const requests: TinyTitleWorkerRequest[] = [];
	let callbacks: Parameters<TinyTitleWorkerFactory>[0] | undefined;
	let killed = false;
	let resolveExited: ((code: number) => void) | undefined;
	const worker = {
		send(message: TinyTitleWorkerRequest) {
			requests.push(message);
		},
		kill() {
			killed = true;
			resolveExited?.(0);
		},
		exited: new Promise<number>((resolve) => {
			resolveExited = resolve;
		}),
		ref() {},
		unref() {},
	};
	const spawnWorker: TinyTitleWorkerFactory = (workerCallbacks) => {
		callbacks = workerCallbacks;
		return worker;
	};
	const service = new TinyTitleService({ cacheDir: "/cache", spawnWorker });

	expect(requests).toHaveLength(0);
	const titlePromise = service.generate("Fix the upload retry path");
	const secondTitlePromise = service.generate("Add retry feedback");
	expect(requests.map((request) => request.type)).toEqual(["load"]);
	const load = requests[0];
	if (!load || !callbacks) throw new Error("test worker did not receive load");
	callbacks.onMessage({ type: "ready", id: load.id });
	await Promise.resolve();
	expect(requests.map((request) => request.type)).toEqual(["load", "generate", "generate"]);
	for (const request of requests.slice(1)) {
		callbacks.onMessage({ type: "title", id: request.id, title: "Fix upload retries" });
	}
	expect(await secondTitlePromise).toBe("Fix upload retries");

	expect(await titlePromise).toBe("Fix upload retries");
	await service.stop();
	expect(killed).toBe(true);
});

test("worker errors resolve a title request without disabling later work", async () => {
	let callbacks: Parameters<TinyTitleWorkerFactory>[0] | undefined;
	const requests: TinyTitleWorkerRequest[] = [];
	let resolveExited: ((code: number) => void) | undefined;
	const worker = {
		send(message: TinyTitleWorkerRequest) {
			requests.push(message);
		},
		kill() {
			resolveExited?.(0);
		},
		exited: new Promise<number>((resolve) => {
			resolveExited = resolve;
		}),
		ref() {},
		unref() {},
	};
	const service = new TinyTitleService({
		cacheDir: "/cache",
		spawnWorker: (workerCallbacks) => {
			callbacks = workerCallbacks;
			return worker;
		},
	});

	const titlePromise = service.generate("Fix the upload retry path");
	if (!callbacks) throw new Error("test worker was not created");
	callbacks.onMessage({ type: "ready", id: "1" });
	await Promise.resolve();
	callbacks.onMessage({ type: "error", id: "2", error: "model unavailable" });

	expect(await titlePromise).toBeNull();
	const retryPromise = service.generate("Try again");
	await Promise.resolve();
	const retry = requests.at(2);
	if (!retry) throw new Error("retry request was not sent");
	callbacks.onMessage({ type: "error", id: retry.id, error: "still unavailable" });
	expect(await retryPromise).toBeNull();
	await service.stop();
});

test("stopping resolves pending generation and terminates the worker", async () => {
	let killed = false;
	let resolveExited: ((code: number) => void) | undefined;
	const worker = {
		send() {},
		kill() {
			killed = true;
			resolveExited?.(0);
		},
		exited: new Promise<number>((resolve) => {
			resolveExited = resolve;
		}),
		ref() {},
		unref() {},
	};
	const service = new TinyTitleService({ cacheDir: "/cache", spawnWorker: () => worker });
	const titlePromise = service.generate("Fix the upload retry path");

	await service.stop();

	expect(await titlePromise).toBeNull();
	expect(killed).toBe(true);
});

test("an early worker exit does not leave generation pending", async () => {
	const worker = {
		send() {},
		kill() {},
		exited: Promise.resolve(1),
		ref() {},
		unref() {},
	};
	const service = new TinyTitleService({
		cacheDir: "/cache",
		spawnWorker: (callbacks) => {
			callbacks.onExit(1, null);
			return worker;
		},
	});

	expect(await service.generate("Fix the upload retry path")).toBeNull();
});

test("an idle worker is released and a later title starts a new one", async () => {
	const spawned: { callbacks: Parameters<TinyTitleWorkerFactory>[0]; killed: boolean }[] = [];
	const requests: TinyTitleWorkerRequest[] = [];
	const service = new TinyTitleService({
		cacheDir: "/cache",
		idleReleaseMs: 10,
		spawnWorker: (callbacks) => {
			const record = { callbacks, killed: false };
			spawned.push(record);
			return {
				send: (message: TinyTitleWorkerRequest) => requests.push(message),
				kill: () => {
					record.killed = true;
				},
				exited: Promise.resolve(0),
				ref() {},
				unref() {},
			};
		},
	});

	const first = service.generate("Fix the upload retry path");
	spawned[0]?.callbacks.onMessage({ type: "ready", id: requests[0]?.id ?? "" });
	await Promise.resolve();
	spawned[0]?.callbacks.onMessage({ type: "title", id: requests[1]?.id ?? "", title: "One" });
	expect(await first).toBe("One");
	await Bun.sleep(30);
	expect(spawned[0]?.killed).toBe(true);

	const second = service.generate("Add a retry button");
	expect(spawned).toHaveLength(2);
	spawned[1]?.callbacks.onMessage({ type: "ready", id: requests[2]?.id ?? "" });
	await Promise.resolve();
	spawned[1]?.callbacks.onMessage({ type: "title", id: requests[3]?.id ?? "", title: "Two" });
	expect(await second).toBe("Two");
	await service.stop();
});

test("a cold load can exceed the generation timeout", async () => {
	const originalSetTimeout = globalThis.setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback, delay, ...args) =>
		originalSetTimeout(
			callback,
			delay === 30_000 ? 10 : delay === 300_000 ? 1_000 : delay,
			...args,
		)) as typeof setTimeout);
	const requests: TinyTitleWorkerRequest[] = [];
	const service = new TinyTitleService({
		cacheDir: "/cache",
		spawnWorker: (callbacks) => ({
			send(request) {
				requests.push(request);
				if (request.type === "load") {
					originalSetTimeout(() => callbacks.onMessage({ type: "ready", id: request.id }), 30);
				} else {
					callbacks.onMessage({ type: "title", id: request.id, title: "Loaded lazily" });
				}
			},
			kill() {},
			exited: Promise.resolve(0),
			ref() {},
			unref() {},
		}),
	});
	try {
		expect(await service.generate("Load on demand")).toBe("Loaded lazily");
		expect(requests.map((request) => request.type)).toEqual(["load", "generate"]);
	} finally {
		timer.mockRestore();
		await service.stop();
	}
});
