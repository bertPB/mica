import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { ImagePart, QueuedMessage, RemoveQueuedResult } from "@mica/protocol";
import type { QueueStore } from "./queue-store.ts";
import type { QueuedInput } from "./wire.ts";

type Agent = AgentSession["agent"];
type AgentMessage = Parameters<Agent["steer"]>[0];
type CustomMessage = Extract<AgentMessage, { role: "custom" }>;
type Mode = QueuedMessage["mode"];
type Queues = Record<Mode, AgentMessage[]>;
type Waiting = QueuedMessage & { typed: boolean };
type PiQueue = { _queuedMessagesWithImages: WeakSet<AgentMessage> };
/** The id goes into the transcript with the message, which tells after a crash that it arrived. */
type UserMessage = Extract<AgentMessage, { role: "user" }> & { queuedId?: string };

const modes = ["steer", "followUp"] as const;
const isUser = (message: AgentMessage): message is UserMessage => message.role === "user";

/**
 * The messages that wait for the agent, each with an id.
 *
 * Pi keeps the queues but names nothing in them, and can only empty them whole. So each
 * message is noted as it goes in and forgotten when Pi writes it into the conversation,
 * which leaves a message Pi has taken but not written yet recognisable.
 *
 * What a person can read is also kept on disk, from before the sender hears it was taken
 * until it is in the transcript or taken back.
 */
export class MessageQueue {
	readonly #session: AgentSession;
	readonly #add: Record<Mode, (message: AgentMessage) => void>;
	readonly #waiting = new Map<AgentMessage, Waiting>();
	readonly #store: QueueStore | undefined;
	readonly #onSaveFailed: (error: unknown) => void;
	readonly #images = new WeakMap<AgentMessage, ImagePart[]>();
	/** Announced as written, but not in the transcript yet. */
	readonly #landing = new Map<AgentMessage, Waiting>();
	/**
	 * What no run may take: everything while a stop is under way, and after a full stop the
	 * messages it left, which a job result that starts a turn of its own must not send.
	 */
	#held: Queues | undefined;
	#ending = false;
	#input: QueuedInput | undefined;
	/** What a new run was started for. It counts as taken, or that run would have nothing to do. */
	#leading: AgentMessage | undefined;

	constructor(
		session: AgentSession,
		store?: QueueStore,
		onSaveFailed: (error: unknown) => void = () => undefined,
	) {
		this.#session = session;
		this.#store = store;
		this.#onSaveFailed = onSaveFailed;
		const { agent } = session;
		this.#add = { steer: agent.steer.bind(agent), followUp: agent.followUp.bind(agent) };
		agent.steer = (message) => this.#enqueue(message, "steer");
		agent.followUp = (message) => this.#enqueue(message, "followUp");
	}

	get count(): number {
		return [...this.#waiting.keys()].filter(isUser).length;
	}

	get hasTyped(): boolean {
		return [...this.#waiting.values()].some((entry) => entry.typed);
	}

	/** Whether what waits needs a person to go on, because they stopped the agent. */
	get parked(): boolean {
		return this.#held !== undefined && this.count > 0;
	}

	/** Take back what an earlier host left, held until a run may take it. */
	async restore(): Promise<void> {
		const saved = await this.#store?.load();
		if (!saved?.length) return;
		const arrived = new Set(
			this.#session.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "message" && isUser(entry.message) ? (entry.message.queuedId ?? []) : [],
				),
		);
		const held: Queues = { steer: [], followUp: [] };
		for (const { content, timestamp, images, ...entry } of saved) {
			if (arrived.has(entry.id)) continue;
			const message: UserMessage = {
				role: "user",
				content: [{ type: "text", text: content }, ...images],
				timestamp,
				queuedId: entry.id,
			};
			this.#images.set(message, images);
			// Pi fits the images of what it queued itself to the model at delivery. This has no public way in.
			if (images.length > 0)
				(this.#session as never as PiQueue)._queuedMessagesWithImages.add(message);
			this.#waiting.set(message, {
				...entry,
				...(images.length > 0 ? { images: images.length } : {}),
			});
			held[entry.mode].push(message);
			const texts =
				entry.mode === "steer"
					? this.#session.getSteeringMessages()
					: this.#session.getFollowUpMessages();
			(texts as string[]).push(content);
		}
		if (this.#waiting.size > 0) this.#held = held;
		if (this.#waiting.size < saved.length) this.#save();
	}

	/** Settles once the queue is on disk as it is now. A failure has been reported by then. */
	async saved(): Promise<void> {
		await this.#store?.saved().catch(() => undefined);
	}

	has(message: AgentMessage): boolean {
		return this.#waiting.has(message);
	}

	/** Every message a person can read, in the order the agent takes them. */
	list(): QueuedMessage[] {
		const waiting = [...this.#waiting].flatMap(([message, { typed: _, ...entry }]) =>
			isUser(message) ? [entry] : [],
		);
		return [
			...waiting.filter(({ mode }) => mode === "steer"),
			...waiting.filter(({ mode }) => mode === "followUp"),
		];
	}

	/** Run Pi's own queueing, and give what it queues the id and words the sender has for it. */
	async accept(input: QueuedInput | undefined, queue: () => Promise<unknown>): Promise<void> {
		this.#input = input;
		try {
			await queue();
		} finally {
			this.#input = undefined;
		}
	}

	written(message: AgentMessage): void {
		const entry = this.#waiting.get(message);
		if (entry && isUser(message)) this.#landing.set(message, entry);
		this.#waiting.delete(message);
		if (this.#leading === message) this.#leading = undefined;
	}

	/** Pi has had its chance to append the message, which can fail. */
	landed(message: AgentMessage): void {
		if (!this.#landing.has(message)) return;
		const inTranscript = this.#session.sessionManager
			.getEntries()
			.some((entry) => entry.type === "message" && entry.message === message);
		if (!inTranscript) return;
		this.#landing.delete(message);
		this.#save();
	}

	/** Keep the queues away from the ending run, and return what it took but has not written. */
	hold(): AgentMessage[] {
		this.#leading = undefined;
		this.#ending = true;
		const queues = this.#take();
		for (const mode of modes) queues[mode].unshift(...(this.#held?.[mode] ?? []));
		this.#held = queues;
		return this.#taken(queues);
	}

	/** The run is over. Unless the agent goes on, what a person can read stays held. */
	ended(goOn: boolean): void {
		const held = this.#held;
		if (!held) return;
		this.#ending = false;
		// A run can end before it writes down what it took.
		for (const message of this.#taken(held).reverse())
			held[this.#waiting.get(message)?.mode ?? "steer"].unshift(message);
		if (goOn || this.count === 0) {
			this.release();
			return;
		}
		for (const mode of modes) {
			for (const message of held[mode]) if (!isUser(message)) this.#add[mode](message);
			held[mode] = held[mode].filter(isUser);
		}
	}

	/** Hold what a person can read while no run is under way. */
	park(): void {
		this.hold();
		this.ended(false);
	}

	/** Let a run take what was held. */
	release(): void {
		const held = this.#held;
		if (!held || this.#ending) return;
		this.#held = undefined;
		for (const mode of modes) held[mode].forEach(this.#add[mode]);
	}

	#taken({ steer, followUp }: Queues): AgentMessage[] {
		return [...this.#waiting.keys()].filter(
			(message) => !steer.includes(message) && !followUp.includes(message),
		);
	}

	/** Put the first message a person sent in front, where a new run looks for it. */
	lead(): boolean {
		return this.#edit((queues) => {
			const first = queues.steer.find(isUser) ?? queues.followUp.find(isUser);
			const entry = first && this.#waiting.get(first);
			if (!entry) return false;
			queues[entry.mode].splice(queues[entry.mode].indexOf(first), 1);
			queues.steer.unshift(first);
			entry.mode = "steer";
			this.#leading = first;
			this.#save();
			return true;
		});
	}

	/** Take out what no person sent: job results, thread reports and notices. */
	takeResults(): CustomMessage[] {
		return this.#editPi((queues) => {
			const results = [...queues.steer, ...queues.followUp].filter(
				(message): message is CustomMessage => message.role === "custom",
			);
			for (const message of results) this.#waiting.delete(message);
			for (const mode of modes)
				queues[mode] = queues[mode].filter((message) => message.role !== "custom");
			return results;
		});
	}

	/** Undefined once the agent has taken it. The text is what the agent would have read. */
	remove(id: string): RemoveQueuedResult["message"] {
		return this.#edit((queues) => {
			const [message, entry] = [...this.#waiting].find(([, entry]) => entry.id === id) ?? [];
			if (!message || !entry || message === this.#leading) return undefined;
			const index = queues[entry.mode].indexOf(message);
			if (index < 0 || message.role !== "user") return undefined;
			queues[entry.mode].splice(index, 1);
			this.#waiting.delete(message);
			this.#save();
			const text = textOf(message);
			// Pi counts its queues by a list of texts of its own, which has no way to take one out.
			for (const texts of [
				this.#session.getSteeringMessages(),
				this.#session.getFollowUpMessages(),
			])
				if (texts.includes(text)) {
					(texts as string[]).splice(texts.indexOf(text), 1);
					break;
				}
			return { text, images: imagesOf(message) };
		});
	}

	#enqueue(message: AgentMessage, mode: Mode): void {
		const input = isUser(message) ? this.#input : undefined;
		if (input) this.#input = undefined;
		const images = imagesOf(message).length;
		const id = input?.id ?? crypto.randomUUID();
		if (isUser(message)) message.queuedId = id;
		this.#waiting.set(message, {
			id,
			mode,
			text: input?.text ?? textOf(message),
			...(images > 0 ? { images } : {}),
			...(input?.files ? { files: input.files } : {}),
			typed: input !== undefined,
		});
		if (this.#held && (this.#ending || isUser(message))) this.#held[mode].push(message);
		else this.#add[mode](message);
		if (isUser(message)) this.#save();
	}

	#save(): void {
		if (!this.#store) return;
		const messages = [...this.#landing, ...this.#waiting].flatMap(([message, entry]) => {
			if (!isUser(message)) return [];
			const images = this.#images.get(message) ?? imagesOf(message);
			this.#images.set(message, images);
			return [{ ...entry, content: textOf(message), timestamp: message.timestamp, images }];
		});
		this.#store.save(messages).catch(this.#onSaveFailed);
	}

	#edit<T>(change: (queues: Queues) => T): T {
		return this.#held ? change(this.#held) : this.#editPi(change);
	}

	#editPi<T>(change: (queues: Queues) => T): T {
		const queues = this.#take();
		try {
			return change(queues);
		} finally {
			for (const mode of modes) queues[mode].forEach(this.#add[mode]);
		}
	}

	/** Pi shows only the queue it would take from next, so the second one shows once the first is empty. */
	#take(): Queues {
		const { agent } = this.#session;
		const { steeringMode, followUpMode } = agent;
		agent.steeringMode = "all";
		agent.followUpMode = "all";
		const next = agent.peekQueuedMessages();
		agent.clearSteeringQueue();
		const followUp = agent.peekQueuedMessages();
		agent.clearFollowUpQueue();
		agent.steeringMode = steeringMode;
		agent.followUpMode = followUpMode;
		return { steer: next[0] === followUp[0] ? [] : next, followUp };
	}
}

function textOf(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function imagesOf(message: AgentMessage): ImagePart[] {
	if (!("content" in message) || typeof message.content === "string") return [];
	return message.content.flatMap((part): ImagePart[] =>
		part.type === "image" ? [{ type: "image", mimeType: part.mimeType, data: part.data }] : [],
	);
}
