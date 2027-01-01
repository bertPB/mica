import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	type GitHubWatch,
	type GitHubWatchStatus,
	isAwaited,
	MicaError,
	type ThreadReport,
} from "@mica/protocol";
import type { GitHubWatchTarget } from "./client.ts";

export type CommandWatchTarget = {
	kind: "command";
	command: string;
	cwd: string;
	everyMs: number;
	timeoutMs: number;
};
/** Has no timeout of its own: the service manager ends the job, and this watch ends with it. */
type JobWatchTarget = { kind: "job"; serviceId: string; command: string };
export type WatchTarget = GitHubWatchTarget | CommandWatchTarget | JobWatchTarget;
/** Only ever delivered, never polled or listed: a thread's report, or a word about a silent job. */
type ReportTarget = { kind: "thread" } | { kind: "silence"; job: JobWatchTarget };
/** A running job that prints nothing. Its session is woken each time the level is a new high. */
export type JobSilence = { level: number; since: number; output: string };

type Options = {
	path: string;
	poll(
		target: WatchTarget,
	): Promise<{ status: GitHubWatchStatus; detail?: string; silence?: JobSilence }>;
	deliver(
		sessionId: string,
		watch: GitHubWatch,
		probe: boolean,
	): Promise<"deferred" | "started" | "settled">;
	changed(sessionId: string): void;
	now?: () => number;
	intervalMs?: number;
	expiryMs?: number;
};

type Entry = {
	sessionId: string;
	target: WatchTarget | ReportTarget;
	lastOutput?: string;
	/** The highest level of silence the session was woken for. */
	silenceLevel?: number;
	watch: GitHubWatch;
	errors: number;
	nextPoll: number;
	outbox?: { attempts: number; next: number; dispatching?: boolean };
};

const isReport = (target: Entry["target"]): target is ReportTarget =>
	target.kind === "thread" || target.kind === "silence";

function targetKey(target: Entry["target"]): string {
	if (isReport(target)) return target.kind;
	if (target.kind === "job") return JSON.stringify([target.kind, target.serviceId]);
	if (target.kind === "command") return JSON.stringify([target.kind, target.cwd, target.command]);
	return JSON.stringify(
		target.kind === "pull"
			? [
					target.kind,
					target.ref.owner.toLowerCase(),
					target.ref.repo.toLowerCase(),
					target.ref.number,
					target.sha.toLowerCase(),
				]
			: [
					target.kind,
					target.owner.toLowerCase(),
					target.repo.toLowerCase(),
					target.runId,
					target.attempt,
				],
	);
}

export class GitHubWatches {
	private entries: Entry[] = [];
	private queue = Promise.resolve();
	private loaded = false;
	private active?: object;
	private timer?: ReturnType<typeof setTimeout>;
	private polls = new Set<string>();
	private deliveries = new Map<string, Promise<void>>();
	private readonly now: () => number;
	private readonly interval: number;
	private readonly deliveryInterval: number;
	private readonly expiry: number;

	constructor(private readonly options: Options) {
		this.now = options.now ?? Date.now;
		this.interval = options.intervalMs ?? 60_000;
		this.deliveryInterval = Math.min(this.interval, 5_000);
		this.expiry = options.expiryMs ?? 48 * 60 * 60_000;
	}

	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(async () => {
			if (!this.loaded) {
				try {
					this.entries = JSON.parse(await readFile(this.options.path, "utf8"));
					if (!Array.isArray(this.entries)) throw new Error("Invalid GitHub watch store");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				this.loaded = true;
			}
			return fn();
		});
		this.queue = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	private async save(entries: Entry[], changed: Iterable<string> = []): Promise<void> {
		const temp = `${this.options.path}.${randomUUID()}.tmp`;
		await mkdir(dirname(this.options.path), { recursive: true });
		try {
			await writeFile(temp, JSON.stringify(entries), { mode: 0o600 });
			await rename(temp, this.options.path);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => {});
			throw error;
		}
		this.entries = entries;
		for (const session of new Set(changed)) {
			try {
				this.options.changed(session);
			} catch {
				/* Notification is not persistence. */
			}
		}
	}

	async start(): Promise<void> {
		if (!this.active) this.active = {};
		const active = this.active;
		try {
			await this.serialize(async () => {});
		} catch (error) {
			if (this.active === active) await this.stop();
			throw error;
		}
		if (this.active === active) this.schedule(0);
	}

	async stop(): Promise<void> {
		this.active = undefined;
		clearTimeout(this.timer);
		await Promise.all(this.deliveries.values());
	}

	private schedule(delay: number): void {
		const active = this.active;
		if (!active) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.schedule(this.deliveryInterval);
			void this.serialize(() => this.reconcile(active)).catch((error) =>
				console.error("GitHub watch reconciliation failed", error),
			);
		}, delay);
		this.timer.unref();
	}

	pollJobSoon(serviceId: string): void {
		void this.serialize(async () => {
			const entry = this.entries.find(
				({ target }) => target.kind === "job" && target.serviceId === serviceId,
			);
			if (entry?.watch.status !== "pending") return;
			entry.nextPoll = this.now();
			this.schedule(0);
		}).catch((error) => console.error("Could not schedule job watch", error));
	}

	register(
		sessionId: string,
		prepared:
			| { target: GitHubWatchTarget; url: string; label: string }
			| { target: CommandWatchTarget | JobWatchTarget; url?: undefined; label: string },
	): Promise<GitHubWatch> {
		return this.serialize(async () => {
			const key = targetKey(prepared.target);
			const matching = this.entries.filter((entry) => targetKey(entry.target) === key);
			const duplicate = matching.find(
				(entry) =>
					entry.sessionId === sessionId && (entry.watch.status === "pending" || entry.outbox),
			);
			if (duplicate) return { ...duplicate.watch };
			const pending =
				prepared.target.kind === "command"
					? undefined
					: matching.find((entry) => entry.watch.status === "pending");
			const watch: GitHubWatch = {
				id: prepared.target.kind === "job" ? prepared.target.serviceId : randomUUID(),
				...(prepared.target.kind === "job" ? { job: true } : {}),
				...(prepared.target.kind === "command" || prepared.target.kind === "job"
					? { command: prepared.target.command }
					: { url: prepared.url }),
				label: prepared.label,
				status: "pending",
				createdAt: this.now(),
			};
			let entries = this.entries;
			const changed = [sessionId];
			if (entries.length >= 1_000) {
				const oldest = entries
					.filter((entry) => !entry.outbox && entry.watch.finishedAt !== undefined)
					.sort((a, b) => a.watch.finishedAt! - b.watch.finishedAt!)[0];
				if (!oldest) throw new Error("GitHub watch capacity reached");
				entries = entries.filter((entry) => entry !== oldest);
				changed.push(oldest.sessionId);
			}
			await this.save(
				[
					...entries,
					{
						sessionId,
						target: structuredClone(prepared.target),
						watch,
						errors: pending?.errors ?? 0,
						nextPoll: pending?.nextPoll ?? this.now(),
					},
				],
				changed,
			);
			this.schedule(0);
			return { ...watch };
		});
	}

	/** Deliver a result that is already known, with the retries and receipts of a watch. */
	report(
		sessionId: string,
		{ thread, status, detail }: { thread: ThreadReport; status: GitHubWatchStatus; detail: string },
	): Promise<void> {
		return this.serialize(async () => {
			const now = this.now();
			const entry: Entry = {
				sessionId,
				target: { kind: "thread" },
				watch: { id: randomUUID(), thread, label: thread.title, status, createdAt: now },
				errors: 0,
				nextPoll: now,
			};
			await this.save([...this.entries, this.finish(entry, status, now, detail)]);
			this.schedule(0);
		});
	}

	list(sessionId: string): Promise<GitHubWatch[]> {
		return this.serialize(async () =>
			this.entries
				.filter((entry) => entry.sessionId === sessionId && !isReport(entry.target))
				.map(({ watch }) => ({ ...watch })),
		);
	}

	/** The sessions with a watch that will wake them. Nobody waits for a report. */
	awaitingSessionIds(): Promise<string[]> {
		return this.serialize(async () => [
			...new Set(
				this.entries.flatMap(({ sessionId, target, watch }) =>
					!isReport(target) && isAwaited(watch) ? sessionId : [],
				),
			),
		]);
	}

	/** `endingJob` is for a caller that stops the job and any turn as well, and wants no wake for it. */
	async cancel(
		sessionId: string,
		id: string,
		{ refuseDelivery = false, endingJob = false } = {},
	): Promise<GitHubWatch | undefined> {
		while (true) {
			const result = await this.serialize(async () => {
				const entry = this.entries.find(
					(item) => item.sessionId === sessionId && item.watch.id === id,
				);
				if (!entry) return {};
				if (entry.target.kind === "job" && !endingJob)
					throw new MicaError(
						"invalid_state",
						"A job is watched until it ends. Stop the job instead.",
					);
				const inFlight = this.deliveries.get(id);
				if (
					refuseDelivery &&
					(inFlight ||
						entry.outbox?.dispatching ||
						entry.watch.delivery === "started" ||
						entry.watch.delivery === "stopping")
				) {
					throw new MicaError("invalid_state", "Watch delivery has already started.");
				}
				if (inFlight) return { inFlight };
				// Its turn is stopped too, and a retry would start another one.
				if (endingJob && entry.watch.delivery === "started") {
					if (!entry.outbox) return {};
					await this.save(
						this.entries.map((item) => (item === entry ? { ...entry, outbox: undefined } : item)),
					);
					return { watch: { ...entry.watch } };
				}
				if (
					entry.watch.status !== "pending" &&
					(!entry.outbox ||
						entry.watch.delivery === "started" ||
						entry.watch.delivery === "stopping")
				) {
					return { watch: { ...entry.watch } };
				}
				if (entry.outbox?.dispatching) {
					const watch = { ...entry.watch, delivery: "stopping" as const };
					const outbox = { ...entry.outbox, next: this.now() };
					await this.save(
						this.entries.map((item) => (item === entry ? { ...entry, watch, outbox } : item)),
						[sessionId],
					);
					this.schedule(0);
					return { watch };
				}
				const watch = this.stoppedWatch(entry.watch);
				await this.save(
					this.entries.map((item) =>
						item === entry ? { ...entry, watch, outbox: undefined } : item,
					),
					[sessionId],
				);
				return { watch };
			});
			if (!result.inFlight) return result.watch;
			await result.inFlight;
		}
	}

	private stoppedWatch(watch: GitHubWatch): GitHubWatch {
		return {
			...watch,
			status: "stopped",
			detail: undefined,
			delivery: undefined,
			finishedAt: this.now(),
		};
	}

	removeSession(sessionId: string): Promise<void> {
		return this.serialize(async () => {
			const entries = this.entries.filter((entry) => entry.sessionId !== sessionId);
			if (entries.length !== this.entries.length) await this.save(entries, [sessionId]);
		});
	}

	/** A plan started in a fresh session takes over what the planning session waits for. */
	rekeySession(from: string, to: string): Promise<void> {
		return this.serialize(async () => {
			const moves = ({ sessionId, watch, outbox }: Entry) =>
				sessionId === from &&
				(outbox ? watch.delivery === "queued" && !outbox.dispatching : watch.status === "pending");
			if (!this.entries.some(moves)) return;
			await this.save(
				this.entries.map((entry) => (moves(entry) ? { ...entry, sessionId: to } : entry)),
				[from, to],
			);
		});
	}

	private finish(entry: Entry, status: GitHubWatchStatus, now: number, detail?: string): Entry {
		return {
			...entry,
			watch: { ...entry.watch, status, finishedAt: now, detail, delivery: "queued" },
			outbox: { attempts: 0, next: now },
		};
	}

	private waitsForJob({ sessionId }: Entry, { serviceId }: JobWatchTarget): boolean {
		return this.entries.some(
			({ watch, ...item }) =>
				watch.id === serviceId && watch.status === "pending" && item.sessionId === sessionId,
		);
	}

	/** What it says is filled in when it is sent, which can be a while later. */
	private silentJob({ sessionId, watch }: Entry, job: JobWatchTarget, now: number): Entry {
		const { label, command } = watch;
		return {
			sessionId,
			target: { kind: "silence", job },
			watch: {
				id: randomUUID(),
				job: true,
				command,
				label,
				status: "pending",
				createdAt: now,
				delivery: "queued",
			},
			errors: 0,
			nextPoll: now,
			outbox: { attempts: 0, next: now },
		};
	}

	private expired(entry: Entry, now: number): boolean {
		const { target } = entry;
		if (target.kind === "job" || isReport(target)) return false;
		const age = now - entry.watch.createdAt;
		return age >= (target.kind === "command" ? target.timeoutMs : this.expiry);
	}

	private timeOut(entry: Entry, now: number): Entry {
		return this.finish(
			entry,
			"timed_out",
			now,
			entry.target.kind === "command"
				? entry.lastOutput
				: "Watch expired before a GitHub result was available.",
		);
	}

	private async reconcile(active: object): Promise<void> {
		if (this.active !== active) return;
		const now = this.now();
		const changed = new Set<string>();
		const entries = this.entries.flatMap((entry) => {
			const { watch } = entry;
			if (
				watch.finishedAt !== undefined &&
				!entry.outbox &&
				now - watch.finishedAt >= 7 * 24 * 60 * 60_000
			) {
				changed.add(entry.sessionId);
				return [];
			}
			if (watch.status === "pending" && this.expired(entry, now)) {
				changed.add(entry.sessionId);
				return [this.timeOut(entry, now)];
			}
			return [entry];
		});
		if (changed.size) await this.save(entries, changed);
		if (this.active !== active) return;
		for (const entry of entries) {
			if (
				entry.outbox &&
				entry.outbox.next <= now &&
				this.deliveries.size < 4 &&
				!this.deliveries.has(entry.watch.id)
			) {
				this.deliveries.set(entry.watch.id, this.deliver(entry, active));
			}
		}
		// Longest-overdue first, so frequent command checks cannot starve other watches of the four slots.
		for (const entry of [...entries].sort((a, b) => a.nextPoll - b.nextPoll)) {
			if (isReport(entry.target)) continue;
			if (entry.watch.status !== "pending" || entry.nextPoll > now || this.polls.size >= 4)
				continue;
			const key = this.pollKey(entry);
			if (this.polls.has(key)) continue;
			this.polls.add(key);
			void this.poll(active, key, entry.target);
		}
	}

	private backoff(attempts: number): number {
		return this.interval * 2 ** Math.min(attempts, 4);
	}

	private pollKey(entry: Entry): string {
		return entry.target.kind === "command" ? entry.watch.id : targetKey(entry.target);
	}

	private async poll(active: object, key: string, target: WatchTarget): Promise<void> {
		try {
			const started = this.now();
			const result = await Promise.resolve()
				.then(() => this.options.poll(structuredClone(target)))
				.catch(() => ({ status: "unavailable" as const, detail: undefined, silence: undefined }));
			await this.serialize(async () => {
				if (this.active !== active) return;
				const now = this.now();
				const changed = new Set<string>();
				let updated = false;
				const reports: Entry[] = [];
				const entries = this.entries.map((entry) => {
					if (entry.watch.status !== "pending" || this.pollKey(entry) !== key) return entry;
					updated = true;
					const errors = result.status === "unavailable" ? entry.errors + 1 : 0;
					const lastOutput =
						target.kind === "command" && result.status !== "unavailable"
							? result.detail
							: entry.lastOutput;
					if (this.expired(entry, now)) {
						changed.add(entry.sessionId);
						return this.timeOut({ ...entry, lastOutput }, now);
					}
					if (result.status === "pending" || (result.status === "unavailable" && errors < 4)) {
						if (
							target.kind === "job" &&
							(result.silence?.level ?? 0) > (entry.silenceLevel ?? 0) &&
							!this.entries.some(
								(item) =>
									item.target.kind === "silence" && item.target.job.serviceId === target.serviceId,
							)
						)
							reports.push(this.silentJob(entry, target, now));
						return {
							...entry,
							lastOutput,
							errors,
							nextPoll:
								entry.target.kind === "command" && !errors
									? started + entry.target.everyMs
									: now +
										(target.kind === "job" && !errors
											? this.deliveryInterval
											: this.backoff(errors)),
						};
					}
					changed.add(entry.sessionId);
					if (result.status === "stopped" && result.detail === undefined)
						return {
							...entry,
							watch: { ...entry.watch, status: "stopped" as const, finishedAt: now },
						};
					return this.finish(
						entry,
						result.status,
						now,
						result.status === "unavailable"
							? target.kind === "command"
								? result.detail
								: "Could not retrieve a result from GitHub."
							: result.detail,
					);
				});
				if (updated) await this.save([...entries, ...reports], changed);
				if (changed.size || reports.length) this.schedule(0);
			});
		} catch (error) {
			console.error("GitHub watch poll could not be persisted", error);
		} finally {
			this.polls.delete(key);
		}
	}

	private async deliver(entry: Entry, active: object): Promise<void> {
		try {
			const { target } = entry;
			const silence =
				target.kind === "silence" ? (await this.options.poll(target.job)).silence : undefined;
			const claimed = await this.serialize(async () => {
				if (this.active !== active || !this.entries.includes(entry) || !entry.outbox) return;
				// The job has ended or prints again, or this session no longer waits for it.
				if (target.kind === "silence" && !(silence && this.waitsForJob(entry, target.job))) {
					await this.save(this.entries.filter((item) => item !== entry));
					return;
				}
				if (entry.outbox.dispatching || entry.watch.delivery === "started") return entry;
				// After a server crash, confirm whether the host accepted before allowing Stop.
				const claim = { ...entry, outbox: { ...entry.outbox, dispatching: true } };
				if (target.kind === "silence" && silence)
					claim.watch = {
						...entry.watch,
						silent: { serviceId: target.job.serviceId, since: silence.since },
						detail: silence.output,
					};
				await this.save(this.entries.map((item) => (item === entry ? claim : item)));
				return claim;
			});
			if (!claimed?.outbox) return;
			const stopping = claimed.watch.delivery === "stopping";
			const result = await this.options
				.deliver(claimed.sessionId, { ...claimed.watch }, stopping)
				.catch(() => "rejected" as const);
			await this.serialize(async () => {
				if (!this.entries.includes(claimed) || !claimed.outbox) return;
				if (stopping && result === "deferred") {
					const watch = this.stoppedWatch(claimed.watch);
					await this.save(
						this.entries.map((item) =>
							item === claimed ? { ...claimed, watch, outbox: undefined } : item,
						),
						[claimed.sessionId],
					);
					return;
				}
				const started = result === "started" || result === "settled";
				const watch: GitHubWatch = started
					? { ...claimed.watch, delivery: "started" }
					: claimed.watch;
				const attempts = result === "rejected" ? claimed.outbox.attempts + 1 : 0;
				const outbox =
					result === "settled"
						? undefined
						: {
								attempts,
								next: this.now() + (attempts ? this.backoff(attempts) : this.deliveryInterval),
								dispatching: result === "rejected",
							};
				const next = { ...claimed, watch, outbox };
				const told = started && claimed.watch.delivery !== "started" ? silence?.level : undefined;
				await this.save(
					this.entries.flatMap((item) => {
						if (told && item.watch.id === claimed.watch.silent?.serviceId)
							return [{ ...item, silenceLevel: told }];
						if (item !== claimed) return [item];
						return outbox || !isReport(claimed.target) ? [next] : [];
					}),
					watch.delivery !== claimed.watch.delivery ? [claimed.sessionId] : [],
				);
			});
		} catch (error) {
			console.error("GitHub watch delivery could not be persisted", error);
		} finally {
			this.deliveries.delete(entry.watch.id);
		}
	}
}
