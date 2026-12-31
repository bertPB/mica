/**
 * A mica-owned local session-title worker.
 *
 * The worker protocol and lifecycle follow the tiny-model implementation in
 * @oh-my-pi/pi-coding-agent, but the model cache and server integration belong to
 * mica. Keeping ONNX Runtime in a child process avoids native finalizers in
 * the server process.
 */
import type { DiagnosticLogger } from "../logging.ts";

export const TINY_TITLE_MODEL_KEY = "lfm2-700m";
const TINY_TITLE_LOAD_TIMEOUT_MS = 5 * 60_000;
const TINY_TITLE_GENERATE_TIMEOUT_MS = 30_000;
/*
 * The model peaks around 1.2 GB and titles only new sessions, so between them it sat
 * resident and was pushed to swap. Reloading takes a few seconds.
 * Keep to small-vocabulary models: prefill logits scale with vocabulary size, so
 * Llama-3.2-1B and Qwen 0.5B-0.6B peaked near 4 GB on the same prompt.
 */
const TINY_TITLE_IDLE_RELEASE_MS = 2 * 60_000;

export type TinyTitleWorkerRequest =
	| { type: "load"; id: string; cacheDir: string }
	| { type: "generate"; id: string; cacheDir: string; message: string };

export type TinyTitleWorkerResponse =
	| { type: "ready"; id: string }
	| { type: "title"; id: string; title: string | null }
	| { type: "error"; id: string; error: string };

type TinyTitleWorker = {
	send: (message: TinyTitleWorkerRequest) => void;
	kill: () => void;
	exited: Promise<number>;
	ref: () => void;
	unref: () => void;
};

type WorkerCallbacks = {
	onMessage: (message: TinyTitleWorkerResponse) => void;
	onExit: (exitCode: number | null, signalCode: number | null) => void;
};

/** Injectable only so the parent lifecycle can be tested without downloading a model. */
export type TinyTitleWorkerFactory = (callbacks: WorkerCallbacks) => TinyTitleWorker;

type WorkerState = {
	handle: TinyTitleWorker;
	intentionalExit: boolean;
};

type PendingRequest =
	| { kind: "load"; timer: ReturnType<typeof setTimeout>; resolve: (ok: boolean) => void }
	| {
			kind: "generate";
			timer: ReturnType<typeof setTimeout>;
			resolve: (title: string | null) => void;
	  };

function parentEnvironment(): Record<string, string> {
	const environment: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value !== undefined) environment[name] = value;
	}
	// Match the native-loader escape hatch used by the existing inference workers.
	if (process.platform === "linux") {
		const nativePath = environment.OMP_NATIVE_LIBRARY_PATH;
		if (nativePath) {
			environment.LD_LIBRARY_PATH = environment.LD_LIBRARY_PATH
				? `${environment.LD_LIBRARY_PATH}:${nativePath}`
				: nativePath;
		}
	}
	return environment;
}

function defaultWorkerFactory({ onMessage, onExit }: WorkerCallbacks): TinyTitleWorker {
	const workerPath = Bun.resolveSync("./tiny-title-worker.ts", import.meta.dir);
	const proc = Bun.spawn({
		cmd: [process.execPath, workerPath],
		env: parentEnvironment(),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		serialization: "advanced",
		ipc(message) {
			onMessage(message as TinyTitleWorkerResponse);
		},
		onExit(_proc, exitCode, signalCode) {
			onExit(exitCode, signalCode);
		},
	});
	return {
		send: (message) => proc.send(message),
		kill: () => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// The worker may have exited while the server was stopping.
			}
		},
		exited: proc.exited,
		ref: () => proc.ref(),
		unref: () => proc.unref(),
	};
}

export type TinyTitleServiceOptions = {
	/** Mica-owned cache directory for the model files. */
	cacheDir: string;
	diagnostics?: DiagnosticLogger;
	spawnWorker?: TinyTitleWorkerFactory;
	idleReleaseMs?: number;
};

/** One local title worker shared by every session in one server process. */
export class TinyTitleService {
	#options: TinyTitleServiceOptions;
	#spawnWorker: TinyTitleWorkerFactory;
	#worker: WorkerState | undefined;
	#pending = new Map<string, PendingRequest>();
	#nextRequestId = 0;
	#warmup: Promise<boolean> | undefined;
	// ponytail: disable after a worker fault; retry only if transient recovery is needed.
	#unavailable = false;
	#closed = false;
	#refed = false;
	#idleTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: TinyTitleServiceOptions) {
		this.#options = options;
		this.#spawnWorker = options.spawnWorker ?? defaultWorkerFactory;
	}

	/** Spawn and load the model without delaying server readiness. */
	start(): void {
		if (this.#closed || this.#unavailable || this.#warmup) return;
		let worker: WorkerState;
		try {
			worker = this.#ensureWorker();
		} catch (error) {
			if (!this.#unavailable) this.#disable(error);
			return;
		}
		const startedAt = performance.now();
		const warmup = this.#requestLoad(worker);
		this.#warmup = warmup;
		void warmup.then((ok) => {
			if (ok) {
				this.#options.diagnostics?.info("tiny_title.ready", {
					model: TINY_TITLE_MODEL_KEY,
					elapsedMs: Math.round(performance.now() - startedAt),
				});
			}
		});
	}

	async generate(message: string): Promise<string | null> {
		if (this.#closed || this.#unavailable) return null;
		this.start();
		if (!(await this.#warmup) || this.#closed || this.#unavailable) return null;
		let worker: WorkerState;
		try {
			worker = this.#ensureWorker();
		} catch (error) {
			if (!this.#unavailable) this.#disable(error);
			return null;
		}
		return this.#requestTitle(worker, message);
	}

	async stop(): Promise<void> {
		this.#closed = true;
		clearTimeout(this.#idleTimer);
		const worker = this.#worker;
		this.#worker = undefined;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			if (pending.kind === "load") pending.resolve(false);
			else pending.resolve(null);
		}
		this.#pending.clear();
		this.#refed = false;
		if (!worker) return;
		worker.intentionalExit = true;
		worker.handle.kill();
		await worker.handle.exited.catch(() => undefined);
	}

	#ensureWorker(): WorkerState {
		if (this.#worker) return this.#worker;
		const state = {
			handle: undefined as unknown as TinyTitleWorker,
			intentionalExit: false,
		};
		let earlyExit: { exitCode: number | null; signalCode: number | null } | undefined;
		state.handle = this.#spawnWorker({
			onMessage: (message) => this.#handleMessage(message),
			onExit: (exitCode, signalCode) => {
				if (state.handle) this.#handleExit(state, exitCode, signalCode);
				else earlyExit = { exitCode, signalCode };
			},
		});
		this.#worker = state;
		if (earlyExit) {
			this.#handleExit(state, earlyExit.exitCode, earlyExit.signalCode);
			throw new Error("tiny title worker exited during startup");
		}
		state.handle.unref();
		return state;
	}

	#requestLoad(worker: WorkerState): Promise<boolean> {
		const id = this.#newRequestId();
		return new Promise((resolve) => {
			const timer = setTimeout(() => this.#timeoutRequest(id), TINY_TITLE_LOAD_TIMEOUT_MS);
			this.#pending.set(id, { kind: "load", timer, resolve });
			this.#syncWorkerRef();
			this.#send(worker, { type: "load", id, cacheDir: this.#options.cacheDir });
		});
	}

	#requestTitle(worker: WorkerState, message: string): Promise<string | null> {
		const id = this.#newRequestId();
		return new Promise((resolve) => {
			const timer = setTimeout(() => this.#timeoutRequest(id), TINY_TITLE_GENERATE_TIMEOUT_MS);
			this.#pending.set(id, { kind: "generate", timer, resolve });
			this.#syncWorkerRef();
			this.#send(worker, {
				type: "generate",
				id,
				cacheDir: this.#options.cacheDir,
				message,
			});
		});
	}

	#timeoutRequest(id: string): void {
		const pending = this.#pending.get(id);
		if (!pending) return;
		this.#pending.delete(id);
		if (pending.kind === "load") pending.resolve(false);
		else pending.resolve(null);
		this.#syncWorkerRef();
		const worker = this.#worker;
		if (worker) {
			// A stalled request blocks the worker queue, so kill it rather than queueing forever.
			this.#failWorker(
				worker,
				new Error(`tiny title ${pending.kind === "load" ? "model load" : "generation"} timed out`),
			);
		}
	}

	#newRequestId(): string {
		this.#nextRequestId += 1;
		return String(this.#nextRequestId);
	}

	#send(worker: WorkerState, message: TinyTitleWorkerRequest): void {
		try {
			worker.handle.send(message);
		} catch (error) {
			this.#failWorker(worker, error);
		}
	}

	#handleMessage(message: TinyTitleWorkerResponse): void {
		const worker = this.#worker;
		if (!worker) return;
		if (typeof message !== "object" || message === null || typeof message.id !== "string") {
			this.#failWorker(worker, new Error("tiny title worker returned malformed IPC data"));
			return;
		}
		const pending = this.#pending.get(message.id);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.#pending.delete(message.id);
		this.#syncWorkerRef();
		if (message.type === "ready" && pending.kind === "load") {
			pending.resolve(true);
			return;
		}
		if (message.type === "title" && pending.kind === "generate") {
			pending.resolve(message.title);
			return;
		}
		if (message.type === "error" && pending.kind === "generate") {
			pending.resolve(null);
			this.#options.diagnostics?.warn("tiny_title.generation_failed", {
				model: TINY_TITLE_MODEL_KEY,
				errorMessage: message.error,
			});
			return;
		}
		if (pending.kind === "load") pending.resolve(false);
		else pending.resolve(null);
		this.#failWorker(
			worker,
			new Error(
				message.type === "error" ? message.error : "tiny title worker returned an invalid response",
			),
		);
	}

	#handleExit(worker: WorkerState, exitCode: number | null, signalCode: number | null): void {
		if (worker.intentionalExit || this.#worker !== worker) return;
		this.#failWorker(
			worker,
			new Error(
				`${TINY_TITLE_MODEL_KEY} worker exited with ${
					exitCode === null ? `signal ${signalCode ?? "unknown"}` : `code ${exitCode}`
				}`,
			),
		);
	}

	#failWorker(worker: WorkerState, error: unknown): void {
		if (this.#worker !== worker) return;
		this.#worker = undefined;
		this.#unavailable = true;
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			if (pending.kind === "load") pending.resolve(false);
			else pending.resolve(null);
		}
		this.#pending.clear();
		this.#refed = false;
		this.#options.diagnostics?.warn("tiny_title.unavailable", {
			model: TINY_TITLE_MODEL_KEY,
			errorMessage: error instanceof Error ? error.message : String(error),
		});
		worker.intentionalExit = true;
		try {
			worker.handle.kill();
		} catch {
			// The worker may have exited while the error was being reported.
		}
	}

	#disable(error: unknown): void {
		this.#unavailable = true;
		this.#options.diagnostics?.warn("tiny_title.unavailable", {
			model: TINY_TITLE_MODEL_KEY,
			errorMessage: error instanceof Error ? error.message : String(error),
		});
	}

	#releaseWhenIdle(): void {
		clearTimeout(this.#idleTimer);
		this.#idleTimer = undefined;
		if (this.#pending.size > 0 || this.#worker === undefined) return;
		this.#idleTimer = setTimeout(() => {
			this.#idleTimer = undefined;
			const worker = this.#worker;
			if (!worker || this.#pending.size > 0) return;
			this.#worker = undefined;
			this.#warmup = undefined;
			this.#refed = false;
			worker.intentionalExit = true;
			worker.handle.kill();
		}, this.#options.idleReleaseMs ?? TINY_TITLE_IDLE_RELEASE_MS);
		this.#idleTimer.unref?.();
	}

	#syncWorkerRef(): void {
		const worker = this.#worker;
		if (!worker) return;
		const shouldRef = this.#pending.size > 0;
		this.#releaseWhenIdle();
		if (shouldRef === this.#refed) return;
		this.#refed = shouldRef;
		try {
			if (shouldRef) worker.handle.ref();
			else worker.handle.unref();
		} catch (error) {
			this.#failWorker(worker, error);
		}
	}
}
