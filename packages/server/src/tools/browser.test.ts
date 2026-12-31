import { describe, expect, jest, test } from "bun:test";
import type { BrowserDetails } from "@mica/protocol";
import type { Page } from "playwright-core";
import type { HostToolRegistration } from "../agent/runner.ts";
import type { BrowserTabRegistry } from "../browser/registry.ts";
import { browserToolsFor } from "./browser.ts";
import { diagnoseBrowserFailure } from "./browser-diagnosis.ts";
import { BrowserRunControl } from "./browser-run-control.ts";
import { BrowserStepRecorder, browserScopeFor } from "./browser-scope.ts";

test("aborting a browser run cancels its pending wait poll", async () => {
	const { page } = makePage();
	const control = new BrowserRunControl();
	const scope = browserScopeFor(page, new BrowserStepRecorder(page), [], control.signal);
	const predicate = jest.fn(() => false);
	const waiting = scope.wait(predicate, { timeoutMs: 250 });
	await Promise.resolve();
	control.abort();
	await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
	await Bun.sleep(60);
	expect(predicate).toHaveBeenCalledTimes(1);
});

/**
 * A page and a registry, faked.
 *
 * These tools are glue: what is worth testing is that a throw in model code becomes
 * a result, that the page is always handed back, and that the trail the transcript
 * reads is the trail of what happened. None of that needs a browser.
 */
type FakePage = {
	page: Page;
	typed: Array<{ selector: string; text: string }>;
	filled: string[];
	evaluated: number;
	screenshots: number;
	cdpCalls: string[];
	cdpParams: unknown[];
};

function makePage(overrides: Partial<Record<string, unknown>> = {}): FakePage {
	const fake = {
		typed: [] as Array<{ selector: string; text: string }>,
		filled: [] as string[],
		evaluated: 0,
		screenshots: 0,
		cdpCalls: [] as string[],
		cdpParams: [] as unknown[],
	};
	const locator = (selector: string) => {
		/* `snapshotPage` reads one match, so the fake offers the same shape from `first`. */
		const self = {
			first: () => self,
			focus: async () => undefined,
			fill: async (text: string) => {
				fake.filled.push(text);
			},
			ariaSnapshot: async () => `- region: ${selector}`,
			boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 40 }),
			screenshot: async () => {
				fake.screenshots += 1;
				return Buffer.from("element-shot");
			},
			count: async () => (selector === "nothing-here" ? 0 : 1),
			/*
			 * `findCandidates` reads through `evaluateAll`, so the fake hands the real
			 * callback element-shaped objects rather than returning a canned list. That way
			 * the mapping under test is the mapping that ships.
			 */
			evaluateAll: async <T>(
				fn: (elements: unknown[], argument: unknown) => T,
				argument: unknown,
			): Promise<T> =>
				fn(
					[
						{
							tagName: "BUTTON",
							textContent: "  Send  ",
							getAttribute: (name: string) =>
								name === "class"
									? "session-composer__action"
									: name === "aria-label"
										? "Send"
										: null,
						},
						{
							tagName: "TEXTAREA",
							textContent: "",
							getAttribute: () => null,
						},
					],
					argument,
				),
		};
		return self;
	};
	const page = {
		on: () => undefined,
		isClosed: () => false,
		url: () => "http://127.0.0.1:30142/",
		title: async () => "mica",
		viewportSize: () => ({ width: 1440, height: 900 }),
		locator,
		keyboard: {
			type: async (text: string) => {
				fake.typed.push({ selector: "keyboard", text });
			},
		},
		evaluate: async () => {
			fake.evaluated += 1;
			return { ok: true };
		},
		reload: async () => undefined,
		screenshot: async () => {
			fake.screenshots += 1;
			return Buffer.from("page-shot");
		},
		context: () => ({
			newCDPSession: async () => ({
				send: async (method: string, params?: unknown) => {
					fake.cdpCalls.push(method);
					fake.cdpParams.push(params);
					return { data: Buffer.from("thumb").toString("base64") };
				},
				detach: async () => undefined,
			}),
		}),
		...overrides,
	} as unknown as Page;
	return { ...fake, page } as FakePage;
}

type BusyLog = Array<{ tabId: string; busy: boolean }>;

function makeRegistry(page: Page, busy: BusyLog, densities: number[] = []): BrowserTabRegistry {
	return {
		page: async () => ({ tabId: "tab-1", page }),
		setBusy: (tabId: string, value: boolean) => {
			busy.push({ tabId, busy: value });
		},
		setDeviceScaleFactor: async (_sessionId: string, value: number) => {
			densities.push(value);
			return `browser restarted at deviceScaleFactor ${value}`;
		},
	} as unknown as BrowserTabRegistry;
}

function toolNamed(tools: HostToolRegistration[], name: string): HostToolRegistration {
	const tool = tools.find((candidate) => candidate.name === name);
	if (!tool) throw new Error(`no tool ${name}`);
	return tool;
}

async function call(
	tool: HostToolRegistration,
	params: unknown,
): Promise<{
	output: string;
	isError: boolean;
	details: BrowserDetails;
	images: Array<{ mimeType: string; data: string }>;
}> {
	const result = await tool.execute(params, new AbortController().signal);
	if (typeof result === "string") {
		return { output: result, isError: false, details: {} as never, images: [] };
	}
	return {
		output: result.output,
		isError: result.isError === true,
		details: result.details as BrowserDetails,
		images: result.images ?? [],
	};
}

function setup(overrides: Partial<Record<string, unknown>> = {}): {
	tools: HostToolRegistration[];
	fake: FakePage;
	busy: BusyLog;
	densities: number[];
} {
	const fake = makePage(overrides);
	const busy: BusyLog = [];
	const densities: number[] = [];
	const tools = browserToolsFor(makeRegistry(fake.page, busy, densities), {
		sessionId: "session-a",
	});
	return { tools, fake, busy, densities };
}

describe("browser_run", () => {
	test("a helper agent runs on its own page, never the person's tab", async () => {
		const main = makePage();
		const helper = makePage();
		const busy: BusyLog = [];
		const densities: number[] = [];
		const asked: string[] = [];
		const registry = Object.assign(makeRegistry(main.page, busy, densities), {
			agentPage: async (_sessionId: string, agentId: string) => {
				asked.push(agentId);
				return helper.page;
			},
		});
		const run = toolNamed(browserToolsFor(registry, { sessionId: "session-a" }), "browser_run");
		const context = { agentId: "helper-1" };

		const result = await run.execute({ code: "return 1;" }, new AbortController().signal, context);
		expect(asked).toEqual(["helper-1"]);
		expect(busy).toEqual([]);
		expect(result).not.toHaveProperty("details.tabId");
		await expect(
			run.execute(
				{ code: "return 1;", deviceScaleFactor: 2 },
				new AbortController().signal,
				context,
			),
		).rejects.toThrow("not available to helper agents");
		expect(densities).toEqual([]);
	});

	test("returns the code's value as text and records the page it ended on", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "return await page.evaluate(() => 1);",
		});

		expect(result.isError).toBe(false);
		expect(result.output).toBe('{"ok":true}');
		expect(result.details.url).toBe("http://127.0.0.1:30142/");
		expect(result.details.tabId).toBe("tab-1");
	});

	test("deviceScaleFactor restarts the browser first and says so", async () => {
		const { tools, densities } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "return 1;",
			deviceScaleFactor: 2,
		});

		expect(densities).toEqual([2]);
		expect(result.output).toBe("browser restarted at deviceScaleFactor 2\n1");
	});

	/* A tab opened on a browser whose pipe had died waited outside the deadline for eight hours. */
	test("the deadline covers finding the page and the density restart", async () => {
		const never = new Promise<never>(() => undefined);
		for (const hang of ["page", "setDeviceScaleFactor"] as const) {
			const registry = {
				page: async () => ({ tabId: "tab-1", page: makePage().page }),
				setBusy: () => undefined,
				setDeviceScaleFactor: async () => undefined,
				[hang]: () => never,
			} as unknown as BrowserTabRegistry;
			const run = toolNamed(browserToolsFor(registry, { sessionId: "s" }), "browser_run");
			jest.useFakeTimers();
			try {
				const result = call(run, { code: "return 1;", deviceScaleFactor: 2 });
				jest.advanceTimersByTime(90_000);
				await expect(result).rejects.toThrow("browser tool timed out");
			} finally {
				jest.useRealTimers();
			}
		}
	});

	test("the deadline aborts an in-flight browser command without closing the tab", async () => {
		const started = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		const connection = {
			sendMessageToServer: (
				_owner: unknown,
				_method: string,
				_params: unknown,
				options: { signal?: AbortSignal },
			) => {
				started.resolve();
				return new Promise((_resolve, reject) => {
					options.signal?.addEventListener("abort", () => {
						stopped.resolve();
						reject(options.signal?.reason);
					});
				});
			},
		};
		const page = makePage({
			_connection: connection,
			evaluate: () => connection.sendMessageToServer({}, "evaluate", {}, {}),
		}).page;
		const busy: BusyLog = [];
		const run = toolNamed(
			browserToolsFor(makeRegistry(page, busy, []), { sessionId: "s" }),
			"browser_run",
		);
		jest.useFakeTimers();
		try {
			const result = call(run, { code: "await page.evaluate(() => new Promise(() => {}));" });
			await started.promise;
			jest.advanceTimersByTime(90_000);
			await expect(result).rejects.toThrow("browser tool timed out");
			await stopped.promise;
			expect(busy).toEqual([
				{ tabId: "tab-1", busy: true },
				{ tabId: "tab-1", busy: false },
			]);
		} finally {
			jest.useRealTimers();
		}
	});

	test("local bindings can be reused across runs and shadow helper bindings", async () => {
		const { tools } = setup();
		const run = toolNamed(tools, "browser_run");
		for (const value of [1, 2]) {
			const result = await call(run, {
				code: `const page2 = ${value}; const shot = page2; return shot;`,
			});
			expect(result.output).toBe(String(value));
		}
		const duplicate = await call(run, { code: "const page2 = 1; const page2 = 2;" });
		expect(duplicate.output).toContain("duplicate declaration within this call");
	});

	test("diagnoses captured locator and navigation call logs", async () => {
		const { page } = makePage({ evaluate: async () => "interactive" });
		const diagnose = (first: string, log: string) =>
			diagnoseBrowserFailure(`${first}\nCall log:\n${log}`, page);
		const missing = await diagnose(
			"click: Timeout 30000ms exceeded.",
			"  - waiting for locator('.toast .link')",
		);
		expect(missing).toContain("selector matched nothing");
		expect(missing).toContain("http://127.0.0.1:30142/");
		expect(missing).toContain('"text":"Send"');
		const hidden = await diagnose(
			"tap: Timeout 30000ms exceeded.",
			`  - waiting for locator('.chat-sidebar__display-button')
    - locator resolved to <button type="button" title="Display">…</button>
  - attempting tap action
    2 × waiting for element to be visible, enabled and stable
      - element is not visible`,
		);
		expect(hidden).toContain("element is not visible");
		expect(hidden).toContain('<button type="button" title="Display">');
		const intercepted = await diagnose(
			"hover: Timeout 5000ms exceeded.",
			`  - waiting for locator('tr.erow')
    - locator resolved to 20 elements. Proceeding with the first one: <tr class="erow">…</tr>
      - <div class="rd-bd" data-admin2-overlay="">…</div> intercepts pointer events`,
		);
		expect(intercepted).toContain(
			'<div class="rd-bd" data-admin2-overlay="">…</div> intercepts pointer events',
		);
		expect(
			await diagnose(
				"click: Timeout 30000ms exceeded.",
				`    - click action done
    - waiting for scheduled navigations to finish`,
			),
		).toContain("The click happened; only navigation is pending");
		expect(
			await diagnose(
				"goto: Timeout 5000ms exceeded.",
				'  - navigating to "http://localhost:3000/", waiting until "domcontentloaded"',
			),
		).toStartWith("Current URL: http://127.0.0.1:30142/; document.readyState: interactive");
	});

	test("a refused local navigation lists only the session's managed services", async () => {
		const { page } = makePage({
			goto: async () => {
				throw new Error("page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/");
			},
		});
		const tools = browserToolsFor(makeRegistry(page, [], []), {
			sessionId: "s",
			services: {
				list: (filter) => {
					expect(filter).toEqual({ sessionId: "s" });
					return [{ name: "dev", status: "running", ports: [3001] }];
				},
			},
		});
		const result = await call(toolNamed(tools, "browser_run"), {
			code: "await page.goto('http://localhost:3000/');",
		});
		expect(result.output).toContain(
			'Session services: [{"name":"dev","status":"running","ports":[3001]}]',
		);
	});

	test("a hung readiness probe does not delay the original navigation error", async () => {
		const { page } = makePage({ evaluate: () => new Promise(() => undefined) });
		jest.useFakeTimers();
		try {
			const diagnosis = diagnoseBrowserFailure("page.goto: Timeout 5000ms exceeded.", page);
			jest.advanceTimersByTime(1500);
			await expect(diagnosis).resolves.toBe(
				"Current URL: http://127.0.0.1:30142/; document.readyState: unavailable",
			);
		} finally {
			jest.useRealTimers();
		}
	});

	/*
	 * A throw from model code is the model's problem to fix, not the server's to die
	 * of. The message is what it needs to write the next attempt.
	 */
	test("a throw becomes an error result carrying the message", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "throw new Error('selector went missing');",
		});

		expect(result.isError).toBe(true);
		expect(result.output).toContain("selector went missing");
	});

	/*
	 * The server exits on an unhandled rejection, from more than one handler: each
	 * pi-utils copy installs its own. A missed `await` in model code must get past
	 * all of them, and reach its session once as a note on the next browser call. A
	 * helper left on globalThis by an earlier run carries the stamp of its session.
	 */
	test("a floating rejection from model code passes every fatal handler and is reported once", async () => {
		const original = process.listeners("unhandledRejection");
		process.removeAllListeners("unhandledRejection");
		const fatal: string[] = [];
		process.on("unhandledRejection", (reason) => fatal.push(`a: ${(reason as Error).message}`));
		process.on("unhandledRejection", (reason) => fatal.push(`b: ${(reason as Error).message}`));
		const emit = (reason: Error) => {
			for (const listener of process.listeners("unhandledRejection"))
				listener(reason, Promise.resolve());
		};
		try {
			const { tools } = setup();
			const run = toolNamed(tools, "browser_run");
			await call(run, {
				code: "globalThis.__fail = () => new Error('click timed out'); return 1;",
			});
			const made = await call(run, { code: "return globalThis.__fail().stack;" });
			const error = new Error("click timed out");
			error.stack = JSON.parse(made.output);

			emit(error);
			expect(fatal).toEqual([]);
			/* What Playwright and timers reject with when the run they belong to is stopped. */
			const control = new BrowserRunControl();
			control.abort();
			emit(new Error("aborted", { cause: control.signal.reason }));
			expect(fatal).toEqual([]);
			emit(new Error("server bug"));
			expect(fatal).toEqual(["a: server bug", "b: server bug"]);

			const next = await call(toolNamed(tools, "browser_snapshot"), {});
			expect(next.output.match(/did not await/g)).toHaveLength(1);
			expect(next.output).toContain("Note: a promise you did not await rejected: click timed out");
			expect((await call(run, { code: "return 1;" })).output).toBe("1");
		} finally {
			process.removeAllListeners("unhandledRejection");
			for (const listener of original) process.on("unhandledRejection", listener);
		}
	});

	test.each([true, false])("detached rejection with no listeners: stamped=%s", (stamped) => {
		const error = "continue: Route is already handled!";
		const child = Bun.spawnSync({
			timeout: 2000,
			cmd: [
				process.execPath,
				"-e",
				`
				import { browserToolsFor } from ${JSON.stringify(new URL("./browser.ts", import.meta.url).href)};
				if (process.listenerCount("unhandledRejection") !== 0) throw new Error("unexpected listener");
				const registry = { page: async () => ({ page: {} }), setBusy() {} };
				const run = (sessionId, code) => browserToolsFor(registry, { sessionId })[0].execute({ code });
				await run("origin", ${JSON.stringify(stamped ? `setTimeout(async () => { throw new Error(${JSON.stringify(error)}); }, 0);` : "return 0;")});
				if (${!stamped}) {
					setInterval(() => {}, 1000);
					setTimeout(async () => { throw new Error("server bug"); }, 0);
				}
				await Bun.sleep(20);
				console.log("other:", (await run("other", "return 1;")).output);
				console.log("origin:", (await run("origin", "return 2;")).output);
				console.log("listeners:", process.listenerCount("unhandledRejection"));
				`,
			],
		});
		const output = child.stdout.toString();
		if (stamped) {
			expect(output).toBe(
				`other: 1\norigin: 2\nNote: a promise you did not await rejected: ${error}\nlisteners: 1\n`,
			);
		} else {
			expect(child.stderr.toString()).toContain("server bug");
		}
		expect(child.exitCode).toBe(stamped ? 0 : 1);
	});

	test("the page is handed back even when the code throws", async () => {
		const { tools, busy } = setup();

		await call(toolNamed(tools, "browser_run"), { code: "throw new Error('boom');" });

		expect(busy).toEqual([
			{ tabId: "tab-1", busy: true },
			{ tabId: "tab-1", busy: false },
		]);
	});

	test("wait names what it waited for when it times out", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "await wait(() => false, { timeoutMs: 60, label: 'the composer to enable' });",
		});

		expect(result.isError).toBe(true);
		expect(result.output).toContain("the composer to enable");
	});

	test("wait returns as soon as the predicate holds", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "let n = 0; return await wait(() => (n++ > 1 ? 'ready' : null), { timeoutMs: 2000 });",
		});

		expect(result.isError).toBe(false);
		expect(result.output).toBe('"ready"');
	});

	/* Every wasted round trip came from a miss that reported nothing about the page. */
	test("candidates reports what is on the page after a miss", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "return await candidates('button.missing');",
		});

		expect(result.isError).toBe(false);
		expect(result.output).toContain("Send");
	});

	/*
	 * Code that only touches `page` calls no helper, so without recording the run
	 * itself the transcript row said "0 steps" about a call that had done real work.
	 */
	test("code that calls no helper still records the run", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "return await page.evaluate(() => 1);",
		});

		expect(result.details.steps.map((step) => step.label)).toEqual(["run"]);
		expect(result.details.steps[0]?.thumbnail).toBeDefined();
	});
	/* `fill` on a React-controlled input loses the value. Measured, not assumed. */
	test("type sends key events and never fill", async () => {
		const { tools, fake } = setup();

		await call(toolNamed(tools, "browser_run"), {
			code: "await type('textarea', 'hello');",
		});

		expect(fake.typed).toEqual([{ selector: "keyboard", text: "hello" }]);
		expect(fake.filled).toEqual([]);
	});

	test("the step trail names each action in order", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "await snapshot('main'); await type('textarea', 'x'); await shot();",
		});

		expect(result.details.steps.map((step) => step.label)).toEqual([
			"snapshot: main",
			"type: textarea",
			"shot",
			"run",
		]);
	});

	/*
	 * A transcript that kept a picture of every step would grow without bound, and
	 * three is enough to say where a call started, where it ended and where it broke.
	 */
	test("thumbnails are capped at three", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "for (let i = 0; i < 8; i += 1) await shot();",
		});

		const withThumbnails = result.details.steps.filter((step) => step.thumbnail !== undefined);
		expect(result.details.steps).toHaveLength(9);
		expect(withThumbnails.length).toBeLessThanOrEqual(3);
	});

	test("look hands the image to the model and the still to the transcript", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), { code: "return await look();" });

		expect(result.output).toBe('"900x563"');
		expect(result.images).toHaveLength(1);
		expect(result.details.steps[0]?.label).toBe("look");
		expect(result.details.steps[0]?.thumbnail).toBe(result.images[0]?.data);
	});

	test("look crops the session's page to a clip", async () => {
		const { tools, fake } = setup();

		await call(toolNamed(tools, "browser_run"), {
			code: "await look({ clip: { x: 10, y: 20, width: 300, height: 100 } });",
		});

		const clips = fake.cdpParams.map((params) => (params as { clip?: unknown } | undefined)?.clip);
		expect(clips).toContainEqual({ x: 10, y: 20, width: 300, height: 100, scale: 1 });
	});

	/*
	 * The capture session mirrors metrics with `mobile: false`, which would turn an
	 * emulated phone back into a desktop page mid-check.
	 */
	test("look captures another page without touching its emulation", async () => {
		const other = makePage({ viewportSize: () => ({ width: 374, height: 813 }) });
		const { tools } = setup({ other: other.page });

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "return await look({ page: page.other });",
		});

		expect(result.output).toBe('"374x813"');
		expect(result.images).toHaveLength(1);
		expect(result.images[0]?.data).toBe(Buffer.from("page-shot").toString("base64"));
		expect(other.cdpCalls).toEqual([]);
	});

	test("look stops at four images, and a run that fails keeps the ones it took", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_run"), {
			code: "for (let i = 0; i < 5; i += 1) await look();",
		});

		expect(result.isError).toBe(true);
		expect(result.output).toContain("at most 4 images");
		expect(result.images).toHaveLength(4);
		const stills = result.details.steps.filter((step) => step.thumbnail !== undefined);
		expect(stills.length).toBeLessThanOrEqual(3);
	});

	test("phone opens one phone page per browser, and a new one once that is closed", async () => {
		const opened: Array<{ options: unknown; closed: boolean; timeouts: number[] }> = [];
		const sent: unknown[] = [];
		const session = {
			storageState: async () => ({ cookies: [], origins: [] }),
			newCDPSession: async () => ({ send: async () => ({}), detach: async () => undefined }),
			browser: () => ({
				newContext: async (options: unknown) => {
					const record = { options, closed: false, timeouts: [] as number[] };
					opened.push(record);
					return {
						setDefaultTimeout: (ms: number) => record.timeouts.push(ms),
						setDefaultNavigationTimeout: (ms: number) => record.timeouts.push(ms),
						newPage: async () => ({
							isClosed: () => record.closed,
							close: async () => {
								record.closed = true;
							},
						}),
						newCDPSession: async () => ({
							send: async (method: string, params: unknown) => {
								sent.push({ method, params });
							},
						}),
					};
				},
			}),
		};
		const { tools } = setup({ context: () => session, once: () => undefined });
		const run = (code: string) => call(toolNamed(tools, "browser_run"), { code });

		expect((await run("return (await phone()) === (await phone());")).output).toBe("true");
		await run("await (await phone()).close();");
		expect(opened).toHaveLength(1);
		await run("await phone();");

		expect(opened).toHaveLength(2);
		expect(opened[0]?.timeouts).toEqual([5_000, 15_000]);
		expect(opened[0]?.options).toMatchObject({
			viewport: { width: 374, height: 813 },
			deviceScaleFactor: 3,
			isMobile: true,
			hasTouch: true,
		});
		expect(sent[0]).toEqual({
			method: "Emulation.setSafeAreaInsetsOverride",
			params: { insets: { top: 44, bottom: 16, left: 0, right: 0 } },
		});
	});
});

describe("browser_snapshot", () => {
	test("reads the whole page by default", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_snapshot"), {});

		expect(result.output).toBe("- region: body");
		expect(result.details.steps[0]?.label).toBe("snapshot");
	});

	test("a selector scopes the reading and is named in the trail", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_snapshot"), { selector: ".chat-shell" });

		expect(result.output).toBe("- region: .chat-shell");
		expect(result.details.steps[0]?.label).toBe("snapshot: .chat-shell");
	});

	/*
	 * The failure that cost a real run three of its four minutes. A selector that
	 * matched nothing sat on Playwright's thirty second default and then said only
	 * that it timed out, so the agent guessed again. `count()` resolves at once, so
	 * a miss is now immediate and comes back with what the page actually has.
	 */
	test("a selector that matches nothing returns what the page has instead", async () => {
		const { tools } = setup();

		const started = Date.now();
		const result = await call(toolNamed(tools, "browser_snapshot"), {
			selector: "nothing-here",
		});

		expect(result.isError).toBe(false);
		expect(result.output).toContain("Nothing matches nothing-here");
		expect(result.output).toContain("Send");
		expect(Date.now() - started).toBeLessThan(1_000);
	});
});

describe("browser_screenshot", () => {
	/*
	 * The whole reason `show` is safe to default off. The old text read like a
	 * success, so a model could believe it had looked at a page it never saw and go
	 * on to reason about pixels that were never in front of it. A wrong belief is
	 * worse than a refusal, so the negative path says so and names the way out.
	 */
	test("without show, the model is told plainly that it has not seen it", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_screenshot"), {});

		expect(result.images).toEqual([]);
		expect(result.output).toContain("You have not seen this image");
		expect(result.output).toContain("show: true");
	});

	/* The person watching gets the picture either way. `show` only decides who else does. */
	test("the transcript keeps the image whether or not the model sees it", async () => {
		const { tools } = setup();

		const hidden = await call(toolNamed(tools, "browser_screenshot"), {});
		const shown = await call(toolNamed(tools, "browser_screenshot"), { show: true });

		expect(hidden.details.steps[0]?.thumbnail).toBeDefined();
		expect(shown.details.steps[0]?.thumbnail).toBeDefined();
	});

	test("with show, the image comes back beside the text", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_screenshot"), { show: true });

		expect(result.isError).toBe(false);
		expect(result.images).toHaveLength(1);
		expect(result.images[0]?.mimeType).toBe("image/jpeg");
		expect(result.images[0]?.data.length).toBeGreaterThan(0);
		expect(result.output).not.toContain("have not seen");
	});

	/*
	 * A model pays per pixel, so the capture is bounded rather than handed over at
	 * whatever size the viewport happens to be.
	 */
	test("the image is scaled to the model's bound, not the viewport", async () => {
		const { tools } = setup();

		const result = await call(toolNamed(tools, "browser_screenshot"), { show: true });

		expect(result.output).toMatch(/captured 900x563/);
	});

	/* CDP multiplies clip.scale by the density, so a 2x session would otherwise cost four times the pixels. */
	test("a 2x page gives the model the same size image", async () => {
		const { tools, fake } = setup({ evaluate: async () => ({ x: 0, y: 0, dpr: 2 }) });

		await call(toolNamed(tools, "browser_screenshot"), { show: true });

		const scales = fake.cdpParams.map(
			(params) => (params as { clip?: { scale: number } } | undefined)?.clip?.scale,
		);
		expect(scales).toContain(900 / 1440 / 2);
	});

	test("a failure is reported rather than thrown", async () => {
		const { tools } = setup({
			screenshot: async () => {
				throw new Error("page crashed");
			},
			context: () => ({
				newCDPSession: async () => {
					throw new Error("page crashed");
				},
			}),
		});

		const result = await call(toolNamed(tools, "browser_screenshot"), { show: true });

		expect(result.isError).toBe(true);
		expect(result.output).toContain("page crashed");
		expect(result.details.steps[0]?.error).toContain("page crashed");
	});
});

describe("what the model is told about these tools", () => {
	/*
	 * A competing package spends about 8,200 tokens on permanently resident browser
	 * instructions, and that was the reason it was rejected. This keeps the standing
	 * cost visible so it cannot drift back up unnoticed.
	 */
	test("the resident prompt text stays small", () => {
		const { tools } = setup();

		const resident = tools
			.map((tool) => `${tool.description ?? ""}${tool.promptSnippet ?? ""}`)
			.join("");

		expect(Math.round(resident.length / 4)).toBeLessThan(900);
	});

	test("all three tools are offered", () => {
		const { tools } = setup();

		expect(tools.map((tool) => tool.name)).toEqual([
			"browser_run",
			"browser_snapshot",
			"browser_screenshot",
		]);
	});
});
