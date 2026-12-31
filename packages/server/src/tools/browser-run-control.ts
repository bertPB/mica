import { AsyncLocalStorage } from "node:async_hooks";
import type { Page } from "playwright-core";

type ChannelOwner = { _type: string; _page?: Page; _frame?: { _page?: Page } };
type Send = (
	owner: ChannelOwner,
	method: string,
	params: unknown,
	options: { signal?: AbortSignal },
) => Promise<unknown>;

type TimeoutSettings = {
	[K in "timeout" | "navigationTimeout"]: (options: { signal?: AbortSignal }) => {
		timeout: number;
		signal?: AbortSignal;
	};
};

/** The channel commands that can change a page. Reads and `evaluate` are not among them. */
const ACTIONS =
	/^(?:goto|reload|goBack|goForward|setContent|click|dblclick|tap|dragAndDrop|drop|fill|press|type|check|uncheck|hover|selectOption|setInputFiles|dispatchEvent|keyboard\w+|mouse\w+|touchscreenTap)$/u;

/** Told about every action a run sends, before and after it. */
export type ActionObserver = {
	beforeAction(page: Page): Promise<void>;
	afterAction(page: Page): void;
};

function pageOf(owner: ChannelOwner): Page | undefined {
	return owner._type === "Page" ? (owner as unknown as Page) : (owner._page ?? owner._frame?._page);
}

/** What a run is stopped with. Playwright and timers wrap it in an error of their own. */
class RunStopped extends Error {}

export function isRunStop(error: Error): boolean {
	return error instanceof RunStopped || error.cause instanceof RunStopped;
}

const activeRun = new AsyncLocalStorage<BrowserRunControl>();
const installed = new WeakSet<object>();
const instrumentedSettings = new WeakSet<object>();

export class BrowserRunControl {
	readonly #controller = new AbortController();
	readonly #failedPages = new WeakMap<object, Page>();
	readonly #runSignal: AbortSignal;
	readonly #observer: ActionObserver | undefined;

	constructor(observer?: ActionObserver) {
		this.#observer = observer;
		const parent = activeRun.getStore();
		this.#runSignal = parent
			? AbortSignal.any([parent.#runSignal, this.#controller.signal])
			: this.#controller.signal;
	}

	get signal(): AbortSignal {
		return this.#runSignal;
	}

	abort(): void {
		this.#controller.abort(new RunStopped("browser tool timed out"));
	}

	throwIfAborted(): void {
		this.#runSignal.throwIfAborted();
	}

	failurePage(error: unknown): Page | undefined {
		return typeof error === "object" && error !== null ? this.#failedPages.get(error) : undefined;
	}

	/** Run something that must still reach the browser after this run was aborted. */
	outside<T>(body: () => T): T {
		return activeRun.exit(body);
	}

	#signal(existing?: AbortSignal): AbortSignal {
		const signal = this.#runSignal;
		return existing && existing !== signal ? AbortSignal.any([signal, existing]) : signal;
	}

	run<T>(page: Page, body: () => T): T {
		// Playwright 1.63 has abort hooks for both channel commands and local event
		// waiters. Scope the injected signal to this run, not the shared tab.
		const { _connection: connection, _timeoutSettings: settings } = page as Page & {
			_connection?: { sendMessageToServer: Send };
			_timeoutSettings?: TimeoutSettings;
		};
		if (settings) {
			const prototype: TimeoutSettings = Object.getPrototypeOf(settings);
			if (!instrumentedSettings.has(prototype)) {
				for (const key of ["timeout", "navigationTimeout"] as const) {
					const get = prototype[key];
					prototype[key] = function (options) {
						const result = get.call(this, options);
						const run = activeRun.getStore();
						return run ? { ...result, signal: run.#signal(result.signal) } : result;
					};
				}
				instrumentedSettings.add(prototype);
			}
		}
		if (connection && !installed.has(connection)) {
			const send = connection.sendMessageToServer.bind(connection);
			connection.sendMessageToServer = async (owner, method, params, options) => {
				const run = activeRun.getStore();
				if (!run || method === "__waitInfo__") return send(owner, method, params, options);
				const signal = run.#signal(options.signal);
				signal.throwIfAborted();
				const page = pageOf(owner);
				const observer = page && ACTIONS.test(method) ? run.#observer : undefined;
				if (page && observer) await observer.beforeAction(page);
				try {
					return await send(owner, method, params, {
						...options,
						signal,
					});
				} catch (error) {
					if (page && typeof error === "object" && error !== null)
						run.#failedPages.set(error, page);
					throw error;
				} finally {
					if (page && observer) observer.afterAction(page);
				}
			};
			installed.add(connection);
		}
		return activeRun.run(this, body);
	}
}
