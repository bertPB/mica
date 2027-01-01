import {
	type ExecutionTarget,
	MicaError,
	type PcAccess,
	type PcGrantRef,
	type PcHost,
	type PcOperation,
	type PcRunResult,
} from "@mica/protocol";

type Socket = { send(data: string): unknown };
/** What one approval covers: a session, or a project with all its conversations. */
export type PcSubject = { id: string; title: string; project?: boolean };
/** `unknown` when the PC never said how it ended, so it may have finished, failed or still run. */
export type PcRunOutcome = PcRunResult & { unknown?: true };
/** A run nobody waits for in a turn. Its id outlives this process, and it takes the whole output. */
export type PcJobRun = { id: string; output(chunk: string): void };
type Grant = { target: ExecutionTarget; id: string; access: PcAccess };
type PendingGrant = {
	socket: Socket;
	promise: Promise<void>;
	finish(access: PcAccess, error?: string): void;
};
type Run = {
	sessionId: string;
	socket: Socket;
	finish(result: PcRunResult): void;
	lose(reason: string): void;
	output(seq: number, chunk: string): void;
};

/** A PC reads a finished copy again to compare it, which takes a while for a large one. */
const COPY_FINISH_LIMIT_MS = 15 * 60_000;
function limitOf(operation: PcOperation): number {
	if (operation.op === "shell") return operation.timeoutMs + 60_000;
	return operation.op === "copy-finish" ? COPY_FINISH_LIMIT_MS : 120_000;
}

/** The end of the output that its result overtook: the app does not wait for its last chunks. */
function unstreamed(
	{ output, truncated }: { output: string; truncated: boolean },
	length: number,
	tail: string,
): string {
	if (!truncated) return output.slice(length);
	const last = tail.slice(-2048);
	const at = last ? output.lastIndexOf(last) : -1;
	return at < 0 ? output : output.slice(at + last.length);
}

export class PcAccessService {
	#hosts = new Map<string, { socket: Socket; host: PcHost; runner: boolean }>();
	/** Connections of programs that can copy files. Those from before that never say so. */
	#copying = new WeakSet<Socket>();
	/** Connections of machines whose screen agents may operate. */
	#screens = new WeakSet<Socket>();
	/** Those machines, also while they are away, so that a short break takes no tool from a thread. */
	#screenDevices = new Set<string>();
	#grants = new Map<string, Grant>();
	#waiting = new Map<string, PendingGrant>();
	#runs = new Map<string, Run>();
	/** Runs given up here that a PC may still have, until the time their own limit ends them. */
	#abandoned = new Map<string, { deviceId: string; until: number }>();

	constructor(
		private readonly publish: (
			event:
				| { type: "pc.hosts.changed"; hosts: PcHost[] }
				| { type: "pc.access.changed"; sessionId: string; access: PcAccess },
		) => void,
		/** A machine offers its screen for the first time since this server started. */
		private readonly onScreen: () => void = () => {},
	) {}

	list() {
		return {
			hosts: [...this.#hosts.values()].map(({ host }) => host),
			access: Object.fromEntries([...this.#grants].map(([id, grant]) => [id, grant.access])),
		};
	}

	host(deviceId: string) {
		return this.#hosts.get(deviceId)?.host;
	}

	access(id: string): PcAccess {
		return this.#grants.get(id)?.access ?? "none";
	}

	register(
		socket: Socket,
		host: PcHost,
		reported: PcGrantRef[],
		targetFor: (sessionId: string) => ExecutionTarget | undefined,
		/** `mica-runner`, and not a desktop app from before it did this work. */
		runner = false,
	) {
		const previous = this.#hosts.get(host.deviceId);
		if (previous && previous.socket !== socket) {
			// They would take the PC from each other and end what runs there.
			if (previous.runner && !runner)
				throw new MicaError("invalid_state", "mica-runner already offers this PC");
			this.disconnect(previous.socket);
		}
		this.#hosts.set(host.deviceId, { socket, host, runner });
		this.#noteScreens();
		for (const [sessionId, grant] of this.#grants) {
			if (grant.target.deviceId !== host.deviceId || grant.access !== "granted") continue;
			if (!host.allowed) this.revoke(sessionId);
			// A restart of the app loses its approvals. Nobody refused, so the next use asks again.
			else if (!reported.some((ref) => ref.sessionId === sessionId && ref.grantId === grant.id))
				this.#set(sessionId, { ...grant, access: "none" });
		}
		for (const ref of reported) {
			const grant = this.#grants.get(ref.sessionId);
			if (grant?.id === ref.grantId && (grant.access === "granted" || grant.access === "waiting"))
				continue;
			const target = targetFor(ref.sessionId);
			if (!grant && host.allowed && target?.deviceId === host.deviceId) {
				this.#set(ref.sessionId, { target, id: ref.grantId, access: "granted" });
				continue;
			}
			// Ended here while the PC was away, or the session is gone: the PC must let go too.
			socket.send(JSON.stringify({ kind: "pc-grant-revoke", ...ref }));
		}
		for (const [requestId, { deviceId, until }] of this.#abandoned) {
			if (until < Date.now()) this.#abandoned.delete(requestId);
			else if (deviceId === host.deviceId) this.#cancel(socket, requestId);
		}
		this.publish({ type: "pc.hosts.changed", hosts: this.list().hosts });
	}

	offerCopy(socket: Socket) {
		this.#copying.add(socket);
	}

	offerScreen(socket: Socket) {
		this.#screens.add(socket);
		this.#noteScreens();
	}

	/** The machine and its offer can arrive in either order, because commands are handled side by side. */
	#noteScreens() {
		for (const [deviceId, { socket }] of this.#hosts) {
			if (!this.#screens.has(socket) || this.#screenDevices.has(deviceId)) continue;
			this.#screenDevices.add(deviceId);
			this.onScreen();
		}
	}

	offersScreen(deviceId: string): boolean {
		return this.#screenDevices.has(deviceId);
	}

	/** Differs once the PC has connected again. Undefined while it is away. */
	connection(deviceId: string): object | undefined {
		return this.#hosts.get(deviceId)?.socket;
	}

	/**
	 * Stop a run whose result can no longer arrive, now or when its PC is back. Otherwise it
	 * goes on there with nobody able to see or stop it.
	 */
	abandon(deviceId: string, requestId: string, until: number) {
		this.#abandoned.set(requestId, { deviceId, until });
		const entry = this.#hosts.get(deviceId);
		if (entry) this.#cancel(entry.socket, requestId);
	}

	/** Its device was revoked and can never report again, so what it was allowed ends first. */
	revokeHost(socket: Socket) {
		for (const [deviceId, entry] of this.#hosts)
			if (entry.socket === socket)
				for (const [sessionId, { target, access }] of this.#grants)
					if (target.deviceId === deviceId && (access === "granted" || access === "waiting"))
						this.revoke(sessionId);
	}

	#cancel(socket: Socket, requestId: string) {
		socket.send(JSON.stringify({ kind: "pc-run-cancel", requestId }));
	}

	disconnect(socket: Socket) {
		for (const [id, entry] of this.#hosts) {
			if (entry.socket !== socket) continue;
			this.#hosts.delete(id);
			for (const pending of this.#waiting.values())
				if (pending.socket === socket)
					pending.finish("none", `${entry.host.name} disconnected before approving access.`);
			for (const run of this.#runs.values())
				if (run.socket === socket) run.lose(`${entry.host.name} disconnected while this ran.`);
			this.publish({ type: "pc.hosts.changed", hosts: this.list().hosts });
		}
	}

	#set(sessionId: string, grant: Grant) {
		const previous = this.#grants.get(sessionId)?.access ?? "none";
		this.#grants.set(sessionId, grant);
		if (previous !== grant.access)
			this.publish({ type: "pc.access.changed", sessionId, access: grant.access });
	}

	reset(sessionId: string) {
		const grant = this.#grants.get(sessionId);
		if (grant?.access === "denied" || grant?.access === "ended")
			this.#set(sessionId, { ...grant, access: "none" });
	}

	revoke(sessionId: string, target?: ExecutionTarget) {
		const grant = this.#grants.get(sessionId);
		if (!grant) {
			if (target) this.#set(sessionId, { target, id: crypto.randomUUID(), access: "ended" });
			return;
		}
		this.#hosts
			.get(grant.target.deviceId)
			?.socket.send(JSON.stringify({ kind: "pc-grant-revoke", sessionId, grantId: grant.id }));
		this.#waiting.get(sessionId)?.finish("ended", "PC access was revoked.");
		this.#set(sessionId, { ...grant, access: "ended" });
		for (const run of this.#runs.values())
			if (run.sessionId === sessionId)
				run.finish({ status: "error", message: "PC access was revoked." });
	}

	/** Stops what runs under an access that stays. */
	stopRuns(sessionId: string): void {
		for (const [requestId, run] of this.#runs)
			if (run.sessionId === sessionId) this.#cancel(run.socket, requestId);
	}

	end(socket: Socket, { sessionId, grantId }: PcGrantRef) {
		const grant = this.#grants.get(sessionId);
		if (grant?.id !== grantId || this.#hosts.get(grant.target.deviceId)?.socket !== socket)
			return false;
		this.revoke(sessionId);
		return true;
	}

	resolveGrant(socket: Socket, { sessionId, grantId }: PcGrantRef, allowed: boolean) {
		const pending = this.#waiting.get(sessionId);
		const grant = this.#grants.get(sessionId);
		if (!pending || pending.socket !== socket || grant?.id !== grantId) return false;
		pending.finish(
			allowed ? "granted" : "denied",
			allowed ? undefined : `Access to ${grant.target.deviceName} was denied on the PC.`,
		);
		return true;
	}

	/** Wait until the user has allowed this, asking on the PC when nobody has yet. */
	async ensureGrant(
		{ id: sessionId, title, project }: PcSubject,
		target: ExecutionTarget,
		signal?: AbortSignal,
	) {
		signal?.throwIfAborted();
		const grant = this.#grants.get(sessionId);
		if (grant?.access === "denied" || grant?.access === "ended")
			throw new Error(
				`Access to ${target.deviceName} was ${grant.access}. Send another prompt to request access again.`,
			);
		const entry = this.#hosts.get(target.deviceId);
		if (!entry)
			throw new Error(
				`${target.deviceName} is not connected. mica-runner has to be running there. Opening the mica app on that PC starts it, if agent sessions are allowed in its settings.`,
			);
		if (!entry.host.allowed)
			throw new Error(`Agent sessions are turned off on ${target.deviceName}.`);
		if (grant?.access === "granted") return;
		let pending = this.#waiting.get(sessionId);
		if (!pending) {
			const id = crypto.randomUUID();
			const expiresAt = Date.now() + 300_000;
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const finish = (access: PcAccess, error?: string) => {
				clearTimeout(timer);
				this.#waiting.delete(sessionId);
				this.#set(sessionId, { target, id, access });
				if (error) reject(new Error(error));
				else resolve();
			};
			const timer = setTimeout(
				() => finish("none", `Approval on ${target.deviceName} timed out.`),
				300_000,
			);
			pending = { socket: entry.socket, promise, finish };
			this.#waiting.set(sessionId, pending);
			this.#set(sessionId, { target, id, access: "waiting" });
			entry.socket.send(
				JSON.stringify({
					kind: "pc-grant-request",
					sessionId,
					grantId: id,
					sessionTitle: title.slice(0, 200),
					...(project ? { project } : {}),
					expiresAt,
				}),
			);
		}
		const abort = () => {
			if (this.#waiting.get(sessionId) !== pending) return;
			entry.socket.send(
				JSON.stringify({
					kind: "pc-grant-revoke",
					sessionId,
					grantId: this.#grants.get(sessionId)?.id,
				}),
			);
			pending.finish("none", "PC approval was canceled.");
		};
		signal?.addEventListener("abort", abort, { once: true });
		try {
			await pending.promise;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	async run(
		subject: PcSubject,
		target: ExecutionTarget,
		operation: PcOperation,
		signal?: AbortSignal,
		onUpdate?: (tail: string) => void,
		job?: PcJobRun,
	): Promise<PcRunOutcome> {
		const sessionId = subject.id;
		await this.ensureGrant(subject, target, signal);
		const grant = this.#grants.get(sessionId);
		const entry = this.#hosts.get(target.deviceId);
		if (signal?.aborted) return { status: "cancelled" };
		if (grant?.access !== "granted" || !entry?.host.allowed) return { status: "no-grant" };
		const { socket } = entry;
		if (operation.op.startsWith("copy-") && !this.#copying.has(socket))
			return {
				status: "error",
				message: `mica on ${target.deviceName} is too old to copy files. Commands still work there. Ask the user to update it: install the current desktop app there, or mica-runner.exe on a PC without the app. In the agents' VM, that means running Setup-MicaVm.ps1 with the new mica-runner.exe next to it.`,
			};
		if (operation.op.startsWith("screen-") && !this.#screens.has(socket))
			return {
				status: "error",
				message: `The screen of ${target.deviceName} cannot be operated now. Commands still work there. Ask the user to run Setup-MicaVm.ps1 for it again, with the current mica-runner.exe next to it.`,
			};
		const requestId = job?.id ?? crypto.randomUUID();
		const limitMs = limitOf(operation);
		const until = Date.now() + limitMs;
		return new Promise((resolve) => {
			let seq = 0;
			let tail = "";
			let length = 0;
			let updateTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (result: PcRunOutcome) => {
				this.#runs.delete(requestId);
				clearTimeout(timer);
				clearTimeout(updateTimer);
				signal?.removeEventListener("abort", abort);
				resolve(result);
			};
			const lose = (reason: string) => {
				finish({
					status: "error",
					message: `${reason} The outcome is unknown and it was not retried; check before running it again.`,
					unknown: true,
				});
				this.abandon(target.deviceId, requestId, until);
			};
			let timer = setTimeout(() => lose(`${target.deviceName} did not return a result.`), limitMs);
			const abort = () => {
				clearTimeout(timer);
				timer = setTimeout(
					() => lose(`${target.deviceName} did not confirm that this stopped.`),
					10_000,
				);
				this.#cancel(socket, requestId);
			};
			this.#runs.set(requestId, {
				sessionId,
				socket,
				finish: (result) => {
					if (job && result.status === "ok" && result.op === "shell") {
						const rest = unstreamed(result, length, tail);
						if (rest) job.output(rest);
					}
					finish(result);
				},
				lose,
				output: (incoming, chunk) => {
					if (incoming !== seq) return;
					seq++;
					length += chunk.length;
					job?.output(chunk);
					tail = (tail + chunk).slice(-16 * 1024);
					if (onUpdate && !updateTimer)
						updateTimer = setTimeout(() => {
							updateTimer = undefined;
							onUpdate(tail);
						}, 250);
				},
			});
			signal?.addEventListener("abort", abort, { once: true });
			socket.send(
				JSON.stringify({
					kind: "pc-run-request",
					requestId,
					sessionId,
					grantId: grant.id,
					operation,
				}),
			);
		});
	}

	output(socket: Socket, requestId: string, seq: number, chunk: string) {
		const run = this.#runs.get(requestId);
		if (!run || run.socket !== socket) return false;
		run.output(seq, chunk);
		return true;
	}

	resolveRun(socket: Socket, requestId: string, result: PcRunResult) {
		const run = this.#runs.get(requestId);
		if (!run || run.socket !== socket) return false;
		run.finish(result);
		return true;
	}
}
