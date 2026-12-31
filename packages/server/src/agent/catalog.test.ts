import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ModelCatalog } from "./catalog.ts";
import { fixtureModel } from "./model-fixture.ts";

describe("ModelCatalog", () => {
	test("refreshes the shared snapshot on demand after four hours", async () => {
		const start = Date.now();
		const gate = Promise.withResolvers<void>();
		const announced: string[][] = [];
		let refreshes = 0;
		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => [fixtureModel({ provider: "openai", id: `model-${refreshes}` })],
				refresh: async () => {
					if (++refreshes === 2) await gate.promise;
				},
			}),
			onUpdate: (sessionIds) => announced.push(sessionIds),
		});
		try {
			setSystemTime(start);
			await catalog.list("session");
			await catalog.listDetached();
			setSystemTime(start + 4 * 60 * 60 * 1000 - 1);
			expect(await catalog.list("session")).toMatchObject({
				status: "ready",
				models: [{ id: "model-1" }],
			});
			setSystemTime(start + 4 * 60 * 60 * 1000);
			expect(await catalog.list("session")).toMatchObject({
				status: "refreshing",
				models: [{ id: "model-1" }],
			});
			const waiting = catalog.listDetached();
			gate.resolve();
			expect(await waiting).toMatchObject({ status: "ready", models: [{ id: "model-2" }] });
			expect(refreshes).toBe(2);
			expect(announced).toEqual([["session"], ["session"]]);
		} finally {
			gate.resolve();
			setSystemTime();
			await catalog.close();
		}
	});

	test.each([
		{ aborted: true, errors: new Map() },
		{ aborted: false, errors: new Map([["openai", new Error("provider unavailable")]]) },
	])(
		"keeps local models ready and retries incomplete refreshes after five minutes (%j)",
		async (outcome) => {
			const start = Date.now();
			let refreshes = 0;
			const catalog = new ModelCatalog({
				factory: async () => ({
					getAvailable: async () => [fixtureModel({ provider: "openai", id: "local" })],
					refresh: async () =>
						++refreshes === 1 ? outcome : { aborted: false, errors: new Map() },
				}),
			});
			try {
				setSystemTime(start);
				expect(await catalog.listDetached()).toMatchObject({
					status: "ready",
					models: [{ id: "local" }],
				});
				setSystemTime(start + 5 * 60 * 1000 - 1);
				await catalog.listDetached();
				expect(refreshes).toBe(1);
				setSystemTime(start + 5 * 60 * 1000);
				expect((await catalog.listDetached()).status).toBe("ready");
				expect(refreshes).toBe(2);
			} finally {
				setSystemTime();
				await catalog.close();
			}
		},
	);

	test("persists Pi's overlay offline and retries a failed warm-cache check", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "mica-catalog-"));
		const authPath = join(agentDir, "auth.json");
		const modelsPath = join(agentDir, "models.json");
		const offline = process.env.PI_OFFLINE;
		const remote = fixtureModel({
			provider: "openai",
			id: "catalog-only-fixture",
			name: "Catalog Fixture",
		});
		const fetchMock = spyOn(globalThis, "fetch");
		let unavailable = false;
		let remoteModel = remote;
		const request: (...args: Parameters<typeof fetch>) => Promise<Response> = async (
			input,
			init,
		) => {
			const url = new URL(String(input));
			if (url.origin !== "https://pi.dev" || url.pathname !== "/api/models/providers/openai") {
				return new Response(null, { status: 404 });
			}
			expect(new Headers(init?.headers).get("user-agent")).toContain("pi/");
			expect(init?.signal).toBeInstanceOf(AbortSignal);
			if (unavailable) return new Response(null, { status: 503 });
			return Response.json([remoteModel], {
				headers: { "last-modified": "Fri, 01 Jan 2100 00:00:00 GMT" },
			});
		};
		fetchMock.mockImplementation(Object.assign(request, { preconnect: fetch.preconnect }));
		const catalog = new ModelCatalog({ agentDir });
		let offlineCatalog: ModelCatalog | undefined;
		try {
			const start = Date.now();
			setSystemTime(start);
			delete process.env.PI_OFFLINE;
			await writeFile(
				authPath,
				JSON.stringify({ openai: { type: "api_key", key: "fixture-key" } }),
			);
			const result = await catalog.listDetached();
			expect(result.models).toContainEqual(
				expect.objectContaining({ id: remote.id, name: remote.name }),
			);
			expect(fetchMock).toHaveBeenCalled();
			process.env.PI_OFFLINE = "1";
			fetchMock.mockClear();
			offlineCatalog = new ModelCatalog({ agentDir });
			const offlineResult = await offlineCatalog.listDetached();
			expect(offlineResult.models).toContainEqual(
				expect.objectContaining({ id: remote.id, name: remote.name }),
			);
			const runtime = await ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
			expect(runtime.getModel("openai", remote.id)?.name).toBe(remote.name);
			expect(fetchMock).not.toHaveBeenCalled();

			setSystemTime(Date.now() + 4 * 60 * 60 * 1000);
			const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(
				AbortSignal.abort(new DOMException("Refresh timed out", "TimeoutError")),
			);
			try {
				expect((await catalog.listDetached()).models).toEqual(result.models);
				expect(timeout).toHaveBeenCalledWith(5000);
			} finally {
				timeout.mockRestore();
			}

			setSystemTime(start + 4 * 60 * 60 * 1000 + 5 * 60 * 1000);
			unavailable = true;
			expect(await catalog.listDetached()).toMatchObject({
				status: "ready",
				models: result.models,
			});
			setSystemTime(Date.now() + 5 * 60 * 1000);
			unavailable = false;
			remoteModel = { ...remote, name: "Updated Catalog Fixture" };
			expect((await catalog.listDetached()).models).toContainEqual(
				expect.objectContaining({ id: remote.id, name: remoteModel.name }),
			);
		} finally {
			setSystemTime();
			await offlineCatalog?.close();
			await catalog.close();
			fetchMock.mockRestore();
			if (offline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = offline;
			await rm(agentDir, { recursive: true, force: true });
		}
	});
	test("waits for a refresh before returning", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const refreshFinished = Promise.withResolvers<void>();
		let availableModels: Model<Api>[] = [];

		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => availableModels,
				refresh: async () => {
					refreshStarted.resolve();
					await refreshFinished.promise;
				},
			}),
		});

		let settled = false;
		const resultPromise = catalog.listDetached().then((result) => {
			settled = true;
			return result;
		});
		await refreshStarted.promise;
		await Promise.resolve();
		expect(settled).toBe(false);

		availableModels = [fixtureModel({ provider: "openai", id: "gpt-5.6", name: "GPT-5.6" })];
		refreshFinished.resolve();
		const result = await resultPromise;
		expect(result).toMatchObject({
			status: "ready",
			models: [{ provider: "openai", id: "gpt-5.6", name: "GPT-5.6" }],
		});

		await catalog.close();
	});
	test("can return the initial catalog while a refresh runs", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const refreshFinished = Promise.withResolvers<void>();
		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => [fixtureModel({ provider: "openai", id: "gpt-5.6" })],
				refresh: async () => {
					refreshStarted.resolve();
					await refreshFinished.promise;
				},
			}),
		});

		const resultPromise = catalog.listDetached({ waitForRefresh: false });
		await refreshStarted.promise;
		await expect(resultPromise).resolves.toMatchObject({
			status: "refreshing",
			models: [{ provider: "openai", id: "gpt-5.6" }],
		});

		refreshFinished.resolve();
		await catalog.close();
	});
	test("close aborts a refresh and drops the cache", async () => {
		const refreshStarted = Promise.withResolvers<void>();
		const refreshStopped = Promise.withResolvers<void>();
		let aborted = false;
		const catalog = new ModelCatalog({
			factory: async () => ({
				getAvailable: async () => [fixtureModel({ provider: "openai", id: "gpt-5.6" })],
				refresh: async (signal?: AbortSignal) => {
					signal?.addEventListener(
						"abort",
						() => {
							aborted = true;
							refreshStopped.resolve();
						},
						{ once: true },
					);
					refreshStarted.resolve();
					await refreshStopped.promise;
				},
			}),
		});

		const resultPromise = catalog.listDetached({ waitForRefresh: false });
		await refreshStarted.promise;
		await expect(resultPromise).resolves.toMatchObject({ status: "refreshing" });

		await catalog.close();
		expect(aborted).toBe(true);
	});

	/*
	 * The list is base Pi's `auth.json` and `models.json`, neither of which depends on
	 * where a session runs. It used to be built once per project, which meant a runtime
	 * and a refresh each time somebody opened a different folder, all producing the same
	 * answer.
	 */
	test("is built once, however many callers ask", async () => {
		let built = 0;
		const catalog = new ModelCatalog({
			factory: async () => {
				built += 1;
				return {
					getAvailable: async () => [fixtureModel({ provider: "openai", id: "gpt-5.6" })],
					refresh: async () => undefined,
				};
			},
		});

		const [first, second, third] = await Promise.all([
			catalog.listDetached({ waitForRefresh: true }),
			catalog.list("session-a"),
			catalog.list("session-b"),
		]);

		expect(built).toBe(1);
		expect(first.models).toEqual(second.models);
		expect(second.models).toEqual(third.models);
		await catalog.close();
	});

	test("announces a finished refresh with nobody listening", async () => {
		// The new-session surface has no session id to be named by, and it is the one
		// holding a snapshot taken before the refresh finished.
		const announced: string[][] = [];
		const catalog = new ModelCatalog({
			onUpdate: (sessionIds) => announced.push(sessionIds),
			factory: async () => ({
				getAvailable: async () => [fixtureModel({ provider: "openai", id: "gpt-5.6" })],
				refresh: async () => undefined,
			}),
		});

		await catalog.listDetached({ waitForRefresh: true });

		expect(announced).toEqual([[]]);
		await catalog.close();
	});
});
