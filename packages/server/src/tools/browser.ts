/**
 * The three browser tools.
 *
 * Thin glue over `browser-scope.ts`, which owns the page work, and over the tab
 * registry, which owns the browser. This file only decides what a tool is called,
 * what it accepts, and what the transcript is told afterwards.
 *
 * `browser_run` executes model-authored JavaScript in **this** process with page
 * bindings, rather than one action per tool call. That is the shape OpenAI's Codex
 * uses for computer use: a host REPL holding session state, with the browser bound
 * into it. One call can navigate, click, read three values and return them, where a
 * command vocabulary would have spent six model round trips on the same work.
 */
import type { HostToolSpec } from "@mica/agent-host";
import type { BrowserDetails } from "@mica/protocol";
import type { Page } from "playwright-core";
import type {
	HostToolExecutionContext,
	HostToolRegistration,
	HostToolResult,
} from "../agent/runner.ts";
import type { BrowserTabRegistry } from "../browser/registry.ts";
import { type DiagnosticService, diagnoseBrowserFailure } from "./browser-diagnosis.ts";
import { RunChanges } from "./browser-page-state.ts";
import { BrowserRunControl, isRunStop } from "./browser-run-control.ts";
import {
	type BrowserScope,
	BrowserStepRecorder,
	browserScopeFor,
	captureScreenshot,
	errorMessage,
	type LookImage,
	snapshotPage,
	withTimeout,
} from "./browser-scope.ts";

/** The scope's own key order, so a compiled body's parameters line up with it. */
const SCOPE_KEYS = [
	"page",
	"wait",
	"settle",
	"reload",
	"type",
	"candidates",
	"snapshot",
	"shot",
	"look",
	"phone",
	"restoreSignIns",
] as const;

const RUN_TOOL_NAME = "browser_run";
const SNAPSHOT_TOOL_NAME = "browser_snapshot";
const SCREENSHOT_TOOL_NAME = "browser_screenshot";

/**
 * Compiled per call rather than sandboxed.
 *
 * The code runs with this process's privileges, so these tools sit with `edit` and
 * `write` in the trusted set and are withheld in plan mode. Handing the page a
 * sandbox instead was considered and rejected: a page cannot save a screenshot or
 * hold session state, which is the whole reason the run is here and not in there.
 */
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
	...args: string[]
) => (...args: unknown[]) => Promise<unknown>;

/** Stamped on every run so a rejection's stack names the session whose code made it. */
const runSourceUrl = (sessionId: string) => `mica-browser-run-${sessionId}.js`;
const RUN_SOURCE_PATTERN = /mica-browser-run-(.+?)\.js:/;

/** Rejections waiting to be told to their session on its next browser call. */
const pendingRejections = new Map<string, string[]>();
const PENDING_PER_SESSION = 5;

/*
 * Model code runs in this process, where pi-utils exits on any unhandled rejection.
 * One missed `await` in a run, or in a helper an earlier run left on globalThis,
 * restarted the whole server: every session's turn and every service went with it.
 * The stamp survives into helpers because it names the source, not the call.
 */
const claimed = new WeakSet<Error>();

function consumeRunRejection(reason: unknown): boolean {
	if (!(reason instanceof Error)) return false;
	/* A call the run did not await, cut off with it. The run's own result already says so. */
	if (claimed.has(reason) || isRunStop(reason)) return true;
	const sessionId = reason.stack?.match(RUN_SOURCE_PATTERN)?.[1];
	if (sessionId === undefined) return false;
	claimed.add(reason);
	const message = errorMessage(reason);
	console.warn(`[browser_run] unhandled rejection in session ${sessionId}: ${message}`);
	const pending = pendingRejections.get(sessionId) ?? [];
	if (pending.length < PENDING_PER_SESSION) pending.push(message);
	pendingRejections.set(sessionId, pending);
	return true;
}

const GUARDED = Symbol("browser-run-guarded");
type RejectionListener = NodeJS.UnhandledRejectionListener & { [GUARDED]?: true };

/*
 * Every fatal handler is wrapped, not one library's hook: each pi-utils copy the
 * process loads installs its own, and when two versions were loaded, registering
 * with one still let the other exit. Bun does not route these through
 * `process.emit`, so the listeners are the only choke point. Run before each run,
 * a listener added since is caught next time.
 */
function guardRejectionListeners(): void {
	const listeners = process.listeners("unhandledRejection") as RejectionListener[];
	if (listeners.length === 0) {
		const fallback: RejectionListener = (reason) => {
			if (consumeRunRejection(reason) || process.listenerCount("unhandledRejection") !== 1) return;
			// An exit code alone would leave a live server running.
			throw reason;
		};
		fallback[GUARDED] = true;
		process.on("unhandledRejection", fallback);
	}
	for (const listener of listeners) {
		if (listener[GUARDED]) continue;
		const guarded: RejectionListener = (reason, promise) => {
			if (!consumeRunRejection(reason)) listener(reason, promise);
		};
		guarded[GUARDED] = true;
		process.removeListener("unhandledRejection", listener);
		process.on("unhandledRejection", guarded);
	}
}

type ToolResult = Exclude<HostToolResult, string>;

function withPendingRejections(sessionId: string, result: ToolResult): ToolResult {
	const pending = pendingRejections.get(sessionId);
	if (pending === undefined) return result;
	pendingRejections.delete(sessionId);
	const notes = pending.map((message) => `Note: a promise you did not await rejected: ${message}`);
	return { ...result, output: [result.output, ...notes].join("\n") };
}

type ToolOptions = {
	sessionId: string;
	services?: { list(filter: { sessionId: string }): DiagnosticService[] };
};

/**
 * Backstop for any Playwright or CDP await that never settles. A browser call that
 * hangs otherwise freezes the whole agent turn with no way out but an abort.
 */
const TOOL_DEADLINE_MS = 90_000;
/**
 * When a run's own code is stopped. The rest of the deadline is for saying where the
 * page stands: a run that hit it used to come back with nothing after 90 seconds.
 */
const RUN_BUDGET_MS = 82_000;

/** What the model gets back as text. `details` carries the trail for the UI. */
function resultFor(output: string, details: BrowserDetails, isError = false): ToolResult {
	return { output, details, isError };
}

function asRecord(params: unknown): Record<string, unknown> {
	return typeof params === "object" && params !== null ? (params as Record<string, unknown>) : {};
}

function requireString(params: unknown, key: string): string {
	const value = asRecord(params)[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`${key} is required`);
	}
	return value;
}

function optionalString(params: unknown, key: string): string | undefined {
	const value = asRecord(params)[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalScaleFactor(params: unknown): number | undefined {
	const value = asRecord(params).deviceScaleFactor;
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !(value >= 1 && value <= 4)) {
		throw new Error("deviceScaleFactor must be a number from 1 to 4");
	}
	return value;
}

/**
 * Run one tool against the session's page, with the agent marked as driving it.
 *
 * The deadline covers the whole call, including `prepare` and finding the page. A
 * tab opened on a browser whose pipe had died waited outside it for eight hours.
 *
 * `setBusy` is cleared in a `finally` because a call that threw still has to give
 * the page back. A stuck flag would lock the user out of their own browser for the
 * life of the session.
 *
 * A helper agent gets its own page instead, with no tab: it is never shown to the
 * person and never takes their page from them.
 */
async function withPage(
	registry: BrowserTabRegistry,
	options: ToolOptions,
	context: HostToolExecutionContext | undefined,
	body: (input: {
		tabId: string | undefined;
		page: Page;
		recorder: BrowserStepRecorder;
	}) => Promise<ToolResult>,
	prepare: () => Promise<string | undefined> = async () => undefined,
	control?: BrowserRunControl,
): Promise<ToolResult> {
	let tabId: string | undefined;
	let over = false;
	const run = async (): Promise<ToolResult> => {
		const note = await prepare();
		if (over) throw new Error("browser tool timed out");
		const agentId = context?.agentId;
		const opened =
			agentId === undefined
				? await registry.page(options.sessionId)
				: { tabId: undefined, page: await registry.agentPage(options.sessionId, agentId) };
		/* Past the deadline nobody clears the flag, so it must not be set. */
		if (over) throw new Error("browser tool timed out");
		tabId = opened.tabId;
		if (tabId !== undefined) registry.setBusy(tabId, true);
		const record = () => body({ ...opened, recorder: new BrowserStepRecorder(opened.page) });
		const result = withPendingRejections(
			options.sessionId,
			await (control ? control.run(opened.page, record) : record()),
		);
		return note === undefined ? result : { ...result, output: `${note}\n${result.output}` };
	};
	try {
		return await withTimeout(run(), TOOL_DEADLINE_MS, "browser tool", () => control?.abort());
	} finally {
		over = true;
		if (tabId !== undefined) registry.setBusy(tabId, false);
	}
}

/** Playwright's retry log says the same few lines over and over; the diagnosis has the point of it. */
function withoutRetries(message: string): string {
	const [head = "", log] = message.split("\nCall log:\n");
	return log === undefined ? message : `${head}\n${log.split("\n", 1)[0]?.trim()}`;
}

/**
 * Whether a failure is about the page rather than about the code. A mistyped name or a
 * bad `evaluate` body needs the message, not a description of the page.
 */
function isAboutPage(error: unknown, message: string): boolean {
	if (/ERR_CONNECTION_REFUSED|evaluate: /u.test(message)) return false;
	return !(
		error instanceof SyntaxError ||
		error instanceof TypeError ||
		error instanceof ReferenceError
	);
}

const RUN_TOOL: HostToolSpec = {
	name: RUN_TOOL_NAME,
	label: "Browser",
	sequential: true,
	promptSnippet:
		"Drive a browser by writing JavaScript with Playwright's `page`. Do everything you already know in one `browser_run`. After each step that matters, check what you expect with `wait` or a `throw`, which stops the run. Never go on past a state you did not expect, least of all before saving, sending or deleting. On a page you have not seen, read it first; never guess a selector.",
	description:
		"Run JavaScript against a real browser page and return its value. The body is an async function. In scope: `page`, this session's Playwright Page (helper agents get their own), kept between calls; `settle({ page, timeoutMs })`, which returns once the page goes quiet, or after 3 s: use it instead of `waitForTimeout`; `wait(predicate, { timeoutMs, label })`, which polls for what you expect: let it end on an error or login page too; `reload({ bustCache })`, which can skip a dev server's stale modules; `type(selector, text)`, which sends real key events, for inputs where `page.fill` loses the value; `candidates(selector)`, which lists what the page has when a selector matches nothing; `snapshot(selector?)` for an accessibility tree; `shot()` to record a still for the transcript; `look({ page, selector, clip })`, which shows you an image of `page` or another page, cropped to an element or a CSS-pixel `clip`, up to 4 in one run; and `phone()`, a Page shaped like the user's phone (374x813 at 3x, touch, safe-area insets 44 top and 16 bottom), kept between calls and signed in like `page`; and `restoreSignIns()`. A run that clicked, typed or navigated settles by itself and ends with what changed: URL, dialogs, errors, new and gone elements. So do not look again in a separate call. It misses iframes and clicks made inside `evaluate`. A failed run says what the page shows. Return a small value; it comes back as JSON. `require` is not defined, but `await import('node:fs/promises')`, `Buffer` and `fetch` are, so a run can write files. For 2x captures pass `deviceScaleFactor: 2`, not `Emulation.setDeviceMetricsOverride`; then `page.screenshot()` returns device pixels, while `shot()` and `browser_screenshot` stay their usual size. The browser starts signed in to sites the user saved under Settings > Browser sign-ins. On a login screen, call `restoreSignIns()` and reload; never sign in yourself. If it still shows login, tell the user the saved sign-in for that origin is missing or for another account.",
	parameters: {
		type: "object",
		properties: {
			code: {
				type: "string",
				description:
					"The body of an async function. `return` a value to see it. Example: `await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' }); await settle(); return await page.evaluate(() => document.title);`",
			},
			deviceScaleFactor: {
				type: "number",
				description:
					"Pixel density, from 1 (the default) to 4. Sticks until changed. A change restarts the browser, keeping the sign-in, and reopens the current URL. Anything kept on globalThis from before, such as CDP sessions or element handles, no longer works.",
			},
		},
		required: ["code"],
	},
};

const SNAPSHOT_TOOL: HostToolSpec = {
	name: SNAPSHOT_TOOL_NAME,
	label: "Browser snapshot",
	sequential: true,
	promptSnippet:
		"`browser_snapshot` reads the page as an accessibility tree. Scope it with a selector when you know where to look.",
	description:
		"Read the current page as an accessibility tree, which names roles and text rather than markup. About 3,000 tokens for a whole page. Pass a selector to read one region instead. When you already know what you are looking for, `browser_run` with a targeted `page.evaluate` costs a fraction of this.",
	parameters: {
		type: "object",
		properties: {
			selector: {
				type: "string",
				description: "Limit the reading to this element. Omit for the whole page.",
			},
		},
	},
};

const SCREENSHOT_TOOL: HostToolSpec = {
	name: SCREENSHOT_TOOL_NAME,
	label: "Browser screenshot",
	sequential: true,
	promptSnippet:
		"`browser_screenshot` captures the page. Pass `show: true` when you need to look at it yourself, otherwise it only goes to the transcript.",
	description:
		"Capture the page as an image. The picture always goes to the transcript and the browser pane, where a person can see it. You do not see it unless you pass `show: true`, because an image costs context in proportion to its pixels and most captures are for the person rather than for you. Use `show` for a question only pixels answer: whether a layout broke, whether something is drawn where you expected, whether a page looks finished. To find out what is on a page, `browser_snapshot` or a targeted read in `browser_run` cost a fraction of an image.",
	parameters: {
		type: "object",
		properties: {
			fullPage: {
				type: "boolean",
				description: "Capture the whole scrollable page rather than the visible part.",
			},
			selector: {
				type: "string",
				description: "Capture one element instead of the page.",
			},
			show: {
				type: "boolean",
				description:
					"Return the image to you as well as to the transcript. Off by default. Use it when you are going to look at the picture.",
			},
		},
	},
};

export function browserToolsFor(
	registry: BrowserTabRegistry,
	options: ToolOptions,
): HostToolRegistration[] {
	return [
		{
			...RUN_TOOL,
			execute: async (params, _signal, context) => {
				const code = requireString(params, "code");
				const deviceScaleFactor = optionalScaleFactor(params);
				/* A density change restarts the browser the person and the main agent are using. */
				if (deviceScaleFactor !== undefined && context?.agentId !== undefined) {
					throw new Error("deviceScaleFactor is not available to helper agents");
				}
				const changes = new RunChanges();
				const control = new BrowserRunControl(changes);
				const runEndsAt = Date.now() + RUN_BUDGET_MS;
				const budget = setTimeout(() => control.abort(), RUN_BUDGET_MS);
				return await withPage(
					registry,
					options,
					context,
					async ({ tabId, page, recorder }) => {
						guardRejectionListeners();
						const looks: LookImage[] = [];
						const scope = browserScopeFor(
							page,
							recorder,
							looks,
							control.signal,
							registry.authStatePath,
							runEndsAt - 1_000,
						);
						let value: unknown;
						let failure: string | undefined;
						let failedOn: Page | undefined;
						const stopped = Promise.withResolvers<never>();
						const stop = () => stopped.reject(control.signal.reason);
						control.signal.addEventListener("abort", stop, { once: true });
						try {
							const compiled = new AsyncFunction(
								...SCOPE_KEYS,
								`{\n${code}\n}\n//# sourceURL=${runSourceUrl(options.sessionId)}`,
							);
							/*
							 * The run is itself a step, so the trail is never empty. Code that only
							 * touches `page` calls no helper and would otherwise record nothing, which
							 * left the transcript row saying "0 steps" about a call that did real work.
							 */
							value = await recorder.action("run", async () => {
								/* Code that waits on no browser command does not notice the abort, so it is raced. */
								const result = await Promise.race([
									compiled(...SCOPE_KEYS.map((key) => scope[key as keyof BrowserScope])),
									stopped.promise,
								]);
								/* The code is done, so a limit reached now only ends the waiting. */
								await changes.settle(control.signal).catch(() => undefined);
								return result;
							});
						} catch (error) {
							/*
							 * A throw from model code is a result, not a crash. The message is what the
							 * model needs to write the next attempt, and the step trail keeps where it
							 * happened so the transcript can show it.
							 */
							const thrown = control.signal.aborted
								? "stopped at the 90 s limit. What it did before that still happened; look before repeating it."
								: errorMessage(error);
							const target = control.failurePage(error) ?? page;
							if (control.signal.aborted || isAboutPage(error, thrown)) failedOn = target;
							const diagnosis = await diagnoseBrowserFailure(
								thrown,
								target,
								options.services
									? () => options.services?.list({ sessionId: options.sessionId }) ?? []
									: undefined,
							);
							failure = diagnosis ? `${withoutRetries(thrown)}\n${diagnosis}` : thrown;
							if (
								error instanceof SyntaxError &&
								failure.includes("Cannot declare a const variable twice")
							) {
								failure +=
									"\nEach call has its own scope. Rename or remove the duplicate declaration within this call.";
							}
						}
						const output =
							failure === undefined
								? (JSON.stringify(value) ?? "undefined")
								: `browser_run failed: ${failure}`;
						return await control.outside(async () => {
							const state = await changes.describe(output, failedOn);
							const details = await recorder.finish(tabId);
							const text = state === "" ? output : `${output}\n${state}`;
							return {
								...resultFor(text, details, failure !== undefined),
								...(looks.length === 0 ? {} : { images: looks }),
							};
						});
					},
					async () =>
						deviceScaleFactor === undefined
							? undefined
							: await registry.setDeviceScaleFactor(options.sessionId, deviceScaleFactor),
					control,
				).finally(() => clearTimeout(budget));
			},
		},
		{
			...SNAPSHOT_TOOL,
			execute: async (params, _signal, context) =>
				await withPage(registry, options, context, async ({ tabId, page, recorder }) => {
					const selector = optionalString(params, "selector");
					try {
						const tree = await recorder.action(
							`snapshot${selector === undefined ? "" : `: ${selector}`}`,
							() => snapshotPage(page, selector),
						);
						return resultFor(tree, await recorder.finish(tabId));
					} catch (error) {
						return resultFor(
							`browser_snapshot failed: ${errorMessage(error)}`,
							await recorder.finish(tabId),
							true,
						);
					}
				}),
		},
		{
			...SCREENSHOT_TOOL,
			execute: async (params, _signal, context) =>
				await withPage(registry, options, context, async ({ tabId, page, recorder }) => {
					const fullPage = asRecord(params).fullPage === true;
					const show = asRecord(params).show === true;
					const selector = optionalString(params, "selector");
					try {
						const shot = await recorder.action("screenshot", () =>
							captureScreenshot(page, { fullPage, selector }),
						);
						/*
						 * The captured image replaces the step's thumbnail rather than sitting beside
						 * it. A screenshot the model asked for is the one worth keeping, and storing
						 * both would put the same picture in the transcript twice.
						 */
						recorder.setThumbnail(recorder.lastStepIndex, shot.data);
						const size = `${shot.width}x${shot.height}, ${Math.round(shot.bytes / 1024)}KB`;
						const details = await recorder.finish(tabId);
						if (!show) {
							/*
							 * Says plainly that the model has not seen it. The old text read like a
							 * success, so a model could believe it had looked at a page it never saw,
							 * and go on to reason about pixels that were never in front of it. A
							 * wrong belief is worse than a refusal.
							 */
							return resultFor(
								`captured ${size} for the transcript. You have not seen this image. Call again with show: true if you need to look at it.`,
								details,
							);
						}
						return {
							output: `captured ${size}`,
							details,
							isError: false,
							images: [{ type: "image" as const, mimeType: "image/jpeg", data: shot.data }],
						};
					} catch (error) {
						return resultFor(
							`browser_screenshot failed: ${errorMessage(error)}`,
							await recorder.finish(tabId),
							true,
						);
					}
				}),
		},
	];
}
